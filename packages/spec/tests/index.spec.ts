import { mock } from 'node:test'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context, Fiber, FiberState, Inject, LoggerLevel, Message, ValidationError } from 'cordis'
import Fs from '@cordisjs/fs'
import specComponent, { Spec, SpecHost, SpecConfig } from '../src/index.ts'
import { getImporter, setImporter } from '../src/import.ts'

describe('Spec', () => {
  const initialImporter = getImporter()
  let root!: Context
  let errors: Message[]
  let modules: Record<string, any>
  let imported: { specifier: string; parentURL: string | undefined }[]

  const numberConfig = {
    '~standard': {
      version: 1 as const,
      vendor: 'test',
      validate(value: any) {
        return typeof value?.value === 'number'
          ? { value }
          : { issues: [{ message: 'value must be a number', path: ['value'] }] }
      },
    },
  }

  beforeEach(async () => {
    root = new Context()
    errors = []
    modules = Object.create(null)
    imported = []
    root.logger.exporter({
      levels: { default: LoggerLevel.DEBUG },
      export: message => message.type === 'error' && errors.push(message),
    })
    await root.use(Fs, { baseUrl: 'file:///app/' })
    setImporter(async (specifier, parentURL) => {
      imported.push({ specifier, parentURL })
      if (specifier in modules) return { default: modules[specifier] }
      // a URL without a drive letter has no path on Windows
      const from = parentURL?.startsWith('file:') && process.platform !== 'win32' ? fileURLToPath(parentURL) : parentURL
      throw Object.assign(
        new Error(`Cannot find module '${specifier}' imported from ${from}`),
        { code: 'ERR_MODULE_NOT_FOUND' },
      )
    })
  })

  afterEach(async () => {
    setImporter(initialImporter)
    await root.fiber.dispose()
  })

  async function mount(ctx: Context, config: SpecConfig, options?: Fiber.Options, inject?: Inject) {
    const component = inject === undefined
      ? specComponent
      : { ...specComponent, inject }
    const fiber = await ctx.registry.use(component, config, options)
    return { fiber, spec: fiber.ctx[Spec.key]! }
  }

  function withHost(ctx: Context, host: Omit<SpecHost, 'ctx'> & { ctx?: Context }) {
    return ctx.extend({ [Spec.hostKey]: { ctx, ...host } })
  }

  describe('config validation', () => {
    it('rejects invalid SpecConfig on creation via fiber.settle() and on specFiber.update()', async () => {
      await expect(root.use(specComponent, { name: 123 as any })).rejects.toBeInstanceOf(ValidationError)
      await expect(root.use(specComponent, { name: 'a', disabled: 'yes' as any })).rejects.toBeInstanceOf(ValidationError)
      await expect(root.use(specComponent, { name: 'a', intercept: [] as any })).rejects.toBeInstanceOf(ValidationError)

      modules.ok = () => {}
      const { fiber, spec } = await mount(root, { name: 'ok' })
      await spec.settle()
      await expect(fiber.update({ name: 'ok', disabled: 'yes' as any })).rejects.toBeInstanceOf(ValidationError)
      expect(spec.innerFiber?.state).toBe(FiberState.ACTIVE)
    })

    it('rejects invalid SpecConfig immediately on spec.update() without mutating state', async () => {
      modules.ok = () => {}
      const { spec } = await mount(root, { name: 'ok', config: { a: 1 } })
      await spec.settle()
      const inner = spec.innerFiber

      await expect(spec.update({ name: null as any })).rejects.toBeInstanceOf(ValidationError)
      await expect(spec.update({ name: 'ok', disabled: 1 as any })).rejects.toBeInstanceOf(ValidationError)
      await expect(spec.update({ name: 'ok', intercept: 'bad' as any })).rejects.toBeInstanceOf(ValidationError)
      expect(spec.innerFiber).toBe(inner)
      expect(spec.config.config).toEqual({ a: 1 })
    })
  })

  describe('evaluation order and context', () => {
    it('does not import when disabled by expression and imports once enabled', async () => {
      const apply = mock.fn()
      modules.worker = apply
      await root.use(ctx => { ctx.provide('settings', { enabled: false }) })

      const { spec } = await mount(root, {
        name: 'worker',
        disabled: { __jsExpr: '!settings.enabled' },
      }, undefined, ['std:fs', 'settings'])
      await spec.settle()

      expect(spec.disabled).toBe(true)
      expect(imported).toHaveLength(0)
      expect(spec.innerFiber).toBeUndefined()
      expect(apply.mock.calls).toHaveLength(0)

      await spec.update({ name: 'worker', disabled: { __jsExpr: 'false' } })
      await spec.settle()
      expect(spec.disabled).toBe(false)
      expect(imported).toHaveLength(1)
      expect(apply.mock.calls).toHaveLength(1)
    })

    it('does not import when intercept fails and recovers when only intercept is fixed', async () => {
      let seenIntercept: any
      const apply = mock.fn((ctx: Context) => {
        seenIntercept = ctx[Context.intercept]
      })
      modules.worker = apply
      await root.use(ctx => { ctx.provide('settings', { proxy: 'p1' }) })

      const { spec } = await mount(root, {
        name: 'worker',
        intercept: { http: { proxy: { __jsExpr: 'settings.missing.value' } } },
      }, undefined, ['std:fs', 'settings'])
      await expect(spec.settle()).rejects.toThrow(TypeError)

      expect(spec.disabled).toBe(true)
      expect(imported).toHaveLength(0)
      expect(apply.mock.calls).toHaveLength(0)
      expect(errors).toHaveLength(1)

      // fixing only `intercept` (without changing `disabled`) recovers the component
      await spec.update({
        name: 'worker',
        intercept: { http: { proxy: { __jsExpr: 'settings.proxy' } } },
      })
      await spec.settle()
      expect(spec.disabled).toBe(false)
      expect(imported).toHaveLength(1)
      expect(apply.mock.calls).toHaveLength(1)
      expect(seenIntercept.http).toEqual({ proxy: 'p1' })
    })

    it('evaluates config in the spec context and rejects reading the component inject', async () => {
      await root.use(ctx => { ctx.provide('settings', { value: 1 }) })
      const own = Object.assign(mock.fn(), { inject: ['settings'] })
      modules.own = own

      const { spec } = await mount(root, {
        name: 'own',
        config: { value: { __jsExpr: 'settings.value' } },
      })
      await expect(spec.settle()).rejects.toThrow(/without inject/)
      expect(spec.innerFiber?.state).toBe(FiberState.FAILED)
      expect(own.mock.calls).toHaveLength(0)
    })

    it('accepts config updates referencing spec inject while inner fiber is PENDING or FAILED', async () => {
      root.provide('settings', { value: 1 })
      let fail = true
      const seen: any[] = []
      modules.needy = Object.assign((_ctx: Context, config: any) => {
        seen.push(config)
        if (fail) throw new Error('boom')
      }, { inject: ['http'] })

      const { spec } = await mount(root, {
        name: 'needy',
        config: { value: { __jsExpr: 'settings.value' } },
      }, undefined, ['std:fs', 'settings'])
      await spec.settle()
      expect(spec.innerFiber?.state).toBe(FiberState.PENDING)

      // update while PENDING
      await spec.update({ name: 'needy', config: { value: { __jsExpr: 'settings.value + 1' } } })
      expect(spec.innerFiber?.config).toEqual({ value: { __jsExpr: 'settings.value + 1' } })

      // provide dependency -> component runs and fails
      const disposeHttp = root.provide('http', {})
      try {
        await expect(spec.settle()).rejects.toThrow('boom')
        expect(spec.innerFiber?.state).toBe(FiberState.FAILED)
        expect(seen).toEqual([{ value: 2 }])

        // recover from FAILED through spec.update()
        fail = false
        await spec.update({ name: 'needy', config: { value: { __jsExpr: 'settings.value + 2' } } })
        await spec.settle()
        expect(spec.innerFiber?.state).toBe(FiberState.ACTIVE)
        expect(seen).toEqual([{ value: 2 }, { value: 3 }])
      } finally {
        disposeHttp()
      }
    })

    it('unwraps !!raw values in config without evaluating nested expressions', async () => {
      const seen: any[] = []
      modules.group = (_ctx: Context, config: any) => {
        seen.push(config)
      }
      const listA = [{ expr: { __jsExpr: 'doesNotExist.value' } }]
      const listB = [{ expr: { __jsExpr: 'other.value' } }]

      const { spec } = await mount(root, { name: 'group', config: { __rawValue: listA } })
      await spec.settle()
      expect(seen).toHaveLength(1)
      expect(seen[0]).toBe(listA)

      await spec.update({ name: 'group', config: { __rawValue: listB } })
      await spec.settle()
      expect(seen).toHaveLength(2)
      expect(seen[1]).toBe(listB)
    })
  })

  describe('std:fs and host', () => {
    it('declares std:fs in spec.inject so standalone ctx.use(spec) waits for std:fs', async () => {
      const fresh = new Context()
      modules['./worker'] = () => {}
      const fiber = fresh.registry.use(specComponent, { name: './worker' })
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(fiber.state).toBe(FiberState.PENDING)

      await fresh.use(Fs, { baseUrl: 'file:///standalone/' })
      await fiber.settle()
      await fiber.ctx[Spec.key]!.settle()
      expect(fiber.state).toBe(FiberState.ACTIVE)
      expect(imported).toEqual([{ specifier: './worker', parentURL: 'file:///standalone/' }])
      await fresh.fiber.dispose()
    })

    it('requires a host on the context of the Spec instance', async () => {
      await expect(root.use((ctx: Context) => {
        new Spec(ctx, { name: 'worker' })
      })).rejects.toBeInstanceOf(TypeError)
    })

    it('inherits std:fs baseUrl intercept when the context provides no host', async () => {
      modules['./worker'] = () => {}
      const scoped = root.intercept('std:fs', { baseUrl: 'file:///app/sub/' })
      const { spec } = await mount(scoped, { name: './worker' })
      await spec.settle()

      expect(imported).toEqual([{ specifier: './worker', parentURL: 'file:///app/sub/' }])
    })

    it('uses the inherited host ctx for std:fs and logger in an isolated context without inject', async () => {
      modules['./worker'] = () => {}
      const hostCtx = root
        .intercept('std:fs', { baseUrl: 'file:///config-dir/' })
        .intercept('logger', { name: 'loader' })
      const isolated = withHost(root.isolate('std:fs').intercept('std:fs', { baseUrl: 'file:///other/' }), {
        ctx: hostCtx,
        report() {
          throw new Error('report boom')
        },
      })
      const { spec } = await mount(isolated, { name: './worker' }, undefined, [])
      await spec.settle()

      expect(spec.host).toBe(isolated[Spec.hostKey])
      expect(spec.innerFiber?.state).toBe(FiberState.ACTIVE)
      expect(imported).toEqual([{ specifier: './worker', parentURL: 'file:///config-dir/' }])
      expect(errors).toHaveLength(1)
      expect(errors[0].name).toBe('loader')
    })
  })

  describe('innerFiber reuse, updates, and concurrency', () => {
    it('reuses innerFiber on config, valid intercept, and non-disabling disabled updates', async () => {
      let seenIntercept: any
      let reads = 0
      const apply = mock.fn((ctx: Context) => {
        seenIntercept = ctx[Context.intercept]
        ctx.on('internal/update', () => {})
        return () => {}
      })
      modules.worker = apply
      await root.use(ctx => {
        ctx.provide('settings', {
          get enabled() { reads++; return true },
        })
      })

      const { spec } = await mount(root, {
        name: 'worker',
        disabled: { __jsExpr: '!settings.enabled' },
        intercept: { http: { tag: 'a' } },
        config: { n: 1 },
      }, undefined, ['std:fs', 'settings'])
      await spec.settle()
      const inner = spec.innerFiber!
      expect(reads).toBe(1)

      // intercept update in place
      await spec.update({
        name: 'worker',
        disabled: { __jsExpr: '!settings.enabled' },
        intercept: { http: { tag: 'b' } },
        config: { n: 1 },
      })
      expect(spec.innerFiber).toBe(inner)
      expect(seenIntercept.http).toEqual({ tag: 'b' })
      expect(reads).toBe(1)

      // config update without re-evaluating unchanged disabled expression
      await spec.update({
        name: 'worker',
        disabled: { __jsExpr: '!settings.enabled' },
        intercept: { http: { tag: 'b' } },
        config: { n: 2 },
      })
      expect(spec.innerFiber).toBe(inner)
      expect(inner.config).toEqual({ n: 2 })
      expect(reads).toBe(1)

      // disabled expression changes but remains false
      await spec.update({
        name: 'worker',
        disabled: { __jsExpr: 'false' },
        intercept: { http: { tag: 'b' } },
        config: { n: 2 },
      })
      expect(spec.innerFiber).toBe(inner)
      expect(apply.mock.calls).toHaveLength(1)
    })

    it('does not wait for innerFiber.settle(), locates invalid inner config via locate, and cancels slow loads without deadlock', async () => {
      const gate = Promise.withResolvers<void>()
      const entered = Promise.withResolvers<void>()
      const seen: number[] = []
      modules.worker = Object.assign(async (_ctx: Context, config: { value: number }) => {
        seen.push(config.value)
        if (config.value === 2) {
          entered.resolve()
          await gate.promise
        }
      }, { Config: numberConfig })

      const located: [PropertyKey[], number | undefined][] = []
      const hosted = withHost(root, {
        locate(_spec, path, offset) {
          located.push([path, offset])
          return { filename: '/app/cordis.yml', line: 5, column: 3 }
        },
      })
      const { spec } = await mount(hosted, {
        name: 'worker',
        config: { value: 1 },
      }, {
        getStack: () => ['    at parent (/app/main.yml:1:3)'],
      })
      await spec.settle()
      const inner = spec.innerFiber!

      // invalid inner config is relocated and logged while keeping the previous innerFiber running
      located.length = 0
      errors.length = 0
      await spec.update({ name: 'worker', config: { value: 'bad' } })
      await spec.settle()
      expect(located).toContainEqual([['config', 'value'], undefined])
      expect(errors).toHaveLength(1)
      expect(errors[0].args[0]).toBeInstanceOf(ValidationError)
      expect(errors[0].args[0].message).toContain('/app/cordis.yml:5:3')
      expect(errors[0].args[0].stack).toContain('    at worker (/app/cordis.yml:5:3)\n    at parent (/app/main.yml:1:3)')
      expect(spec.innerFiber).toBe(inner)
      expect(inner.state).toBe(FiberState.ACTIVE)
      expect(inner.config).toEqual({ value: 1 })

      // valid update resolves before slow reload settles
      await spec.update({ name: 'worker', config: { value: 2 } })
      expect(inner.config).toEqual({ value: 2 })
      await entered.promise

      // can disable while inner fiber is still loading without deadlock
      await spec.update({ name: 'worker', disabled: true, config: { value: 2 } })
      gate.resolve()
      await spec.settle()
      expect(spec.innerFiber).toBeUndefined()
      expect(seen).toEqual([1, 2])
    })

    it('converges on same-stack ABA updates (0 -> 1 -> 0) and rename after config update', async () => {
      const seen: number[] = []
      modules.a = (_ctx: Context, config: number) => {
        seen.push(config)
      }
      modules.b = (_ctx: Context, config: number) => {
        seen.push(config * 100)
      }

      const { spec } = await mount(root, { name: 'a', config: 0 })
      await spec.settle()

      const p = spec.update({ name: 'a', config: 1 })
      const q = spec.update({ name: 'a', config: 0 })
      await Promise.all([p, q])
      await spec.settle()
      expect(spec.config.config).toBe(0)
      expect(spec.innerFiber?.config).toBe(0)
      expect(seen.at(-1)).toBe(0)

      const u = spec.update({ name: 'a', config: 2 })
      const r = spec.update({ name: 'b', config: 3 })
      await Promise.allSettled([u, r])
      await spec.settle()
      expect(spec.config.name).toBe('b')
      expect(spec.config.config).toBe(3)
      expect(seen.at(-1)).toBe(300)
    })

    it('recovers when a later update replaces an invalid inner config without leaving stale state', async () => {
      const committed: any[] = []
      const apply = mock.fn()
      modules.worker = Object.assign(apply, { Config: numberConfig })

      const { fiber, spec } = await mount(root, { name: 'worker', config: { value: 1 } }, {
        commit(config) {
          committed.push(config.config)
        },
      })
      await spec.settle()
      expect(apply.mock.calls).toHaveLength(1)

      await spec.update({ name: 'worker', config: { value: 'bad' } })
      await spec.settle()
      expect(fiber.config.config).toEqual({ value: 'bad' })
      expect(spec.config.config).toEqual({ value: 'bad' })
      expect(spec.innerFiber?.config).toEqual({ value: 1 })
      expect(apply.mock.calls).toHaveLength(1)
      expect(errors).toHaveLength(1)

      // updating an unrelated option with the same invalid config does not re-run inner validation
      errors.length = 0
      await spec.update({ name: 'worker', config: { value: 'bad' }, intercept: { http: { tag: 'x' } } })
      await spec.settle()
      expect(errors).toHaveLength(0)

      // updating to a valid config applies normally
      committed.length = 0
      await spec.update({ name: 'worker', config: { value: 2 }, intercept: { http: { tag: 'x' } } })
      await spec.settle()
      expect(fiber.config.config).toEqual({ value: 2 })
      expect(spec.innerFiber?.config).toEqual({ value: 2 })
      expect(committed).toEqual([{ value: 2 }])
      expect(apply.mock.calls).toHaveLength(2)
    })

    it('allows a commit observer to await spec.settle() for the triggered load', async () => {
      const gate = Promise.withResolvers<void>()
      const apply = mock.fn()
      modules.worker = apply
      setImporter(async (specifier) => {
        if (specifier === 'worker') await gate.promise
        return { default: modules[specifier] }
      })

      let settled = false
      let waiter: Promise<void> | undefined
      const { spec } = await mount(root, { name: 'worker', disabled: true }, {
        commit() {
          waiter = spec.settle().then(() => { settled = true })
        },
      })
      await spec.settle()

      await spec.update({ name: 'worker', disabled: false })
      await Promise.resolve()
      expect(waiter).toBeDefined()
      expect(settled).toBe(false)
      expect(apply.mock.calls).toHaveLength(0)

      gate.resolve()
      await waiter
      expect(settled).toBe(true)
      expect(apply.mock.calls).toHaveLength(1)
    })

    it('strictly orders old innerFiber disposal before starting a replacement on disable->enable or rename', async () => {
      const events: string[] = []
      const release = Promise.withResolvers<void>()
      const disposing = Promise.withResolvers<void>()
      modules.a = () => {
        events.push('start:a')
        return async () => {
          events.push('dispose-begin:a')
          disposing.resolve()
          await release.promise
          events.push('dispose-end:a')
        }
      }
      modules.b = () => {
        events.push('start:b')
      }

      const { spec } = await mount(root, { name: 'a' })
      await spec.settle()

      await spec.update({ name: 'a', disabled: true })
      await disposing.promise
      await spec.update({ name: 'b', disabled: false })
      // b must not start until a finishes disposing
      await Promise.resolve()
      expect(events).toEqual(['start:a', 'dispose-begin:a'])

      release.resolve()
      await spec.settle()
      expect(events).toEqual(['start:a', 'dispose-begin:a', 'dispose-end:a', 'start:b'])
    })

    it('wakes existing spec.settle() waiters when a stalled import is cancelled and drops late rejections', async () => {
      const gateA = Promise.withResolvers<void>()
      const enteredA = Promise.withResolvers<void>()
      const applyB = mock.fn()
      modules.b = applyB
      setImporter(async (specifier) => {
        if (specifier === 'a') {
          enteredA.resolve()
          await gateA.promise
          throw new Error('late failure of a')
        }
        return { default: modules[specifier] }
      })

      const { spec } = await mount(root, { name: 'a' })
      await enteredA.promise
      const settling = spec.settle()

      // switch to b while a is stalled: existing waiter must finish without waiting for gateA
      await spec.update({ name: 'b' })
      await settling
      expect(spec.innerFiber?.state).toBe(FiberState.ACTIVE)
      expect(applyB.mock.calls).toHaveLength(1)

      // late rejection of a must neither log nor corrupt b's module key
      gateA.resolve()
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(errors).toHaveLength(0)

      const innerB = spec.innerFiber
      await spec.update({ name: 'b', config: { next: true } })
      await spec.settle()
      expect(spec.innerFiber).toBe(innerB)
    })

    it('clears module key on invalid export so a subsequent update can retry', async () => {
      modules.bad = { notAComponent: true }
      const { spec } = await mount(root, { name: 'bad' })
      await expect(spec.settle()).rejects.toThrow(/invalid component/)

      expect(spec.innerFiber).toBeUndefined()
      expect(errors).toHaveLength(1)

      const fixed = mock.fn()
      modules.bad = fixed
      await spec.update({ name: 'bad' })
      await spec.settle()
      expect(spec.innerFiber?.state).toBe(FiberState.ACTIVE)
      expect(fixed.mock.calls).toHaveLength(1)
    })
  })

  describe('failures through settle()', () => {
    it('rejects while the module cannot be imported and resolves once the name is fixed', async () => {
      const { spec } = await mount(root, { name: 'missing' })
      await expect(spec.settle()).rejects.toThrow(/Cannot find module 'missing'/)

      // the failure belongs to the current config: an update that imports the same name again fails again
      await spec.update({ name: 'missing', config: 1 })
      await expect(spec.settle()).rejects.toThrow(/Cannot find module 'missing'/)

      modules.ok = () => {}
      await spec.update({ name: 'ok' })
      await spec.settle()
      expect(spec.innerFiber?.state).toBe(FiberState.ACTIVE)
    })

    it('evaluates a failed disabled again on every update, and clears the failure when the spec is disabled', async () => {
      modules.worker = () => {}
      const settings: { missing?: { value: boolean } } = {}
      root.provide('settings', settings)
      const disabled = { __jsExpr: 'settings.missing.value' }
      const { spec } = await mount(root, { name: 'worker', disabled }, undefined, ['std:fs', 'settings'])
      await expect(spec.settle()).rejects.toThrow(TypeError)

      await spec.update({ name: 'worker', disabled, config: 1 })
      await expect(spec.settle()).rejects.toThrow(TypeError)
      expect(spec.innerFiber).toBeUndefined()

      // an update that leaves disabled unchanged evaluates it again
      settings.missing = { value: false }
      await spec.update({ name: 'worker', disabled, config: 2 })
      await spec.settle()
      expect(spec.innerFiber?.config).toBe(2)

      await spec.update({ name: 'worker', disabled: true })
      await spec.settle()
      expect(spec.innerFiber).toBeUndefined()

      await spec.update({ name: 'worker', disabled: false })
      await spec.settle()
      expect(spec.innerFiber?.state).toBe(FiberState.ACTIVE)
    })

    it('clears the failure when the spec fiber unloads', async () => {
      const disposeDep = root.provide('dep', {})
      const { fiber, spec } = await mount(root, { name: 'missing' }, undefined, ['std:fs', 'dep'])
      await expect(spec.settle()).rejects.toThrow(/Cannot find module/)

      await disposeDep()
      expect(fiber.state).toBe(FiberState.PENDING)
      await spec.settle()
    })
  })

  describe('lifecycle ownership, self-changes, and reporting', () => {
    it('commits component self-update and self-disposal, reports identical Fiber instance, and waits for teardown', async () => {
      const committed: SpecConfig[] = []
      const reports: [string, Fiber][] = []
      const reporters = new Set<Spec>()
      const release = Promise.withResolvers<void>()
      const disposing = Promise.withResolvers<void>()
      let disposed = false
      let hold = false

      modules.worker = (_ctx: Context) => () => {
        if (!hold) return
        disposing.resolve()
        return release.promise.then(() => { disposed = true })
      }

      const hosted = withHost(root, {
        report(type, fiber, spec) {
          reports.push([type, fiber])
          reporters.add(spec)
        },
      })
      const { spec } = await mount(hosted, {
        name: 'worker',
        config: { a: 1 },
      }, {
        commit(config) {
          committed.push(config)
        },
      })
      await spec.settle()
      const inner = spec.innerFiber!
      expect(reports).toEqual([['apply', inner]])

      // reload reports the same fiber instance
      await spec.update({ name: 'worker', config: { a: 2 } })
      expect(reports).toEqual([['apply', inner], ['reload', inner]])
      expect(reports[0][1]).toBe(inner)
      expect(reports[1][1]).toBe(inner)

      // component self-update
      await inner.update({ a: 3 })
      expect(spec.config.config).toEqual({ a: 3 })
      expect(committed.at(-1)?.config).toEqual({ a: 3 })

      // component self-disposal
      hold = true
      void inner.dispose()
      await disposing.promise
      expect(spec.disabled).toBe(true)
      expect(spec.config.disabled).toBe(true)
      expect(committed.at(-1)?.disabled).toBe(true)
      expect(reports.map(([type]) => type)).toEqual(['apply', 'reload', 'unload'])
      expect(reports[2][1]).toBe(inner)
      expect([...reporters]).toEqual([spec])

      // spec.settle() must wait for the self-disposing innerFiber to finish unloading
      let settled = false
      const waiting = spec.settle().then(() => { settled = true })
      await Promise.resolve()
      expect(settled).toBe(false)
      expect(disposed).toBe(false)

      release.resolve()
      await waiting
      expect(disposed).toBe(true)
    })

    it('rejects updates on a stale Spec instance after parent dependency loss and waits for detached disposal on unload', async () => {
      const disposeDep = root.provide('dep', {})
      const release = Promise.withResolvers<void>()
      const disposing = Promise.withResolvers<void>()
      let cleanedUp = false

      modules.worker = () => () => {
        disposing.resolve()
        return release.promise.then(() => { cleanedUp = true })
      }

      const { fiber, spec } = await mount(root, { name: 'worker' }, undefined, ['dep'])
      await spec.settle()

      // proactively disable (detaches innerFiber from specFiber disposables into _disposeTask)
      await spec.update({ name: 'worker', disabled: true })
      await disposing.promise

      // lose outer dependency: specFiber unload must wait for the detached _disposeTask
      const unloading = disposeDep()
      await Promise.resolve()
      expect(cleanedUp).toBe(false)
      expect(fiber.state).toBe(FiberState.UNLOADING)

      release.resolve()
      await unloading
      await fiber.settle()
      expect(cleanedUp).toBe(true)
      expect(fiber.state).toBe(FiberState.PENDING)

      // stale Spec instance cannot be updated after parent unload
      await expect(spec.update({ name: 'worker', disabled: false })).rejects.toMatchObject({
        code: 'INACTIVE_EFFECT',
      })
    })

    it('relocates import and expression errors with locate and falls back to spec getStack without it', async () => {
      const { spec } = await mount(withHost(root, {
        locate(_spec, path) {
          if (!path.length) return { filename: '/app/cordis.yml', line: 1, column: 3 }
          if (path[0] === 'name') return { filename: '/app/cordis.yml', line: 2, column: 9 }
        },
      }), {
        name: './missing',
      }, {
        getStack: () => ['    at parent (/app/main.yml:1:3)'],
      })
      await expect(spec.settle()).rejects.toThrow(/Cannot find module/)
      expect(errors).toHaveLength(1)
      expect(errors[0].args[0].message).toContain('(at name, /app/cordis.yml:2:9)')
      expect(errors[0].args[0].stack).toContain('    at ./missing (/app/cordis.yml:1:3)\n    at parent (/app/main.yml:1:3)')

      // expression error with locate relocates using path + offset
      errors.length = 0
      const exprOffsets: [PropertyKey[], number | undefined][] = []
      const { spec: exprSpec } = await mount(withHost(root, {
        locate(_spec, path, offset) {
          exprOffsets.push([path, offset])
          return { filename: '/app/cordis.yml', line: 3, column: 13 + (offset ?? 0) }
        },
      }), {
        name: './missing',
        disabled: { __jsExpr: '1 + missingVar' },
      }, {
        getStack: () => ['    at a (/app/cordis.yml:1:3)'],
      })
      await expect(exprSpec.settle()).rejects.toThrow(/missingVar/)
      expect(exprOffsets.some(([path, offset]) => path[0] === 'disabled' && typeof offset === 'number')).toBe(true)
      expect(errors).toHaveLength(1)
      expect(errors[0].args[0].stack).toContain('    at disabled (/app/cordis.yml:3:')
      expect(errors[0].args[0].stack).toContain('    at a (/app/cordis.yml:1:3)')

      // without locate, direct spec usage splices specFiber.options.getStack without synthetic config/location frames
      errors.length = 0
      const { spec: directSpec } = await mount(root, {
        name: './missing',
        disabled: { __jsExpr: 'missingVar' },
      }, {
        getStack: () => ['    at callSite (/app/main.ts:10:5)'],
      })
      await expect(directSpec.settle()).rejects.toThrow(/missingVar/)
      expect(errors).toHaveLength(1)
      expect(errors[0].args[0].stack).toContain('    at callSite (/app/main.ts:10:5)')
      expect(errors[0].args[0].stack).not.toContain('    at disabled (')
    })

    it('isolates errors thrown by report and commit callbacks during disposal', async () => {
      modules.worker = () => {}
      const { spec } = await mount(withHost(root, {
        report(type) {
          if (type === 'unload') throw new Error('report boom')
        },
      }), {
        name: 'worker',
      }, {
        commit() {
          throw new Error('commit boom')
        },
      })
      await spec.settle()
      const inner = spec.innerFiber!
      await inner.dispose()

      expect(inner.state).toBe(FiberState.DISPOSED)
      expect(root.registry.get(modules.worker)).toBeUndefined()
      expect(errors.map(m => m.args[0]?.message)).toEqual(['report boom', 'commit boom'])
    })

    it('does not commit child self-update or self-disposal after outer dispose starts while UPDATING', async () => {
      const committed: SpecConfig[] = []
      modules.a = () => {}

      for (const action of ['update', 'dispose'] as const) {
        committed.length = 0
        const { fiber, spec } = await mount(root, { name: 'a', config: 0 }, {
          commit(config) {
            committed.push(config)
          },
        })
        await spec.settle()
        const inner = spec.innerFiber!

        // put outer fiber into UPDATING, then permanently dispose it (uid becomes null while state is UPDATING)
        void spec.update({ name: 'a', config: 0 }, true)
        const disposing = fiber.dispose()
        expect(fiber.uid).toBe(null)
        expect(fiber.state).toBe(FiberState.UPDATING)

        if (action === 'update') {
          await inner.update(12)
        } else {
          await inner.dispose()
        }
        await disposing
        expect(committed).toEqual([])
      }
    })

    it('waits for a child that self-disposes while parent UNLOADING awaits service dependents', async () => {
      const depEntered = Promise.withResolvers<void>()
      const depRelease = Promise.withResolvers<void>()
      const childEntered = Promise.withResolvers<void>()
      const childRelease = Promise.withResolvers<void>()
      let childDone = false

      modules.child = () => () => {
        childEntered.resolve()
        return childRelease.promise.then(() => { childDone = true })
      }

      const { fiber, spec } = await mount(root, { name: 'child' })
      await spec.settle()
      const inner = spec.innerFiber!

      // provide a service on spec.ctx with a sibling dependent whose teardown pauses at depRelease
      spec.ctx.provide('p', {})
      await root.inject(['p'], () => () => {
        depEntered.resolve()
        return depRelease.promise
      })

      let parentDone = false
      const disposing = fiber.dispose().then(() => { parentDone = true })
      await depEntered.promise
      expect(fiber.state).toBe(FiberState.UNLOADING)

      // child self-disposes while parent is paused waiting for service dependents
      void inner.dispose()
      await childEntered.promise

      // releasing the dependent must not finish parent disposal until the child teardown finishes
      depRelease.resolve()
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(childDone).toBe(false)
      expect(parentDone).toBe(false)

      childRelease.resolve()
      await disposing
      expect(childDone).toBe(true)
      expect(parentDone).toBe(true)
    })

    it('propagates child self-update and self-disposal through nested Specs while preserving unrelated expressions', async () => {
      const outerCommits: SpecConfig[] = []
      modules.spec = specComponent
      modules.leaf = () => {}

      const { spec: outer } = await mount(root, {
        name: 'spec',
        config: {
          name: 'leaf',
          disabled: { __jsExpr: 'false' },
          intercept: { http: { tag: { __jsExpr: '"v1"' } } },
          config: 0,
        },
      }, {
        commit(config) {
          outerCommits.push(config)
        },
      })
      await outer.settle()
      const inner = outer.innerFiber!.ctx[Spec.key]!
      await inner.settle()
      const leaf = inner.innerFiber!

      await leaf.update(2)
      expect(leaf.config).toBe(2)
      expect(inner.config.config).toBe(2)
      expect(outer.config.config.config).toBe(2)
      expect(outer.config.config.disabled).toEqual({ __jsExpr: 'false' })
      expect(outer.config.config.intercept).toEqual({ http: { tag: { __jsExpr: '"v1"' } } })
      expect(outerCommits.at(-1)?.config.config).toBe(2)
      expect(outerCommits.at(-1)?.config.disabled).toEqual({ __jsExpr: 'false' })

      await leaf.dispose()
      expect(inner.disabled).toBe(true)
      expect(inner.config.disabled).toBe(true)
      expect(outer.config.config.disabled).toBe(true)
      expect(outer.config.config.intercept).toEqual({ http: { tag: { __jsExpr: '"v1"' } } })
      expect(outerCommits.at(-1)?.config.disabled).toBe(true)
    })

    it('does not add per-Spec global listeners that break unrelated components at scale', async () => {
      const fibers: Fiber[] = []
      for (let i = 0; i < 2500; i++) {
        fibers.push(root.registry.use(specComponent, { name: 'unused', disabled: true }))
      }
      await Promise.all(fibers.map(f => f.settle()))

      const applied = mock.fn()
      const other = await root.use(applied)
      expect(other.state).toBe(FiberState.ACTIVE)
      expect(applied.mock.calls).toHaveLength(1)
    })
  })
})
