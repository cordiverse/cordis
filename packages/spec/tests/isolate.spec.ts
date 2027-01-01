import { Mock, mock } from 'node:test'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context, FiberState, Service } from 'cordis'
import Fs from '@cordisjs/fs'
import { Spec, SpecConfig } from '../src/index.ts'
import { getImporter, setImporter } from '../src/import.ts'

describe('Spec: isolate', () => {
  const initialImporter = getImporter()
  let root!: Context
  let hosted!: Context
  let modules: Record<string, any>
  let imported: { specifier: string; parentURL: string | undefined }[]
  let specs: Spec[]
  let dispose!: Mock<() => void>
  let foo!: Mock<Function>
  let values: string[]

  beforeEach(async () => {
    root = new Context()
    modules = Object.create(null)
    imported = []
    specs = []
    values = []
    await root.use(Fs, { baseUrl: 'file:///app/' })
    hosted = Context.extend(root, { [Spec.hostKey]: { ctx: root } })
    setImporter(async (specifier, parentURL) => {
      imported.push({ specifier, parentURL })
      if (specifier in modules) return { default: modules[specifier] }
      throw Object.assign(new Error(`Cannot find module '${specifier}'`), { code: 'ERR_MODULE_NOT_FOUND' })
    })

    dispose = mock.fn()
    foo = Object.assign(mock.fn((ctx: Context) => {
      values.push((ctx as any).bar.value)
      return dispose
    }), { inject: ['bar'] })
    modules.foo = foo
    modules.bar = {
      provide: ['bar'],
      apply(ctx: Context.Inject<never, 'bar'>, config: any = {}) {
        ctx.bar = config
      },
    }
    // a component that hosts the specs of its config, as a group does
    modules.group = (ctx: Context, config: SpecConfig[]) => {
      for (const decl of config) ctx.isolate('spec').use(Spec, decl)
    }
  })

  afterEach(async () => {
    setImporter(initialImporter)
    await root.fiber.dispose()
  })

  async function mount(config: SpecConfig) {
    const fiber = hosted.isolate('spec').use(Spec, config)
    // settle only the spec fiber without unwrapping the `Spec`
    await fiber.then(() => {})
    const spec = fiber.ctx[Spec.key]!
    specs.push(spec)
    // wrapped so the async function does not unwrap the thenable `Spec`
    return { spec }
  }

  async function sleep() {
    await new Promise(resolve => setTimeout(resolve, 0))
    // a failure of a declaration is asserted by the test itself
    for (const spec of specs) await spec.then(() => {}, () => {})
    await new Promise(resolve => setTimeout(resolve, 0))
  }

  function resetCalls() {
    foo.mock.resetCalls()
    dispose.mock.resetCalls()
    values.length = 0
  }

  describe('injector and provider', () => {
    let provider!: Spec
    let injector!: Spec

    beforeEach(async () => {
      ;({ spec: provider } = await mount({ name: 'bar' }))
      ;({ spec: injector } = await mount({ name: 'foo' }))
      await sleep()
      expect(foo.mock.calls).toHaveLength(1)
      resetCalls()
    })

    it('adds and removes isolate on the injector', async () => {
      // relevant
      await injector.update({ name: 'foo', isolate: { bar: true } })
      await sleep()
      expect(foo.mock.calls).toHaveLength(0)
      expect(dispose.mock.calls).toHaveLength(1)

      // irrelevant
      resetCalls()
      await injector.update({ name: 'foo', isolate: { bar: true, qux: true } })
      await sleep()
      expect(foo.mock.calls).toHaveLength(0)
      expect(dispose.mock.calls).toHaveLength(0)

      // relevant
      await injector.update({ name: 'foo', isolate: { qux: true } })
      await sleep()
      expect(foo.mock.calls).toHaveLength(1)
      expect(dispose.mock.calls).toHaveLength(0)

      // irrelevant
      resetCalls()
      await injector.update({ name: 'foo', isolate: null })
      await sleep()
      expect(foo.mock.calls).toHaveLength(0)
      expect(dispose.mock.calls).toHaveLength(0)
    })

    it('adds and removes isolate on the provider', async () => {
      // relevant: the provision moves to the local realm of the provider
      await provider.update({ name: 'bar', isolate: { bar: true } })
      await sleep()
      expect(foo.mock.calls).toHaveLength(0)
      expect(dispose.mock.calls).toHaveLength(1)

      // irrelevant
      resetCalls()
      await provider.update({ name: 'bar', isolate: { bar: true, qux: true } })
      await sleep()
      expect(foo.mock.calls).toHaveLength(0)
      expect(dispose.mock.calls).toHaveLength(0)

      // relevant
      await provider.update({ name: 'bar', isolate: { qux: true } })
      await sleep()
      expect(foo.mock.calls).toHaveLength(1)
      expect(dispose.mock.calls).toHaveLength(0)

      // irrelevant
      resetCalls()
      await provider.update({ name: 'bar', isolate: null })
      await sleep()
      expect(foo.mock.calls).toHaveLength(0)
      expect(dispose.mock.calls).toHaveLength(0)
    })

    it('computes each change of isolate from the registry left by the previous one', async () => {
      const active = new Set<string>()
      modules.tagged = Object.assign((_ctx: Context, config: { tag: string }) => {
        active.add(config.tag)
        return () => active.delete(config.tag)
      }, { inject: ['bar'] })
      const children = [{ name: 'tagged', config: { tag: 'group' } }]
      const { spec: group } = await mount({ name: 'group', config: children })
      await mount({ name: 'tagged', config: { tag: 'top' } })
      await sleep()
      expect([...active].sort()).toEqual(['group', 'top'])

      // the provider and the injectors of the group move to realm `x` through two declarations,
      // without awaiting in between
      void provider.update({ name: 'bar', isolate: { bar: 'x' } })
      void group.update({ name: 'group', config: children, isolate: { bar: 'x' } })
      await sleep()
      expect([...active]).toEqual(['group'])
    })
  })

  describe('batched isolation changes', () => {
    it('does not start a provider with stale dependencies when isolation removes its blocker', async () => {
      root.provide(['dep', 'bar'], ctx => { ctx.dep = 1 })
      const apply = mock.fn()
      modules.worker = { inject: ['dep'], provide: ['bar'], apply }
      const { spec } = await mount({ name: 'worker' })
      await spec
      expect(spec.snapshot).toEqual({ state: FiberState.PENDING, inject: [], provide: ['bar'] })

      await spec.update({ name: 'worker', isolate: { dep: true, bar: true } })
      await spec
      expect(spec.snapshot).toEqual({ state: FiberState.PENDING, inject: ['dep'], provide: [] })
      expect(apply.mock.calls).toHaveLength(0)

      await spec.update({ name: 'worker', isolate: { bar: true } })
      await spec
      expect(apply.mock.calls).toHaveLength(1)
    })

    it('advances both providers before publishing a service made available by isolation', async () => {
      root.provide(['bar', 'dep'], ctx => { ctx.dep = 1 })
      modules.workers = (ctx: Context) => {
        ctx.use({ provide: ['bar', 'extra'], apply(child) { child.set('extra', 1) } })
        ctx.use({ inject: ['dep'], provide: ['out'], apply(child) { child.set('out', 2) } })
      }
      const { spec } = await mount({ name: 'workers' })
      await spec
      const apply = mock.fn()
      const consumer = root.use({ inject: ['extra', 'out'], apply })
      expect(consumer.snapshot).toMatchObject({ state: FiberState.PENDING, inject: ['extra'] })

      await spec.update({ name: 'workers', isolate: { bar: true, dep: true } })
      expect(consumer.snapshot).toMatchObject({ state: FiberState.PENDING, inject: ['out'] })
      expect(apply.mock.calls).toHaveLength(0)
    })
  })

  describe('realms', () => {
    it('resolves services through local and global realms', async () => {
      await mount({
        name: 'group',
        isolate: { bar: 'beta' },
        config: [{ name: 'bar', config: { value: 'beta' } }],
      })
      await mount({
        name: 'group',
        isolate: { bar: true },
        config: [
          { name: 'bar', config: { value: 'alpha' } },
          // the local realm of the group
          { name: 'foo' },
          // the global realm `beta`
          { name: 'foo', isolate: { bar: 'beta' } },
          // a local realm of its own, without a provider
          { name: 'foo', isolate: { bar: true } },
        ],
      })
      await sleep()
      expect(foo.mock.calls).toHaveLength(2)
      expect(values.sort()).toEqual(['alpha', 'beta'])
    })

    it('keeps the injectors of nested realms when an outer realm changes', async () => {
      const { spec: outer } = await mount({
        name: 'group',
        config: [{
          name: 'group',
          isolate: { bar: 'custom' },
          config: [
            { name: 'bar', config: { value: 'custom' } },
            { name: 'foo' },
          ],
        }],
      })
      await mount({ name: 'foo', isolate: { bar: 'custom' } })
      await sleep()
      expect(values).toEqual(['custom', 'custom'])

      resetCalls()
      await outer.update({ name: 'group', config: outer.config.config, isolate: { bar: 'custom' } })
      await sleep()
      expect(foo.mock.calls).toHaveLength(0)
      expect(dispose.mock.calls).toHaveLength(0)

      await outer.update({ name: 'group', config: outer.config.config, isolate: {} })
      await sleep()
      expect(foo.mock.calls).toHaveLength(0)
      expect(dispose.mock.calls).toHaveLength(0)
    })

    it('moves the injectors within a boundary to another provider', async () => {
      await mount({ name: 'bar', isolate: { bar: 'alpha' }, config: { value: 'alpha' } })
      await mount({ name: 'bar', isolate: { bar: 'beta' }, config: { value: 'beta' } })
      const config = [{ name: 'foo' }]
      const { spec: group } = await mount({ name: 'group', isolate: { bar: 'alpha' }, config })
      await sleep()
      expect(values).toEqual(['alpha'])

      resetCalls()
      await group.update({ name: 'group', isolate: { bar: 'beta' }, config })
      await sleep()
      expect(foo.mock.calls).toHaveLength(1)
      expect(dispose.mock.calls).toHaveLength(1)
      expect(values).toEqual(['beta'])
    })

    it('moves the provider within a boundary to other injectors', async () => {
      await mount({ name: 'foo', isolate: { bar: 'alpha' } })
      await mount({ name: 'foo', isolate: { bar: 'beta' } })
      const config = [{ name: 'bar', config: { value: 'inner' } }]
      const { spec: group } = await mount({ name: 'group', isolate: { bar: 'alpha' }, config })
      await sleep()
      expect(foo.mock.calls).toHaveLength(1)

      resetCalls()
      await group.update({ name: 'group', isolate: { bar: 'beta' }, config })
      await sleep()
      expect(foo.mock.calls).toHaveLength(1)
      expect(dispose.mock.calls).toHaveLength(1)
    })
  })

  describe('provider migration', () => {
    it('unloads the whole provision on conflict and retries it in a vacant realm', async () => {
      const gate = Promise.withResolvers<void>()
      modules.multi = {
        provide: ['dep', 'bar', 'other'],
        apply(ctx: Context.Inject<never, 'dep' | 'bar' | 'other'>) {
          ctx.dep = ctx.bar = ctx.other = 'moving'
          return () => gate.promise
        },
      }
      await root.provide(['bar'], ctx => { ctx.bar = 'incumbent' })
      const { spec } = await mount({ name: 'multi', isolate: { bar: true } })
      await spec
      const waiting = root.provide(['dep', 'other'], () => {})
      expect(waiting.state).toBe(FiberState.PENDING)

      await spec.update({ name: 'multi', isolate: { dep: true } })
      try {
        expect(spec.state).toBe(FiberState.UNLOADING)
        // The vacant destination must not be reserved even during cleanup.
        await root.isolate('dep', spec.ctx[Context.isolate].dep).provide(['dep'], () => {})
      } finally {
        gate.resolve()
      }
      await spec
      expect(root.get('bar')).toBe('incumbent')
      await waiting
      expect(spec.snapshot).toEqual({ state: FiberState.PENDING, inject: [], provide: ['dep', 'bar', 'other'] })

      await spec.update({ name: 'multi', isolate: { dep: 'B', bar: 'B', other: true } })
      await spec
      expect(spec.state).toBe(FiberState.ACTIVE)
      for (const name of ['dep', 'bar', 'other']) expect(spec.ctx.get(name)).toBe('moving')
    })

    it('reconciles ownership without retrying a failed execution', async () => {
      const error = new Error('failed to load')
      const apply = mock.fn(() => { throw error })
      modules.failed = { provide: ['bar'], apply }
      const { spec } = await mount({ name: 'failed' })
      await expect(Promise.resolve(spec)).rejects.toBe(error)
      const waiting = root.provide(['bar'], () => {})
      expect(waiting.state).toBe(FiberState.PENDING)
      await root.isolate('bar', Symbol.for('cordis.isolate.bar@B')).provide(['bar'], () => {})

      await spec.update({ name: 'failed', isolate: { bar: 'B' } })
      await waiting
      await spec.update({ name: 'failed', isolate: { bar: true } })
      const contender = spec.ctx.provide(['bar'], () => {})
      expect(contender.state).toBe(FiberState.PENDING)
      expect(spec.snapshot).toEqual({ state: FiberState.FAILED, reason: error })
      expect(apply.mock.calls).toHaveLength(1)
    })

    it('wakes a provider left in the source realm when the owner moves', async () => {
      const { spec } = await mount({ name: 'bar' })
      await spec
      const waiting = root.provide(['bar'], ctx => { ctx.bar = 'next' })
      expect(waiting.state).toBe(FiberState.PENDING)
      await spec.update({ name: 'bar', isolate: { bar: true } })
      await waiting
      expect(root.get('bar')).toBe('next')
    })

    it('keeps the provided instance and retains it until its consumers finish cleanup', async () => {
      const gate = Promise.withResolvers<void>()
      const timeline: string[] = []
      const provided: any[] = []
      modules.provider = {
        provide: ['svc'],
        apply(ctx: Context.Inject<never, 'svc'>, config: any) {
          const value = { tag: config.tag }
          provided.push(value)
          ctx.svc = value
          return () => { timeline.push(`closed: ${config.tag}`) }
        },
      }
      const seen: any[] = []
      modules.consumer = Object.assign((ctx: Context) => {
        seen.push((ctx as any).svc)
        return async () => {
          await gate.promise
          timeline.push(`read: ${(ctx as any).svc.tag}`)
        }
      }, { inject: ['svc'] })

      const { spec: provider } = await mount({ name: 'provider', config: { tag: 't' } })
      await sleep()
      await provider.update({ name: 'provider', config: { tag: 't' }, isolate: { svc: 'B' } })
      await mount({ name: 'consumer', isolate: { svc: 'B' } })
      await sleep()
      // the provider is not restarted, and the consumer in realm `B` sees the same instance
      expect(provided).toHaveLength(1)
      expect(seen).toHaveLength(1)
      expect(seen[0]).toBe(provided[0])

      const task = provider.update({ name: 'provider', config: { tag: 't' }, isolate: { svc: 'B' }, disabled: true })
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(timeline).toEqual([])
      gate.resolve()
      await task
      await sleep()
      expect(timeline).toEqual(['read: t', 'closed: t'])
    })

    it('reports readiness in the owned realm, not a change of isolation alone', async () => {
      modules.provider = {
        provide: ['svc'],
        apply(ctx: Context.Inject<never, 'svc'>) { ctx.svc = { tag: 'p' } },
      }
      const outside: unknown[] = []
      const inside: unknown[] = []
      const events: Context[] = []
      root[Context.events].on('internal/service', function (name) {
        if (name === 'svc') events.push(this)
      }, { global: true })
      root[Context.events].on('internal/service', (name, value) => {
        if (name === 'svc') outside.push(value?.tag)
      })
      // the symbol of a global realm is shared with the loader
      root.isolate('svc', Symbol.for('cordis.isolate.svc@A'))[Context.events].on('internal/service', (name, value) => {
        if (name === 'svc') inside.push(value?.tag)
      })
      const { spec: provider } = await mount({ name: 'provider' })
      await provider
      expect(outside).toEqual(['p'])
      expect(inside).toEqual([])

      await provider.update({ name: 'provider', isolate: { svc: 'A' } })
      await provider
      expect(root.get('svc')).toBeUndefined()
      expect(outside).toEqual(['p'])
      expect(inside).toEqual([])

      await root.provide(['svc'], ctx => { ctx.svc = { tag: 'q' } })
      await provider.update({ name: 'provider' })
      await provider
      expect(outside).toEqual(['p', 'q'])
      expect(inside).toEqual([undefined])
      expect(events).toHaveLength(3)
      expect(events[2].fiber).toBe(provider.fiber)
      expect(events[2][Context.isolate].svc).toBe(Symbol.for('cordis.isolate.svc@A'))
    })
  })

  describe('boundary', () => {
    it('keeps the spec fiber and the host std:fs outside the isolation of std:fs', async () => {
      let read: unknown
      modules['./worker'] = (ctx: Context.Inject<'std:fs'>) => {
        try {
          read = ctx.std.fs
        } catch (error) {
          read = error
        }
      }
      const fiber = hosted.isolate('spec').use(Spec, { name: './worker', isolate: { 'std:fs': true } })
      await fiber
      const spec = fiber.ctx[Spec.key]!
      await spec

      expect(fiber.state).toBe(FiberState.ACTIVE)
      expect(imported).toEqual([{ specifier: './worker', parentURL: 'file:///app/' }])
      // the component cannot reach the std:fs of the spec fiber across the boundary
      expect(read).toBeInstanceOf(Error)
    })

    it('evaluates inject values within the isolation boundary', async () => {
      const seen: unknown[] = []
      modules.worker = (ctx: Context) => {
        seen.push((ctx as any).dep.read())
      }
      await root.provide(['env'], (ctx) => { ctx.env = { ns: 'n1' } })
      await root.use(class Dep extends Service.define({ provide: 'dep' }) {
        read() {
          return this[Service.resolveIntercept]()
        }
      })

      const specs: Spec[] = []
      await root.inject(['env'], (ctx) => {
        ctx[Spec.hostKey] = { ctx: root as Context.Inject<'std:fs'> }
        for (const isolate of [undefined, { env: true as const }]) {
          const fiber = ctx.isolate('spec').use(Spec, {
            name: 'worker',
            inject: { dep: { ns: { __jsExpr: 'env.ns' } } },
            isolate,
          })
          fiber.then(() => specs.push(fiber.ctx[Spec.key]!))
        }
      })
      await sleep()

      // an unisolated service of the parent is reachable; an isolated one is not
      await specs[0]
      expect(seen).toEqual([{ ns: 'n1' }])
      await expect(specs[1]).rejects.toThrow(/env/)
    })

    it('reloads the outer fiber with the implementation selected by a change of isolate', async () => {
      modules.provider = modules.bar
      await mount({ name: 'provider', isolate: { bar: 'alpha' }, config: { value: 'alpha', off: false } })
      await mount({ name: 'provider', isolate: { bar: 'beta' }, config: { value: 'beta', off: true } })
      const worker = mock.fn()
      modules.worker = worker
      const decl = { name: 'worker', disabled: { __jsExpr: 'bar.off' }, inject: ['bar'] }
      const { spec: spec } = await mount({ ...decl, isolate: { bar: 'alpha' } })
      await sleep()
      expect(worker.mock.calls).toHaveLength(1)

      await spec.update({ ...decl, isolate: { bar: 'beta' } })
      await sleep()
      expect(worker.mock.calls).toHaveLength(1)

      await spec.update({ ...decl, isolate: { bar: 'alpha' } })
      await sleep()
      expect(worker.mock.calls).toHaveLength(2)
    })
  })
})
