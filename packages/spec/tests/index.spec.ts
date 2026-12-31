import { mock } from 'node:test'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context, Fiber, FiberError, FiberState, Service, ValidationError } from 'cordis'
import Logger, { LoggerLevel, Message } from '@cordisjs/logger'
import Fs from '@cordisjs/fs'
import { Spec, SpecHost, SpecConfig, validateSpecConfig } from '../src/index.ts'
import { getImporter, setImporter } from '../src/import.ts'

declare module 'cordis' {
  interface Services {
    dep: any
    p: any
    env: any
    settings: any
    http: any
    other: any
    service: any
    bar: any
    svc: { tag: string }
  }
}

describe('Spec', () => {
  const initialImporter = getImporter()
  let root!: Context
  let errors: Message[]
  let modules: Record<string, any>
  let imported: { specifier: string; parentURL: string | undefined }[]
  let innerFibers: Map<Spec, Fiber>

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
    innerFibers = new Map()
    await root.use(Logger)
    root.get('std:logger')!.exporter({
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

  /** The inner fiber of `spec`, as reported to the host. */
  function innerOf(spec: Spec) {
    return innerFibers.get(spec)
  }

  /** Create a spec fiber under a host that records the inner fibers and forwards to the inherited host. */
  function create(ctx: Context, config: SpecConfig, options?: Fiber.Options) {
    const host = ctx[Spec.hostKey]
    const recorder: SpecHost = {
      ctx: (host?.ctx ?? ctx) as Context.Inject<'std:fs'>,
      locate: host?.locate && ((spec, path, offset) => host.locate!(spec, path, offset)),
      commit: host?.commit && ((spec, patch) => host.commit!(spec, patch)),
      attach: host?.attach && (spec => host.attach!(spec)),
      detach: host?.detach && ((spec, task) => host.detach!(spec, task)),
      report(type, fiber, spec) {
        if (type === 'apply') innerFibers.set(spec, fiber)
        if (type === 'unload' && innerFibers.get(spec) === fiber) innerFibers.delete(spec)
        return host?.report?.call(host, type, fiber, spec)
      },
    }
    return Context.extend(ctx, { [Spec.hostKey]: recorder }).isolate('spec').use(Spec, config, options)
  }

  async function mount(ctx: Context, config: SpecConfig, options?: Fiber.Options) {
    const fiber = create(ctx, config, options)
    // settle only the spec fiber without unwrapping the `Spec`
    await fiber.then(() => {})
    return { fiber, spec: fiber.ctx[Spec.key]! }
  }

  function withHost(ctx: Context, host: Omit<SpecHost, 'ctx'> & { ctx?: Context }) {
    return Context.extend(ctx, { [Spec.hostKey]: { ctx, ...host } })
  }

  describe('config validation', () => {
    it('rejects invalid SpecConfig on creation when the fiber is awaited, and on specFiber.update()', async () => {
      await expect(root.isolate('spec').use(Spec, { name: 123 as any })).rejects.toBeInstanceOf(ValidationError)
      await expect(root.isolate('spec').use(Spec, { name: 'a', disabled: 'yes' as any })).rejects.toBeInstanceOf(ValidationError)
      await expect(root.isolate('spec').use(Spec, { name: 'a', intercept: [] as any })).rejects.toBeInstanceOf(ValidationError)

      modules.ok = () => {}
      const { fiber, spec } = await mount(root, { name: 'ok' })
      await spec
      await expect(fiber.update({ name: 'ok', disabled: 'yes' as any })).rejects.toBeInstanceOf(ValidationError)
      expect(innerOf(spec)?.state).toBe(FiberState.ACTIVE)
    })

    it('rejects invalid SpecConfig immediately on spec.update() without mutating state', async () => {
      modules.ok = () => {}
      const { spec } = await mount(root, { name: 'ok', config: { a: 1 } })
      await spec
      const inner = innerOf(spec)

      await expect(spec.update({ name: null as any })).rejects.toBeInstanceOf(ValidationError)
      await expect(spec.update({ name: 'ok', disabled: 1 as any })).rejects.toBeInstanceOf(ValidationError)
      await expect(spec.update({ name: 'ok', intercept: 'bad' as any })).rejects.toBeInstanceOf(ValidationError)
      expect(innerOf(spec)).toBe(inner)
      expect(spec.config.config).toEqual({ a: 1 })
    })
  })

  describe('evaluation order and context', () => {
    it('does not import when disabled by expression and imports once enabled', async () => {
      const apply = mock.fn()
      modules.worker = apply
      await root.provide(['settings'], (ctx) => { ctx.settings = { enabled: false } })

      const { spec } = await mount(root, {
        name: 'worker',
        disabled: { __jsExpr: '!settings.enabled' },
        inject: ['settings'],
      })
      await spec

      expect(imported).toHaveLength(0)
      expect(innerOf(spec)).toBeUndefined()
      expect(apply.mock.calls).toHaveLength(0)

      await spec.update({ name: 'worker', disabled: { __jsExpr: 'false' }, inject: ['settings'] })
      await spec
      expect(innerOf(spec)?.state).toBe(FiberState.ACTIVE)
      expect(imported).toHaveLength(1)
      expect(apply.mock.calls).toHaveLength(1)
    })

    it('does not import when intercept fails and recovers when only intercept is fixed', async () => {
      let seenIntercept: any
      const apply = mock.fn((ctx: Context) => {
        seenIntercept = ctx[Context.intercept]
      })
      modules.worker = apply
      await root.provide(['settings'], (ctx) => { ctx.settings = { proxy: 'p1' } })

      const { spec } = await mount(root, {
        name: 'worker',
        intercept: { http: { proxy: { __jsExpr: 'settings.missing.value' } } },
        inject: ['settings'],
      })
      await expect(spec).rejects.toThrow(TypeError)

      expect(innerOf(spec)).toBeUndefined()
      expect(imported).toHaveLength(0)
      expect(apply.mock.calls).toHaveLength(0)
      expect(errors).toHaveLength(1)

      // fixing only `intercept` (without changing `disabled`) recovers the component
      await spec.update({
        name: 'worker',
        intercept: { http: { proxy: { __jsExpr: 'settings.proxy' } } },
        inject: ['settings'],
      })
      await spec
      expect(innerOf(spec)?.state).toBe(FiberState.ACTIVE)
      expect(imported).toHaveLength(1)
      expect(apply.mock.calls).toHaveLength(1)
      expect(seenIntercept.http).toEqual({ proxy: 'p1' })
    })

    it('evaluates config in the spec context and rejects reading the component inject', async () => {
      await root.provide(['settings'], (ctx) => { ctx.settings = { value: 1 } })
      const own = Object.assign(mock.fn(), { inject: ['settings'] })
      modules.own = own

      const { spec } = await mount(root, {
        name: 'own',
        config: { value: { __jsExpr: 'settings.value' } },
      })
      await expect(spec).rejects.toThrow(/without inject/)
      expect(innerOf(spec)?.state).toBe(FiberState.FAILED)
      expect(own.mock.calls).toHaveLength(0)
    })

    it('accepts config updates referencing the declared inject while inner fiber is PENDING or FAILED', async () => {
      await root.provide(['settings'], (ctx) => { ctx.settings = { value: 1 } })
      let fail = true
      const seen: any[] = []
      modules.needy = Object.assign((_ctx: Context, config: any) => {
        seen.push(config)
        if (fail) throw new Error('boom')
      }, { inject: ['http'] })

      const { spec } = await mount(root, {
        name: 'needy',
        config: { value: { __jsExpr: 'settings.value' } },
        inject: ['settings'],
      })
      await spec
      expect(innerOf(spec)?.state).toBe(FiberState.PENDING)

      // update while PENDING
      await spec.update({ name: 'needy', config: { value: { __jsExpr: 'settings.value + 1' } }, inject: ['settings'] })
      // Missing dependencies keep inner validation outside settlement.
      await vi.waitFor(() => expect(innerOf(spec)?.config).toEqual({ value: { __jsExpr: 'settings.value + 1' } }))

      // provide dependency -> component runs and fails
      const httpProvider = root.provide(['http'], (ctx) => { ctx.http = {} })
      await httpProvider
      try {
        await expect(spec).rejects.toThrow('boom')
        expect(innerOf(spec)?.state).toBe(FiberState.FAILED)
        expect(seen).toEqual([{ value: 2 }])

        // recover from FAILED through spec.update()
        fail = false
        await spec.update({ name: 'needy', config: { value: { __jsExpr: 'settings.value + 2' } }, inject: ['settings'] })
        await spec
        expect(innerOf(spec)?.state).toBe(FiberState.ACTIVE)
        expect(seen).toEqual([{ value: 2 }, { value: 3 }])
      } finally {
        httpProvider.dispose()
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
      await spec
      expect(seen).toHaveLength(1)
      expect(seen[0]).toBe(listA)

      await spec.update({ name: 'group', config: { __rawValue: listB } })
      await spec
      expect(seen).toHaveLength(2)
      expect(seen[1]).toBe(listB)
    })
  })

  describe('std:fs and host', () => {
    it('requires a host on the context of the Spec instance', async () => {
      await expect(root.isolate('spec').use(Spec, { name: 'worker' })).rejects.toBeInstanceOf(TypeError)
    })

    it('resolves names with the std:fs of the host ctx and reports errors through its logger', async () => {
      modules['./worker'] = () => {}
      const hostCtx = root
        .intercept('std:fs', { baseUrl: 'file:///config-dir/' })
        .intercept('std:logger', { name: 'loader' })
      const hosted = withHost(root.intercept('std:fs', { baseUrl: 'file:///other/' }), {
        ctx: hostCtx,
        report() {
          throw new Error('report boom')
        },
      })
      const { spec } = await mount(hosted, { name: './worker' })
      await spec

      expect(innerOf(spec)?.state).toBe(FiberState.ACTIVE)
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
        ctx.fiber.on('update', () => {})
        return () => {}
      })
      modules.worker = apply
      await root.provide(['settings'], (ctx) => {
        ctx.settings = {
          get enabled() { reads++; return true },
        }
      })

      const { spec } = await mount(root, {
        name: 'worker',
        disabled: { __jsExpr: '!settings.enabled' },
        intercept: { http: { tag: 'a' } },
        config: { n: 1 },
        inject: ['settings'],
      })
      await spec
      const inner = innerOf(spec)!
      expect(reads).toBe(1)

      // intercept update in place
      await spec.update({
        name: 'worker',
        disabled: { __jsExpr: '!settings.enabled' },
        intercept: { http: { tag: 'b' } },
        inject: ['settings'],
        config: { n: 1 },
      })
      expect(innerOf(spec)).toBe(inner)
      expect(seenIntercept.http).toEqual({ tag: 'b' })
      expect(reads).toBe(1)

      // config update without re-evaluating unchanged disabled expression
      await spec.update({
        name: 'worker',
        disabled: { __jsExpr: '!settings.enabled' },
        intercept: { http: { tag: 'b' } },
        inject: ['settings'],
        config: { n: 2 },
      })
      expect(innerOf(spec)).toBe(inner)
      await spec
      expect(inner.config).toEqual({ n: 2 })
      expect(reads).toBe(1)

      // disabled expression changes but remains false
      await spec.update({
        name: 'worker',
        disabled: { __jsExpr: 'false' },
        intercept: { http: { tag: 'b' } },
        inject: ['settings'],
        config: { n: 2 },
      })
      expect(innerOf(spec)).toBe(inner)
      expect(apply.mock.calls).toHaveLength(1)
    })

    it('waits for inner validation without delaying declaration acceptance', async () => {
      const initial = Promise.withResolvers<void>()
      const update = Promise.withResolvers<void>()
      const validating = Promise.withResolvers<void>()
      modules.worker = class {
        static Config = {
          '~standard': {
            version: 1 as const,
            vendor: 'test',
            async validate(value: unknown) {
              if (value === 1) {
                validating.resolve()
                await initial.promise
              } else {
                await update.promise
              }
              return { value }
            },
          },
        }

        constructor(ctx: Context, public value: number) {
          ctx.fiber.on('update', (value) => {
            this.value = value
          })
        }
      }
      const { fiber, spec } = await mount(root, { name: 'worker', config: 1 })
      await validating.promise
      expect(spec.state).toBe(FiberState.VALIDATING)
      initial.resolve()
      const instance = await spec
      const inner = innerOf(spec)!
      await spec.update({ name: 'worker', config: 2 })
      await fiber.settle()
      expect(spec.state).toBe(FiberState.UPDATING)
      expect(spec.inertia).toBeDefined()
      expect(inner.snapshot).toEqual({ state: FiberState.UPDATING, value: instance, inertia: inner.inertia })
      expect(instance).toMatchObject({ value: 1 })
      const waiter = spec.then(value => value)
      update.resolve()
      expect(await waiter).toBe(instance)
      expect(instance).toMatchObject({ value: 2 })
    })

    it('does not wait for innerFiber, locates invalid inner config via locate, and cancels slow loads without deadlock', async () => {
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

      const located: [readonly PropertyKey[], number | undefined][] = []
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
      await spec
      const inner = innerOf(spec)!

      // invalid inner config is relocated and logged while keeping the previous innerFiber running
      located.length = 0
      errors.length = 0
      await spec.update({ name: 'worker', config: { value: 'bad' } })
      await spec
      expect(errors).toHaveLength(1)
      expect(located.filter(([path]) => path[0] === 'config')).toEqual([[['config', 'value'], undefined]])
      expect(errors[0].args[0]).toBeInstanceOf(ValidationError)
      expect(errors[0].args[0].message).toContain('/app/cordis.yml:5:3')
      expect(errors[0].args[0].stack).toBe(`ValidationError: ${errors[0].args[0].message}\n    at worker (/app/cordis.yml:5:3)\n    at parent (/app/main.yml:1:3)`)
      expect(innerOf(spec)).toBe(inner)
      expect(inner.state).toBe(FiberState.ACTIVE)
      expect(inner.config).toEqual({ value: 1 })

      // valid update resolves before slow reload settles
      await spec.update({ name: 'worker', config: { value: 2 } })
      await entered.promise
      expect(inner.config).toEqual({ value: 2 })

      // can disable while inner fiber is still loading with a pending update without deadlock or logging disposal error
      errors.length = 0
      await spec.update({ name: 'worker', config: { value: 3 } })
      await spec.update({ name: 'worker', disabled: true, config: { value: 3 } })
      gate.resolve()
      await spec
      expect(innerOf(spec)).toBeUndefined()
      expect(seen).toEqual([1, 2])
      expect(errors).toHaveLength(0)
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
      await spec

      const p = spec.update({ name: 'a', config: 1 })
      const q = spec.update({ name: 'a', config: 0 })
      await Promise.all([p, q])
      await spec
      expect(spec.config.config).toBe(0)
      expect(seen.at(-1)).toBe(0)

      const u = spec.update({ name: 'a', config: 2 })
      const r = spec.update({ name: 'b', config: 3 })
      await Promise.allSettled([u, r])
      await spec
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
      await spec
      expect(apply.mock.calls).toHaveLength(1)

      await spec.update({ name: 'worker', config: { value: 'bad' } })
      await spec
      expect(errors).toHaveLength(1)
      expect(fiber.config.config).toEqual({ value: 'bad' })
      expect(spec.config.config).toEqual({ value: 'bad' })
      expect(innerOf(spec)?.config).toEqual({ value: 1 })
      expect(apply.mock.calls).toHaveLength(1)

      // updating an unrelated option with the same invalid config does not re-run inner validation
      errors.length = 0
      await spec.update({ name: 'worker', config: { value: 'bad' }, intercept: { http: { tag: 'x' } } })
      await spec
      expect(errors).toHaveLength(0)

      // updating to a valid config applies normally
      committed.length = 0
      await spec.update({ name: 'worker', config: { value: 2 }, intercept: { http: { tag: 'x' } } })
      await spec
      expect(apply.mock.calls).toHaveLength(2)
      expect(fiber.config.config).toEqual({ value: 2 })
      expect(innerOf(spec)?.config).toEqual({ value: 2 })
      expect(committed).toEqual([{ value: 2 }])
    })

    it.each([
      { label: 'object', value: { n: 1 } },
      { label: 'array', value: [1] },
      { label: 'primitive', value: 1 },
    ])('does not write back a delayed $label declaration after a later one fails', async ({ value }) => {
      const gate = Promise.withResolvers<void>()
      const started = Promise.withResolvers<void>()
      const applied = Promise.withResolvers<unknown>()
      const commits: Partial<SpecConfig>[] = []
      modules.worker = {
        Config: {
          '~standard': {
            version: 1,
            vendor: 'test',
            async validate(input: unknown) {
              if (input === 'bad') return { issues: [{ message: 'invalid' }] }
              if (input !== 0) {
                started.resolve()
                await gate.promise
              }
              return { value: input }
            },
          },
        },
        apply(ctx: Context) {
          ctx.fiber.on('update', config => { applied.resolve(config) })
        },
      }
      const hosted = withHost(root, { commit(_spec, patch) { commits.push(patch) } })
      const { spec } = await mount(hosted, { name: 'worker', config: 0 })
      await spec
      const inner = innerOf(spec)!
      await spec.update({ name: 'worker', config: value })
      await started.promise
      await spec.update({ name: 'worker', config: 'bad' })
      await vi.waitFor(() => expect(errors).toHaveLength(1))
      gate.resolve()
      expect(await applied.promise).toEqual(value)
      expect(spec.config.config).toBe('bad')
      expect(commits).toEqual([])

      // The same raw input now belongs to an update submitted by the component.
      const raw = inner.config
      expect(raw).not.toBe(value)
      await inner.update(raw)
      expect(commits).toEqual([{ config: raw }])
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
      await spec

      await spec.update({ name: 'a', disabled: true })
      await disposing.promise
      await spec.update({ name: 'b', disabled: false })
      // b must not start until a finishes disposing
      await Promise.resolve()
      expect(events).toEqual(['start:a', 'dispose-begin:a'])

      release.resolve()
      await spec
      expect(events).toEqual(['start:a', 'dispose-begin:a', 'dispose-end:a', 'start:b'])
    })

    it('wakes existing waiters of the spec when a stalled import is cancelled and drops late rejections', async () => {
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
      const settling = spec.then()

      // switch to b while a is stalled: existing waiter must finish without waiting for gateA
      await spec.update({ name: 'b' })
      await settling
      expect(innerOf(spec)?.state).toBe(FiberState.ACTIVE)
      expect(applyB.mock.calls).toHaveLength(1)

      // late rejection of a must neither log nor affect b
      gateA.resolve()
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(errors).toHaveLength(0)

      const innerB = innerOf(spec)
      await spec.update({ name: 'b', config: { next: true } })
      await spec
      expect(innerOf(spec)).toBe(innerB)
    })

    it('retries an invalid export on a subsequent update', async () => {
      modules.bad = { notAComponent: true }
      const { spec } = await mount(root, { name: 'bad' })
      await expect(spec).rejects.toThrow(/invalid component/)

      expect(innerOf(spec)).toBeUndefined()
      expect(errors).toHaveLength(1)

      const fixed = mock.fn()
      modules.bad = fixed
      await spec.update({ name: 'bad' })
      await spec
      expect(innerOf(spec)?.state).toBe(FiberState.ACTIVE)
      expect(fixed.mock.calls).toHaveLength(1)
    })
  })

  describe('failures through then()', () => {
    it('rejects while the module cannot be imported and resolves once the name is fixed', async () => {
      const { spec } = await mount(root, { name: 'missing' })
      await expect(spec).rejects.toThrow(/Cannot find module 'missing'/)

      // the failure belongs to the current config: an update that imports the same name again fails again
      await spec.update({ name: 'missing', config: 1 })
      await expect(spec).rejects.toThrow(/Cannot find module 'missing'/)

      modules.ok = () => {}
      await spec.update({ name: 'ok' })
      await spec
      expect(innerOf(spec)?.state).toBe(FiberState.ACTIVE)
    })

    it('evaluates a failed disabled again on every update, and clears the failure when the spec is disabled', async () => {
      modules.worker = () => {}
      const settings: { missing?: { value: boolean } } = {}
      await root.provide(['settings'], (ctx) => { ctx.settings = settings })
      const disabled = { __jsExpr: 'settings.missing.value' }
      const { spec } = await mount(root, { name: 'worker', disabled, inject: ['settings'] })
      await expect(spec).rejects.toThrow(TypeError)

      await spec.update({ name: 'worker', disabled, config: 1, inject: ['settings'] })
      await expect(spec).rejects.toThrow(TypeError)
      expect(innerOf(spec)).toBeUndefined()

      // an update that leaves disabled unchanged evaluates it again
      settings.missing = { value: false }
      await spec.update({ name: 'worker', disabled, config: 2, inject: ['settings'] })
      await spec
      expect(innerOf(spec)?.config).toBe(2)

      await spec.update({ name: 'worker', disabled: true })
      await spec
      expect(innerOf(spec)).toBeUndefined()

      await spec.update({ name: 'worker', disabled: false })
      await spec
      expect(innerOf(spec)?.state).toBe(FiberState.ACTIVE)
    })

    it('clears the failure when the spec fiber is disposed', async () => {
      const depProvider = root.provide(['dep'], (ctx) => { ctx.dep = {} })
      await depProvider
      let fiber!: Fiber
      await root.inject(['dep'], (ctx) => {
        fiber = create(withHost(ctx, { ctx: root }), { name: 'missing' })
      })
      await fiber.then(() => {})
      const spec = fiber.ctx[Spec.key]!
      await expect(spec).rejects.toThrow(/Cannot find module/)

      await depProvider.dispose()
      expect(fiber.state).toBe(FiberState.DISPOSED)
      await spec
    })

    it('clears an inject failure when the spec fiber is disposed', async () => {
      modules.worker = () => {}
      const depProvider = root.provide(['dep'], (ctx) => { ctx.dep = {} })
      await depProvider
      let fiber!: Fiber
      await root.inject(['dep'], (ctx) => {
        fiber = create(withHost(ctx, { ctx: root }), { name: 'worker', inject: { dep: { __jsExpr: 'missingVar' } } })
      })
      await fiber.then(() => {})
      const spec = fiber.ctx[Spec.key]!
      await expect(spec).rejects.toThrow(/missingVar/)

      await depProvider.dispose()
      expect(fiber.state).toBe(FiberState.DISPOSED)
      await spec
    })
  })

  describe('lifecycle ownership, self-changes, and reporting', () => {
    it('reports the inner fiber before a component disposes itself during startup', async () => {
      const reports: string[] = []
      const hosted = withHost(root, { report(type) { reports.push(type) } })
      modules.worker = (ctx: Context) => { ctx.fiber.dispose() }
      const { spec } = await mount(hosted, { name: 'worker' })
      await spec
      expect(reports).toEqual(['apply', 'unload'])
      expect(spec.config.disabled).toBe(true)
      expect(innerOf(spec)).toBeUndefined()
    })

    it.each(['fiber', 'spec'])('handles an update from the %s during component startup', async (source) => {
      let update!: Promise<void>
      const received: unknown[] = []
      modules.worker = (ctx: Context) => {
        ctx.fiber.on('update', config => { received.push(config) })
        const config = { value: 2 }
        update = source === 'fiber' ? ctx.fiber.update(config) : ctx[Spec.key]!.update({ name: 'worker', config })
      }
      const { spec } = await mount(root, { name: 'worker', config: { value: 1 } })
      await spec
      await update
      expect(received).toEqual([{ value: 2 }])
      expect(spec.config.config).toEqual({ value: 2 })
      expect(spec.fiber?.config).toEqual({ value: 2 })
    })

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
      await spec
      const inner = innerOf(spec)!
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

      // Wait for the new execution to register its disposer.
      await inner
      hold = true
      void inner.dispose()
      await disposing.promise
      expect(innerOf(spec)).toBeUndefined()
      expect(spec.config.disabled).toBe(true)
      expect(committed.at(-1)?.disabled).toBe(true)
      expect(reports.map(([type]) => type)).toEqual(['apply', 'reload', 'unload'])
      expect(reports[2][1]).toBe(inner)
      expect([...reporters]).toEqual([spec])

      // the spec must wait for the self-disposing innerFiber to finish unloading
      let settled = false
      const waiting = spec.then(() => { settled = true })
      await Promise.resolve()
      expect(settled).toBe(false)
      expect(disposed).toBe(false)

      release.resolve()
      await waiting
      expect(disposed).toBe(true)
    })

    it('invokes Config.simplify with the schema as receiver when committing a self-update', async () => {
      const committed: SpecConfig[] = []
      const schema = {
        defaultTag: 'default',
        '~standard': {
          version: 1 as const,
          vendor: 'test',
          validate(value: any) {
            return { value: { tag: schema.defaultTag, ...value } }
          },
        },
        simplify(value: any) {
          return value.tag === this.defaultTag ? {} : value
        },
      }
      modules.worker = {
        Config: schema,
        apply() {},
      }

      const { spec } = await mount(withHost(root, {}), {
        name: 'worker',
        config: { tag: 'custom' },
      }, {
        commit(config) {
          committed.push(config)
        },
      })
      await spec

      await innerOf(spec)!.update({ tag: 'default' })
      expect(spec.config.config).toEqual({})
      expect(committed.at(-1)?.config).toEqual({})
    })

    it('rejects updates on a stale Spec instance after parent dependency loss and waits for detached disposal on unload', async () => {
      const depProvider = root.provide(['dep'], (ctx) => { ctx.dep = {} })
      await depProvider
      const release = Promise.withResolvers<void>()
      const disposing = Promise.withResolvers<void>()
      let cleanedUp = false

      modules.worker = () => () => {
        disposing.resolve()
        return release.promise.then(() => { cleanedUp = true })
      }

      let fiber!: Fiber
      await root.inject(['dep'], (ctx) => {
        fiber = create(withHost(ctx, { ctx: root }), { name: 'worker' })
      })
      await fiber
      const spec = fiber.ctx[Spec.key]!
      await spec

      // proactively disable, which detaches the inner fiber from the spec fiber
      await spec.update({ name: 'worker', disabled: true })
      await disposing.promise

      // the parent loses its dependency: the spec fiber is disposed and waits for the detached inner fiber
      const unloading = depProvider.dispose()
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(cleanedUp).toBe(false)
      expect(fiber.isDisposed).toBe(true)
      expect(fiber.state).toBe(FiberState.UNLOADING)

      release.resolve()
      await unloading
      await fiber.settle()
      expect(cleanedUp).toBe(true)
      expect(fiber.state).toBe(FiberState.DISPOSED)

      // stale Spec instance cannot be updated after parent unload
      await expect(spec.update({ name: 'worker', disabled: false })).rejects.toMatchObject({ code: 'DISPOSED' })
    })

    it.each([false, true])('locates only available validation issues without a declaration frame (async: %s)', async asyncValidation => {
      const error = new ValidationError([{ message: 'bad port', path: ['port'] }, { message: 'bad host', path: ['host'] }])
      modules.worker = { apply() {}, Config: { '~standard': {
        validate() {
          if (asyncValidation) return Promise.reject(error)
          throw error
        },
      } } }
      const { spec } = await mount(withHost(root, {
        locate(_spec, path) {
          if (path.join('.') === 'config.port') return { filename: 'app.yml', line: 4, column: 9 }
        },
      }), { name: 'worker', config: {} }, { getStack: () => [] })
      await expect(spec).rejects.toBe(error)
      expect(error.stack).toBe('ValidationError: invalid config:\n  - bad port (at port, app.yml:4:9)\n  - bad host (at host)')
    })

    it.each([new Error('ordinary'), new ValidationError([{ message: 'invalid', path: ['port'] }], 'custom')])('formats only structured validation failures without field coordinates: %s', async error => {
      const original = error.stack
      modules.worker = { apply() {}, Config: { '~standard': {
        async validate(value: unknown) {
          if (value) throw error
          return { value }
        },
      } } }
      const { spec } = await mount(withHost(root, {
        locate(_spec, path) {
          if (!path.length) return { filename: 'app.yml', line: 1, column: 3 }
        },
      }), { name: 'worker' }, { getStack: () => [] })
      await spec
      await spec.update({ name: 'worker', config: { bad: true } })
      await spec
      expect(errors).toHaveLength(1)
      expect(errors[0].args[0]).toBe(error)
      if (ValidationError.is(error)) {
        expect(error.message).toBe('invalid config:\n  - invalid (at port)')
        expect(error.stack).toBe(`${error}\n    at worker (app.yml:1:3)`)
      } else {
        expect(error.stack).toBe(original)
      }
      expect(spec.state).toBe(FiberState.ACTIVE)
    })

    it('includes the declaration once when config interpolation fails during an update', async () => {
      modules.worker = () => {}
      const { spec } = await mount(root, { name: 'worker' }, { getStack: () => ['    at parent'] })
      await spec
      await spec.update({ name: 'worker', config: { port: { __jsExpr: 'missingVar' } } })
      await spec
      expect(errors).toHaveLength(1)
      expect(errors[0].args[0].stack).toBe('ReferenceError: missingVar is not defined\n    at config.port\n    at parent')
    })

    it.each([true, false])('keeps module hints after a missing target (name location: %s)', async located => {
      setImporter(async (_name, parent) => {
        throw Object.assign(new Error(`Cannot find module 'missing' imported from ${parent}\nDid you mean "missing.js"?`), { code: 'ERR_MODULE_NOT_FOUND' })
      })
      const { spec } = await mount(withHost(root, {
        locate(_spec, path) {
          if (located && path[0] === 'name') return { filename: 'app.yml', line: 2, column: 9 }
        },
      }), { name: 'missing' }, { getStack: () => ['    at parent'] })
      await expect(spec).rejects.toMatchObject({ specifier: 'missing' })
      expect(errors[0].args[0].stack).toBe([
        `ModuleNotFoundError: Cannot find module 'missing'${located ? ' (at name, app.yml:2:9)' : ''}`,
        'Did you mean "missing.js"?',
        '    at parent',
      ].join('\n'))
    })

    it.each([undefined, 'first\nsecond', Object.create(null)])('reports the original stackless import failure: %s', async reason => {
      setImporter(async () => { throw reason })
      const { spec } = await mount(root, { name: 'worker' })
      await expect(spec).rejects.toBe(reason)
      expect(errors).toHaveLength(1)
      expect(errors[0].args[0]).toBe(reason)
    })

    it('reports a stackless update rejection without replacing it', async () => {
      const reason = { code: 'invalid' }
      modules.worker = { apply() {}, Config: { '~standard': {
        validate(value: unknown) {
          if (value) throw reason
          return { value }
        },
      } } }
      const { spec } = await mount(root, { name: 'worker' })
      await spec
      await spec.update({ name: 'worker', config: { bad: true } })
      await spec
      expect(errors).toHaveLength(1)
      expect(errors[0].args[0]).toBe(reason)
    })

    it('retains module syntax diagnostics and appends the declaration even without a logger or name location', async () => {
      const error = new SyntaxError('invalid syntax')
      const original = error.stack = 'module.js:1\nconst = 1\n      ^\nSyntaxError: invalid syntax\n    at parser (parser.js:2:3)'
      setImporter(async () => { throw error })
      const { spec } = await mount(root.isolate('std:logger'), { name: 'worker' }, { getStack: () => ['    at parent'] })
      await expect(spec).rejects.toBe(error)
      expect(error.stack).toBe(`${original}\n    at parent`)
      expect(errors).toHaveLength(0)
    })

    it('keeps the original error stack when registering a module export fails', async () => {
      const reason = new TypeError('invalid injection')
      const original = reason.stack
      modules.worker = { apply() {}, get inject() { throw reason } }
      const { spec } = await mount(withHost(root, {
        locate(_spec, path) {
          if (path[0] === 'name') return { filename: 'app.yml', line: 2, column: 9 }
        },
      }), { name: 'worker' }, { getStack: () => ['    at parent'] })
      await expect(spec).rejects.toBe(reason)
      expect(reason.stack).toBe(`${original}\n    at name (app.yml:2:9)\n    at parent`)
    })

    it.each(['inject', 'intercept'] as const)('points the declaration check at %s', async field => {
      const config: SpecConfig = { name: 'worker' }
      config[field] = { __jsExpr: 'false' }
      const { spec } = await mount(withHost(root, {
        locate(_spec, path) {
          if (path[0] === field) return { filename: 'app.yml', line: 2, column: 9 }
        },
      }), config, { getStack: () => ['    at parent'] })
      await expect(spec).rejects.toThrow(`(at ${field}, app.yml:2:9)`)
      const error = errors[0].args[0]
      expect(error.stack).toBe(`${error}\n    at parent`)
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
      await expect(spec).rejects.toThrow(/Cannot find module/)
      expect(errors).toHaveLength(1)
      expect(errors[0].args[0].message).toContain('(at name, /app/cordis.yml:2:9)')
      expect(errors[0].args[0].stack).toContain('    at ./missing (/app/cordis.yml:1:3)\n    at parent (/app/main.yml:1:3)')

      // expression error with locate relocates using path + offset
      errors.length = 0
      const exprOffsets: [readonly PropertyKey[], number | undefined][] = []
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
      await expect(exprSpec).rejects.toThrow(/missingVar/)
      expect(exprOffsets.some(([path, offset]) => path[0] === 'disabled' && typeof offset === 'number')).toBe(true)
      expect(errors).toHaveLength(1)
      expect(errors[0].args[0].stack).toContain('    at disabled (/app/cordis.yml:3:')
      expect(errors[0].args[0].stack).toContain('    at a (/app/cordis.yml:1:3)')

      // Without a location, the expression entry still identifies its field.
      errors.length = 0
      const { spec: directSpec } = await mount(root, {
        name: './missing',
        disabled: { __jsExpr: 'missingVar' },
      }, {
        getStack: () => ['    at callSite (/app/main.ts:10:5)'],
      })
      await expect(directSpec).rejects.toThrow(/missingVar/)
      expect(errors).toHaveLength(1)
      expect(errors[0].args[0].stack).toContain('    at disabled\n    at callSite (/app/main.ts:10:5)')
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
      await spec
      const inner = innerOf(spec)!
      await inner.dispose()

      expect(inner.state).toBe(FiberState.DISPOSED)
      expect(root[Context.components].get(modules.worker)).toBeUndefined()
      expect(errors.map(m => m.args[0]?.message)).toEqual(['report boom', 'commit boom'])
    })

    it('isolates errors thrown or rejected by attach and detach', async () => {
      modules.worker = () => {}
      for (const fail of [(message: string) => { throw new Error(message) }, async (message: string) => { throw new Error(message) }]) {
        errors.length = 0
        const { fiber, spec } = await mount(withHost(root, {
          attach: () => fail('attach boom'),
          detach: () => fail('detach boom'),
        }), { name: 'worker' })
        await spec
        expect(innerOf(spec)).toBeTruthy()
        await fiber.dispose()
        await new Promise(resolve => setTimeout(resolve, 0))
        expect(errors.map(m => m.args[0]?.message)).toEqual(['attach boom', 'detach boom'])
      }
    })

    it('does not commit child self-update or self-disposal after outer dispose starts while UPDATING', async () => {
      const committed: SpecConfig[] = []
      modules.a = () => {}
      await root.provide(['dep'], (ctx) => { ctx.dep = {} })

      for (const [action, inject] of [['update', []], ['dispose', []], ['update', ['dep']], ['dispose', ['dep']]] as const) {
        committed.length = 0
        const next = { name: 'a', config: 0, inject: [...inject] }
        const { fiber, spec } = await mount(root, { name: 'a', config: 0, inject: [...inject] }, {
          commit(config) {
            // the update below is made by this test, as the owner of the spec fiber
            if (config !== next) committed.push(config)
          },
        })
        await spec
        const inner = innerOf(spec)!

        // start disposal while the outer fiber is still UPDATING
        const gate = Promise.withResolvers<void>()
        fiber.on('update', () => gate.promise, { prepend: true })
        await spec.update(next)
        const disposing = fiber.dispose()
        expect(fiber.isDisposed).toBe(true)
        expect(fiber.state).toBe(FiberState.UPDATING)

        if (action === 'update') {
          await inner.update(12)
        } else {
          await inner.dispose()
        }
        gate.resolve()
        await disposing
        expect(committed).toEqual([])
      }
    })

    it('does not commit child self-update or self-disposal while the outer fiber unloads on a dependency loss', async () => {
      const committed: SpecConfig[] = []
      modules.a = () => {}

      for (const action of ['update', 'dispose'] as const) {
        committed.length = 0
        const depProvider = root.provide(['dep'], (ctx) => { ctx.dep = {} })
        await depProvider
        const { fiber, spec } = await mount(root, { name: 'a', config: 0, inject: ['dep'] }, {
          commit(config) {
            committed.push(config)
          },
        })
        await spec
        const inner = innerOf(spec)!

        // Hold the outer teardown until the child has had a chance to commit.
        const gate = Promise.withResolvers<void>()
        const task = inner.parent.fiber.task(() => gate.promise)
        const loss = depProvider.dispose()
        expect(fiber.state).toBe(FiberState.ACTIVE)
        if (action === 'update') {
          await inner.update(12)
        } else {
          await inner.dispose()
        }
        gate.resolve()
        await task
        await loss
        await spec
        expect(committed).toEqual([])
        expect(spec.config).toEqual({ name: 'a', config: 0, inject: ['dep'] })
        await fiber.dispose()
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
      await spec
      const inner = innerOf(spec)!

      // A sibling dependent keeps the spec fiber unloading until depRelease.
      await root.isolate('spec', spec.ctx[Context.isolate].spec).inject(['spec'], () => () => {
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

    it('retains child write-backs across spec restarts without modifying the original declaration', async () => {
      modules.leaf = () => {}
      const declaration = { name: 'leaf', config: 1 }
      const { fiber, spec } = await mount(root, declaration)
      await spec
      await innerOf(spec)!.update(2)
      fiber.restart()
      await fiber
      const restarted = fiber.ctx[Spec.key]!
      expect(innerOf(restarted)!.config).toBe(2)

      await innerOf(restarted)!.dispose()
      fiber.restart()
      await fiber
      expect(fiber.ctx[Spec.key]!.config.disabled).toBe(true)
      expect(declaration).toEqual({ name: 'leaf', config: 1 })
    })

    it('does not add per-Spec global listeners that break unrelated components at scale', async () => {
      const hosted = withHost(root, {})
      const fibers: Fiber[] = []
      for (let i = 0; i < 2500; i++) {
        fibers.push(hosted.isolate('spec').use(Spec, { name: 'unused', disabled: true }))
      }
      await Promise.all(fibers)

      const applied = mock.fn()
      const other = root.use(applied)
      await other
      expect(other.state).toBe(FiberState.ACTIVE)
      expect(applied.mock.calls).toHaveLength(1)
    })
  })

  describe('inject', () => {
    class Settings extends Service {
      constructor(ctx: Context, public data: any) {
        super(ctx, 'settings')
      }

      /** The configuration that the dependent of the caller declares for this service. */
      read() {
        return this[Service.resolveIntercept]()
      }
    }

    function sleep() {
      return new Promise(resolve => setTimeout(resolve, 0))
    }

    it('validates id, inject and isolate', () => {
      const paths = (value: any) => validateSpecConfig(value).map(issue => issue.path)
      expect(paths({ name: 'a', id: '' })).toEqual([['id']])
      expect(paths({ name: 'a', inject: 'x' })).toEqual([['inject']])
      expect(paths({ name: 'a', inject: ['x', 1] })).toEqual([['inject', 1]])
      expect(paths({ name: 'a', inject: Array(1) })).toEqual([['inject', 0]])
      expect(paths({ name: 'a', isolate: { __jsExpr: 'x' } })).toEqual([['isolate']])
      expect(paths({ name: 'a', isolate: { x: 1 } })).toEqual([['isolate', 'x']])
      expect(paths({ name: 'a', id: 'a', inject: { x: { __jsExpr: 'y' } }, isolate: { x: true, y: 'z' } })).toEqual([])
      expect(paths({ name: 'a', inject: { __jsExpr: 'x' } })).toEqual([])
      expect(paths({ name: 'a', inject: { __rawValue: ['x'] } })).toEqual([])
    })

    it('evaluates expressions with the declared services and configures them with inject values', async () => {
      let seen: any
      modules.worker = (ctx: Context) => {
        seen = (ctx as any).settings.read()
      }
      await root.use(Settings, { flag: false })

      const { spec } = await mount(root, {
        name: 'worker',
        disabled: { __jsExpr: 'settings.data.flag' },
        inject: { settings: { ns: { __jsExpr: '"n" + 1' } } },
      })
      await spec
      expect(innerOf(spec)?.state).toBe(FiberState.ACTIVE)
      expect(seen).toEqual({ ns: 'n1' })
    })

    it('waits for missing dependencies without failing', async () => {
      const apply = mock.fn()
      modules.worker = apply
      const { spec } = await mount(root, { name: 'worker', inject: ['dep'] })
      await spec
      expect(innerOf(spec)).toBeUndefined()
      expect(imported).toHaveLength(0)

      await root.provide(['dep'], (ctx) => { ctx.dep = {} })
      await spec
      expect(innerOf(spec)?.state).toBe(FiberState.ACTIVE)
      expect(apply.mock.calls).toHaveLength(1)
    })

    it('evaluates the latest declaration after inject changes during the outer load', async () => {
      const apply = mock.fn()
      modules.worker = apply
      const { spec } = await mount(root, { name: 'worker', inject: ['dep'] })
      await spec
      await root.provide(['settings'], (ctx) => { ctx.settings = { value: 42 } })
      const importer = getImporter()
      setImporter(async () => {
        setImporter(importer)
        await spec.update({
          name: 'worker',
          inject: ['settings'],
          disabled: { __jsExpr: '!settings.value' },
          config: { value: { __jsExpr: 'settings.value' } },
        })
        return { default: apply }
      })
      await root.provide(['dep'], (ctx) => { ctx.dep = {} })
      await spec
      expect(errors).toHaveLength(0)
      expect(apply.mock.calls).toHaveLength(1)
      expect(apply.mock.calls[0].arguments[1]).toEqual({ value: 42 })
    })

    it('waits for an added dependency without failing', async () => {
      const apply = mock.fn()
      modules.worker = apply
      await root.provide(['settings'], (ctx) => { ctx.settings = {} })
      const { spec } = await mount(root, { name: 'worker', inject: ['settings'] })
      await spec
      expect(apply.mock.calls).toHaveLength(1)

      await spec.update({ name: 'worker', inject: ['settings', 'dep'] })
      await spec
      expect(innerOf(spec)).toBeUndefined()

      await root.provide(['dep'], (ctx) => { ctx.dep = {} })
      await spec
      expect(innerOf(spec)?.state).toBe(FiberState.ACTIVE)
      expect(apply.mock.calls).toHaveLength(2)
    })

    it('waits again on a dependency loss without disabling the declaration', async () => {
      const committed: SpecConfig[] = []
      let reads = 0
      modules.worker = mock.fn()
      const dep = { get off() { reads++; return false } }
      let depProvider = root.provide(['dep'], (ctx) => { ctx.dep = dep })
      await depProvider

      const { spec } = await mount(root, {
        name: 'missing',
        disabled: { __jsExpr: 'dep.off' },
        inject: ['dep'],
      }, {
        commit(config) {
          committed.push(config)
        },
      })
      await expect(spec).rejects.toThrow(/Cannot find module/)

      // the failure belongs to the dependencies that were lost
      await depProvider.dispose()
      await spec

      depProvider = root.provide(['dep'], (ctx) => { ctx.dep = dep })
      await depProvider
      await expect(spec).rejects.toThrow(/Cannot find module/)
      expect(reads).toBe(2)

      await spec.update({ name: 'worker', disabled: { __jsExpr: 'dep.off' }, inject: ['dep'] })
      await spec
      const inner = innerOf(spec)!
      expect(inner.state).toBe(FiberState.ACTIVE)
      committed.length = 0

      await depProvider.dispose()
      expect(innerOf(spec)).toBeUndefined()
      expect(spec.config.disabled).toEqual({ __jsExpr: 'dep.off' })
      expect(committed).toEqual([])
    })

    it('starts with the config written back by the component after a dependency loss', async () => {
      const seen: any[] = []
      modules.worker = (_ctx: Context, config: any) => {
        seen.push(config)
      }
      let depProvider = root.provide(['dep'], (ctx) => { ctx.dep = {} })
      await depProvider
      const { spec } = await mount(root, { name: 'worker', config: 1, inject: ['dep'] })
      await spec

      await innerOf(spec)!.update(2)
      expect(spec.config.config).toBe(2)

      await depProvider.dispose()
      expect(innerOf(spec)).toBeUndefined()
      seen.length = 0
      depProvider = root.provide(['dep'], (ctx) => { ctx.dep = {} })
      await depProvider
      await spec
      expect(seen).toEqual([2])
    })

    it('switches components while the initial import is pending', async () => {
      const a = mock.fn()
      const b = mock.fn()
      modules.a = a
      modules.b = b
      const entered = Promise.withResolvers<void>()
      const gate = Promise.withResolvers<void>()
      setImporter(async (specifier) => {
        if (specifier === 'a') {
          entered.resolve()
          await gate.promise
        }
        return { default: modules[specifier] }
      })
      const { spec } = await mount(root, { name: 'a', inject: ['dep'] })
      await spec

      // The outer fiber has started importing `a`, but the import is still blocked.
      await root.provide(['dep'], (ctx) => { ctx.dep = {} })
      await entered.promise
      void spec.update({ name: 'b', inject: ['dep'] })
      gate.resolve()
      await sleep()
      await spec
      expect(b.mock.calls).toHaveLength(1)
      expect(a.mock.calls).toHaveLength(0)
      expect(innerOf(spec)?.state).toBe(FiberState.ACTIVE)
    })

    it('keeps the services of a detached inner fiber until its teardown finishes', async () => {
      for (const action of ['loss', 'rebuild'] as const) {
        const gate = Promise.withResolvers<void>()
        const entered = Promise.withResolvers<void>()
        let read: unknown
        modules.worker = (ctx: Context) => async () => {
          entered.resolve()
          await gate.promise
          try {
            read = (ctx as any).dep
          } catch (error) {
            read = error
          }
        }
        const dep = { value: 1 }
        const depProvider = root.provide(['dep'], (ctx) => { ctx.dep = dep })
        await depProvider
        const otherProvider = root.provide(['other'], (ctx) => { ctx.other = {} })
        await otherProvider

        const { fiber, spec } = await mount(root, { name: 'worker', inject: ['dep'] })
        await spec

        // a disabled expression detaches the inner fiber and keeps the outer fiber
        await spec.update({ name: 'worker', disabled: { __jsExpr: 'true' }, inject: ['dep'] })
        await entered.promise

        let released = false
        if (action === 'loss') {
          void Promise.resolve(depProvider.dispose()).then(() => { released = true })
        } else {
          await spec.update({ name: 'worker', disabled: { __jsExpr: 'true' }, inject: ['dep', 'other'] })
        }
        await sleep()
        expect(released).toBe(false)

        gate.resolve()
        await sleep()
        await spec
        expect(read).toBe(dep)
        await fiber.dispose()
        await depProvider.dispose()
        await otherProvider.dispose()
      }
    })

    it('waits for the previous inner fiber when the key set of inject changes', async () => {
      await root.provide(['dep'], (ctx) => { ctx.dep = {} })
      for (const via of ['inject', 'disabled'] as const) {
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

        const { fiber, spec } = await mount(root, { name: 'a', inject: ['dep'] })
        await spec
        if (via === 'disabled') {
          await spec.update({ name: 'a', disabled: { __jsExpr: 'true' }, inject: ['dep'] })
          await disposing.promise
        }
        await spec.update({ name: 'b' })
        await disposing.promise
        await sleep()
        expect(events).toEqual(['start:a', 'dispose-begin:a'])

        release.resolve()
        await spec
        expect(events).toEqual(['start:a', 'dispose-begin:a', 'dispose-end:a', 'start:b'])
        await fiber.dispose()
      }
    })

    it('passes new injection metadata to services and preserves the inner fiber on removal', async () => {
      const apply = mock.fn()
      modules.worker = apply
      await root.use(Settings, {})
      const { spec } = await mount(root, { name: 'worker' })
      await spec
      expect(apply.mock.calls).toHaveLength(1)

      await spec.update({ name: 'worker', inject: [] })
      await spec
      expect(apply.mock.calls).toHaveLength(1)

      await spec.update({ name: 'worker', inject: ['settings'] })
      await spec
      expect(apply.mock.calls).toHaveLength(2)

      const fiber = innerOf(spec)!
      await spec.update({ name: 'worker', inject: { settings: { value: 1 } } })
      await spec
      expect(innerOf(spec)).toBe(fiber)
      expect((fiber.ctx as any).settings.read()).toEqual({ value: 1 })

      await spec.update({ name: 'worker', inject: { __jsExpr: '({ settings: { value: 2 } })' } })
      await spec
      expect(innerOf(spec)).toBe(fiber)
      expect((fiber.ctx as any).settings.read()).toEqual({ value: 2 })

      await root.provide(['dep'], (ctx) => { ctx.dep = {} })
      await spec.update({ name: 'worker', inject: ['settings', 'dep'] })
      await spec
      const expanded = innerOf(spec)!
      expect(expanded.state).toBe(FiberState.ACTIVE)
      const loads = apply.mock.calls.length
      await spec.update({ name: 'worker', inject: ['dep'] })
      await spec
      expect(innerOf(spec)).toBe(expanded)
      expect(apply.mock.calls).toHaveLength(loads)

      await spec.update({ name: 'worker', inject: { __jsExpr: '[]' } })
      await spec
      expect(apply.mock.calls).toHaveLength(loads + 1)
    })

    it('rejects when inject or intercept evaluates to a value of another type', async () => {
      modules.worker = () => {}
      const { spec } = await mount(root, { name: 'worker', inject: { __jsExpr: '"dep"' } })
      await expect(spec).rejects.toThrow('inject must evaluate to an array or an object')
      expect(innerOf(spec)).toBeUndefined()

      await spec.update({ name: 'worker', intercept: { __jsExpr: '"foo"' } })
      await expect(spec).rejects.toThrow('intercept must evaluate to an object')
      expect(innerOf(spec)).toBeUndefined()

      await spec.update({ name: 'worker', intercept: { __jsExpr: '({})' } })
      await spec
      expect(innerOf(spec)?.state).toBe(FiberState.ACTIVE)
    })

    it('rejects on a failed inject value, except for a literally disabled declaration', async () => {
      modules.worker = () => {}
      await root.provide(['dep'], (ctx) => { ctx.dep = {} })
      const { spec } = await mount(root, { name: 'worker', inject: { dep: { __jsExpr: 'missingVar' } } })
      await expect(spec).rejects.toThrow(/missingVar/)
      expect(innerOf(spec)).toBeUndefined()

      await spec.update({ name: 'worker', inject: { dep: { __jsExpr: '1' } } })
      await spec
      expect(innerOf(spec)?.state).toBe(FiberState.ACTIVE)

      errors.length = 0
      const { spec: disabled } = await mount(root, {
        name: 'worker',
        disabled: true,
        inject: { dep: { __jsExpr: 'missingVar' } },
      })
      await disabled
      expect(errors).toHaveLength(0)
    })

    it('exposes the Spec of the declaration to the component', async () => {
      let seen: Spec | undefined
      modules.worker = (ctx: Context) => {
        seen = ctx[Spec.key]
      }
      await root.provide(['dep'], (ctx) => { ctx.dep = {} })
      const { spec } = await mount(root, { name: 'worker', inject: ['dep'] })
      await spec
      expect(seen).toBe(spec)
    })

    it('does not start or fail an imported component while the spec fiber is being disposed', async () => {
      for (const outcome of ['resolve', 'reject'] as const) {
        const gate = Promise.withResolvers<void>()
        const imported = Promise.withResolvers<void>()
        const depEntered = Promise.withResolvers<void>()
        const depRelease = Promise.withResolvers<void>()
        const apply = mock.fn()
        modules.worker = apply
        setImporter(async (specifier) => {
          imported.resolve()
          await gate.promise
          if (outcome === 'reject') throw new Error('late failure')
          return { default: modules[specifier] }
        })
        const depProvider = root.provide(['dep'], (ctx) => { ctx.dep = {} })
        await depProvider

        const { fiber, spec } = await mount(root, { name: 'worker', inject: ['dep'] })
        await imported.promise
        const dependent = root.isolate('spec', spec.ctx[Context.isolate].spec).inject(['spec'], () => () => {
          depEntered.resolve()
          return depRelease.promise
        })
        await dependent

        // The spec fiber waits for the dependent before it disposes the outer fiber.
        const disposing = fiber.dispose()
        await depEntered.promise
        gate.resolve()
        await sleep()
        expect(apply.mock.calls).toHaveLength(0)
        expect(errors).toHaveLength(0)

        depRelease.resolve()
        await disposing
        expect(apply.mock.calls).toHaveLength(0)
        await dependent.dispose()
        await depProvider.dispose()
      }
    })

    it('does not deadlock when the declaration injects a service of its own component', async () => {
      const gate = Promise.withResolvers<void>()
      let closed = false
      modules.provider = {
        provide: ['p'],
        apply(ctx: Context.Inject<never, 'p'>) {
          ctx.p = {}
          ctx.fiber.on('update', () => gate.promise)
          return () => { closed = true }
        },
      }
      const { fiber, spec } = await mount(root, { name: 'provider', config: 1 })
      await spec

      // the component is UPDATING, and still provides p after it is disposed
      await spec.update({ name: 'provider', config: 2 })
      await spec.update({ name: 'provider', config: 2, inject: ['p'] })
      await sleep()

      gate.resolve()
      await spec
      // the component is released, and the declaration waits for its own service
      expect(closed).toBe(true)
      expect(innerOf(spec)).toBeUndefined()
      await fiber.dispose()
    })
  })

  describe('spec service', () => {
    it('provides the nearest spec to its component and descendants', async () => {
      const seen: [string, Spec | undefined][] = []
      let nested!: Fiber
      modules.inner = (ctx: Context) => {
        seen.push(['inner', ctx.get('spec')])
      }
      modules.outer = (ctx: Context) => {
        seen.push(['outer', ctx.get('spec')])
        ctx.use((ctx: Context) => {
          seen.push(['child', ctx.get('spec')])
        })
        nested = create(ctx, { id: 'b', name: 'inner' })
      }
      const { spec } = await mount(root, { id: 'a', name: 'outer' })
      await spec
      await nested
      const inner = nested.ctx[Spec.key]!
      await inner

      expect(spec.id).toBe('a')
      expect(inner.id).toBe('b')
      expect(seen).toEqual([['outer', spec], ['child', spec], ['inner', inner]])
      expect(root.get('spec')).toBeUndefined()
    })

    it('satisfies inject of the component', async () => {
      let seen: Spec | undefined
      modules.worker = Object.assign((ctx: Context.Inject<'spec'>) => {
        seen = ctx.spec
      }, { inject: ['spec'] })
      const { spec } = await mount(root, { id: 'a', name: 'worker' })
      await spec
      expect(innerOf(spec)?.state).toBe(FiberState.ACTIVE)
      expect(seen).toBe(spec)
    })

    it('keeps the service through a change of isolate', async () => {
      const apply = mock.fn()
      const seen: unknown[] = []
      modules.worker = (ctx: Context) => {
        apply()
        return () => seen.push(ctx.get('spec'))
      }
      const { spec } = await mount(root, { id: 'a', name: 'worker' })
      await spec
      await spec.update({ id: 'a', name: 'worker', isolate: { foo: true } })
      await spec
      expect(apply.mock.calls).toHaveLength(1)
      expect(seen).toEqual([])
      expect(innerOf(spec)!.ctx.get('spec')).toBe(spec)
    })

    it('withdraws the service after the component has unloaded', async () => {
      const release = Promise.withResolvers<void>()
      const seen: unknown[] = []
      modules.worker = (ctx: Context) => async () => {
        seen.push(ctx.get('spec'))
        await release.promise
        seen.push(ctx.get('spec'))
      }
      const { fiber, spec } = await mount(root, { id: 'a', name: 'worker' })
      await spec
      const disposing = fiber.dispose()
      await new Promise(resolve => setTimeout(resolve, 0))
      release.resolve()
      await disposing
      expect(seen).toEqual([spec, spec])
    })

    describe('path()', () => {
      const fibers: Fiber[] = []
      // read once the fibers have loaded, since a spec binds itself on construction
      const nested = () => fibers.map(fiber => fiber.ctx[Spec.key]!)

      beforeEach(() => {
        fibers.length = 0
        modules.leaf = () => {}
        // hosts the specs of its config, as an include does
        modules.host = Object.assign((ctx: Context, config: SpecConfig[]) => {
          for (const decl of config) fibers.push(create(withHost(ctx, {}), decl))
        }, { inject: ['std:fs'] })
        // creates the specs of its config under the inherited host, as a group does
        modules.group = (ctx: Context, config: SpecConfig[]) => {
          for (const decl of config) fibers.push(create(ctx, decl))
        }
      })

      const ids = (spec: Spec) => spec.path()?.map(spec => spec.id)

      async function settleAll(spec: Spec) {
        await spec
        for (const fiber of fibers) await fiber
        for (const inner of nested()) await inner
      }

      it('passes through the specs that contain the hosts, but not through groups', async () => {
        const { spec } = await mount(root, {
          id: 'a',
          name: 'host',
          config: [{ id: 'g', name: 'group', config: [{ id: 'b', name: 'leaf' }] }],
        })
        await settleAll(spec)
        const [group, leaf] = nested()
        expect(ids(spec)).toEqual(['a'])
        expect(ids(group)).toEqual(['a', 'g'])
        expect(ids(leaf)).toEqual(['a', 'b'])
        expect(leaf.path()![0]).toBe(spec)
      })

      it('stops before a spec without an id', async () => {
        const { spec } = await mount(root, { name: 'host', config: [{ id: 'b', name: 'leaf' }] })
        await settleAll(spec)
        expect(spec.path()).toBeUndefined()
        expect(ids(nested()[0])).toEqual(['b'])
      })

      it('tells apart equal ids under different hosts through the host of the first spec', async () => {
        const config = [{ id: 'b', name: 'leaf' }]
        const { spec: first } = await mount(root, { name: 'host', config })
        const { spec: second } = await mount(root, { name: 'host', config })
        await settleAll(first)
        await settleAll(second)
        const [path1, path2] = nested().map(spec => spec.path()!)
        expect(path1.map(spec => spec.id)).toEqual(path2.map(spec => spec.id))
        expect(path1[0].host).not.toBe(path2[0].host)
      })

      it('is available while the component unloads', async () => {
        const seen: (string | undefined)[][] = []
        modules.leaf = (ctx: Context) => () => {
          seen.push(ctx.get('spec')!.path()!.map(spec => spec.id))
        }
        const { fiber, spec } = await mount(root, { id: 'a', name: 'host', config: [{ id: 'b', name: 'leaf' }] })
        await settleAll(spec)
        await fiber.dispose()
        expect(seen).toEqual([['a', 'b']])
      })
    })
  })

  describe('state', () => {
    it('reports PENDING while the services of inject or of the component are unavailable', async () => {
      modules.worker = () => {}
      modules.consumer = Object.assign(() => {}, { inject: ['service'] })
      const { spec: outer } = await mount(root, { name: 'worker', inject: ['dep'] })
      const { spec: inner } = await mount(root, { name: 'consumer' })
      await outer
      await inner
      expect(outer.state).toBe(FiberState.PENDING)
      expect(inner.state).toBe(FiberState.PENDING)

      await root.provide(['dep'], (ctx) => { ctx.dep = {} })
      await root.provide(['service'], (ctx) => { ctx.service = {} })
      await outer
      await inner
      expect(outer.state).toBe(FiberState.ACTIVE)
      expect(inner.state).toBe(FiberState.ACTIVE)
    })

    it('reports LOADING while the component is imported', async () => {
      const gate = Promise.withResolvers<void>()
      const entered = Promise.withResolvers<void>()
      setImporter(async () => {
        entered.resolve()
        await gate.promise
        return { default: () => {} }
      })
      const { spec } = await mount(root, { name: 'worker' })
      await entered.promise
      expect(spec.state).toBe(FiberState.LOADING)

      gate.resolve()
      await spec
      expect(spec.state).toBe(FiberState.ACTIVE)
    })

    it('reports FAILED when a value cannot be evaluated or the component cannot be imported', async () => {
      modules.worker = () => {}
      await root.provide(['dep'], (ctx) => { ctx.dep = {} })
      const { spec } = await mount(root, { name: 'missing' })
      await expect(spec).rejects.toThrow(/Cannot find module/)
      expect(spec.state).toBe(FiberState.FAILED)

      await spec.update({ name: 'worker', inject: { dep: { __jsExpr: 'missingVar' } } })
      await expect(spec).rejects.toThrow(/missingVar/)
      expect(spec.state).toBe(FiberState.FAILED)

      await spec.update({ name: 'worker', disabled: { __jsExpr: 'missingVar' }, inject: ['dep'] })
      await expect(spec).rejects.toThrow(/missingVar/)
      expect(spec.state).toBe(FiberState.FAILED)

      await spec.update({ name: 'worker', inject: ['dep'] })
      await spec
      expect(spec.state).toBe(FiberState.ACTIVE)
    })

    it('reports undefined when the component is disabled', async () => {
      let component!: Context
      modules.worker = (ctx: Context) => {
        component = ctx
      }
      await root.provide(['dep'], (ctx) => { ctx.dep = {} })
      const { spec } = await mount(root, { name: 'worker', disabled: true })
      await spec
      expect(spec.state).toBeUndefined()

      await spec.update({ name: 'worker', disabled: { __jsExpr: '!!dep' }, inject: ['dep'] })
      await spec
      expect(spec.state).toBeUndefined()

      await spec.update({ name: 'worker' })
      await spec
      expect(spec.state).toBe(FiberState.ACTIVE)

      // a component that disposes itself disables the declaration
      await component.fiber.dispose()
      await spec
      expect(spec.state).toBeUndefined()
    })

    // A settled state implies that no work of the spec is in flight.
    function expectTransition(spec: Spec) {
      expect([FiberState.VALIDATING, FiberState.LOADING, FiberState.UPDATING, FiberState.UNLOADING]).toContain(spec.state)
    }

    it('reports a transition while the fiber that declares the services of inject loads', async () => {
      const { spec } = await mount(root, { name: 'worker', inject: ['dep'] })
      await spec
      expect(spec.state).toBe(FiberState.PENDING)

      setImporter(async () => {
        expectTransition(spec)
        return { default: () => {} }
      })
      await root.provide(['dep'], (ctx) => { ctx.dep = {} })
      await spec
      expect(spec.state).toBe(FiberState.ACTIVE)
    })

    it('reports a transition while the spec fiber updates', async () => {
      modules.worker = () => {}
      const { spec } = await mount(root, { name: 'worker' })
      await spec
      // the inner fiber stays active
      const gate = Promise.withResolvers<void>()
      spec.ctx.fiber.on('update', () => gate.promise, { prepend: true })
      await spec.update({ name: 'worker', disabled: false })
      expectTransition(spec)
      gate.resolve()
      await spec
      expect(spec.state).toBe(FiberState.ACTIVE)
    })

    it('reports a transition until the previous component unloads', async () => {
      const release = Promise.withResolvers<void>()
      modules.worker = () => () => release.promise
      const { spec } = await mount(root, { name: 'worker' })
      await spec
      await spec.update({ name: 'worker', disabled: { __jsExpr: 'missingVar' } })
      expectTransition(spec)

      release.resolve()
      await expect(spec).rejects.toThrow(/missingVar/)
      expect(spec.state).toBe(FiberState.FAILED)
    })

    it('reports a transition while the fiber that declares the services of inject unloads', async () => {
      modules.worker = () => {}
      const depProvider = root.provide(['dep'], (ctx) => { ctx.dep = {} })
      await depProvider
      const { spec } = await mount(root, { name: 'worker', inject: ['dep'], disabled: { __jsExpr: 'missingVar' } })
      await expect(spec).rejects.toThrow(/missingVar/)

      depProvider.dispose()
      expectTransition(spec)
      await spec
      expect(spec.state).toBe(FiberState.PENDING)
    })
  })

  describe('snapshot', () => {
    it('reports the instance of the component', async () => {
      class Worker {}
      modules.worker = Worker
      const { spec } = await mount(root, { name: 'worker' })
      await spec
      const instance = await spec.fiber!.then(value => ({ value }))
      const snapshot = spec.snapshot
      expect(snapshot).toEqual({ state: FiberState.ACTIVE, value: expect.any(Worker) })
      expect(snapshot?.state === FiberState.ACTIVE && snapshot.value).toBe(instance.value)
    })

    it('reports the unavailable services of inject or of the component', async () => {
      modules.worker = () => {}
      modules.consumer = Object.assign(() => {}, { inject: ['service'] })
      const { spec: outer } = await mount(root, { name: 'worker', inject: ['dep'] })
      const { spec: inner } = await mount(root, { name: 'consumer' })
      await outer
      await inner
      expect(outer.snapshot).toEqual({ state: FiberState.PENDING, inject: ['dep'], provide: [] })
      expect(inner.snapshot).toEqual({ state: FiberState.PENDING, inject: ['service'], provide: [] })
    })

    it('reports the failure of an evaluation or an import', async () => {
      modules.worker = () => {}
      await root.provide(['dep'], (ctx) => { ctx.dep = {} })
      const { spec } = await mount(root, { name: 'missing' })
      await expect(spec).rejects.toThrow(/Cannot find module/)
      expect(spec.snapshot).toMatchObject({ state: FiberState.FAILED, reason: { message: expect.stringMatching(/Cannot find module/) } })

      await spec.update({ name: 'worker', inject: { dep: { __jsExpr: 'missingVar' } } })
      await expect(spec).rejects.toThrow(/missingVar/)
      expect(spec.snapshot).toMatchObject({ state: FiberState.FAILED, reason: { message: expect.stringMatching(/missingVar/) } })
    })

    it('reports a disposed spec fiber', async () => {
      modules.worker = () => {}
      const { fiber, spec } = await mount(root, { name: 'worker' })
      await spec
      await fiber.dispose()
      expect(spec.snapshot).toEqual({ state: FiberState.DISPOSED })
    })
  })

  describe('evaluate()', () => {
    it('uses the declared dependencies as soon as the initial import starts', async () => {
      root.provide(['dep'], ctx => { ctx.dep = { value: 42 } })
      let attached!: Spec
      const hosted = withHost(root, { attach(spec) { attached = spec } })
      let value: unknown
      setImporter(async () => {
        value = attached.evaluate('dep.value')
        return { default: () => {} }
      })
      const { spec } = await mount(hosted, { name: 'worker', inject: ['dep'] })
      await spec
      expect(value).toBe(42)
    })

    it('evaluates in the context of the services of inject', async () => {
      modules.worker = () => {}
      const { spec } = await mount(root, { name: 'worker', inject: ['dep'] })
      await spec
      expect(() => spec.evaluate('dep.value')).to.throw(FiberError).with.property('code', 'NOT_LIVE')

      // provided by another component, which the spec fiber does not contain
      await root.provide(['dep'], (ctx) => { ctx.dep = { value: 1 } })
      await spec
      expect(spec.evaluate('dep.value + 1')).toBe(2)
    })

    it('throws the errors of the expression as is', async () => {
      modules.worker = () => {}
      const { spec } = await mount(root, { name: 'worker' })
      await spec
      expect(() => spec.evaluate('(')).toThrow(SyntaxError)
    })

    it('throws when the spec is disposed', async () => {
      modules.worker = () => {}
      const { fiber, spec } = await mount(root, { name: 'worker' })
      await spec
      await fiber.dispose()
      expect(() => spec.evaluate('1')).to.throw(FiberError).with.property('code', 'DISPOSED')
    })
  })

  describe('then()', () => {
    // a component whose instance is a thenable that rejects
    class Thenable {
      then(_: unknown, onRejected?: (reason: unknown) => unknown) {
        return Promise.reject(new Error('adopted')).then(undefined, onRejected)
      }
    }

    it('passes the instance of the component as is to onFulfilled', async () => {
      modules.worker = Thenable
      const { spec } = await mount(root, { name: 'worker' })
      const onRejected = vi.fn()
      const result = await spec.then(value => ({ value }), onRejected)
      const instance = await spec.fiber!.then(value => ({ value }))
      expect(result.value).toBeInstanceOf(Thenable)
      expect(result.value).toBe(instance.value)
      expect(onRejected).not.toHaveBeenCalled()
    })

    it('adopts the instance of the component where it resolves a promise', async () => {
      modules.worker = Thenable
      const { spec } = await mount(root, { name: 'worker' })
      await expect(spec).rejects.toThrow('adopted')
      expect(spec.state).toBe(FiberState.ACTIVE)
    })

    it('settles the spec fiber with the declaration', async () => {
      class Worker {}
      const gate = Promise.withResolvers<void>()
      setImporter(async () => {
        await gate.promise
        return { default: Worker }
      })
      let settled = false
      const waiting = (async () => {
        // awaiting the spec fiber unwraps the `Spec` and settles with its declaration
        const value = await create(root, { name: 'worker' })
        settled = true
        return value
      })()
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(settled).toBe(false)
      gate.resolve()
      expect(await waiting).toBeInstanceOf(Worker)
    })

    it('fulfills with undefined for a declaration without a running component', async () => {
      modules.worker = () => {}
      const { spec } = await mount(root, { name: 'worker', disabled: true })
      expect(await spec.then(value => ({ value }))).toEqual({ value: undefined })
    })
  })
})
