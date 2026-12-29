import { Component, Context, FiberError, FiberState, UpdateSupersededError, ValidationError } from '../src/index.ts'
import { describe, expect, it } from 'vitest'
import { mock } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { captureErrors, schema } from './utils.ts'

describe('Fiber: config validation', () => {
  const Config: any = {
    '~standard': {
      version: 1,
      vendor: 'test',
      validate: (value: any) => value?.ok
        ? { value: { ...value, validated: true } }
        : { issues: [{ message: 'not ok' }] },
    },
  }

  it.each([{}, { '~standard': {} }])('rejects an invalid component schema %j before apply', async (config) => {
    const root = new Context()
    const apply = mock.fn(() => {})
    const fiber = root.use({ apply, schema: config as any }, {})
    await expect(fiber).rejects.toBeInstanceOf(TypeError)
    await expect(fiber).rejects.toThrow('component schema must implement Standard Schema V1')
    expect(apply.mock.calls).toHaveLength(0)
  })

  it('validates configuration with both schema and deprecated Config', async () => {
    const root = new Context()
    const seen: any[] = []
    await root.use({ schema: Config, apply(_ctx, config) { seen.push(config) } }, { ok: true })
    await root.use({ Config, apply(_ctx, config) { seen.push(config) } }, { ok: true })
    expect(seen).to.deep.equal([
      { ok: true, validated: true },
      { ok: true, validated: true },
    ])
    await root.fiber.dispose()
  })

  it('fails on first load', async () => {
    const root = new Context()
    const apply = mock.fn(() => {})

    const fiber = root.use({ apply, Config }, { ok: false })
    expect(fiber.inertia).toBeUndefined()
    await expect(fiber).rejects.toBeInstanceOf(ValidationError)

    expect(apply.mock.calls).to.have.length(0)
    expect(fiber.state).to.equal(FiberState.FAILED)
  })

  it('awaits the custom validator and schema before executing a generator, retaining the raw input', async () => {
    const root = new Context()
    const events: number[] = []
    const fiber = root[Context.components].use({
      Config: schema(async value => ({ value: Number(value) * 2 })),
      async *apply(_ctx: Context, value: number) {
        events.push(value)
        yield () => { events.push(-value) }
      },
    }, 1, {
      async config(raw, validate) { return (await validate(raw + 1)) + 1 },
    })
    await fiber
    expect(fiber.config).toBe(1)
    await fiber.dispose()
    expect(events).toEqual([5, -5])
  })

  it('keeps a running component on update', async () => {
    const root = new Context()
    const apply = mock.fn(() => {})

    const fiber = root.use({ apply, Config }, { ok: true })
    expect(fiber.state).toBe(FiberState.LOADING)
    await fiber
    expect(apply.mock.calls).to.have.length(1)

    await expect(fiber.update({ ok: false })).rejects.toThrow('invalid config')
    await fiber

    expect(apply.mock.calls).to.have.length(1)
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    expect(fiber.config).to.deep.equal({ ok: true })
  })

  it('keeps the issues and their paths', () => {
    const issues = [
      { message: 'not a number', path: [{ key: 'items' }, 0] },
      { message: 'required', path: [] },
    ]
    const error = new ValidationError(issues)
    expect(error.issues).to.equal(issues)
    expect(ValidationError.is(error)).to.be.true
    expect(ValidationError.is(new TypeError())).to.be.false
    expect(error.message).to.equal('invalid config:\n  - not a number (at items.0)\n  - required')
  })

  // listeners see what the component would see, while the fiber keeps the source
  it('passes the validated config to listeners', async () => {
    const root = new Context()
    const received: any[] = []
    const applied: any[] = []
    const apply = mock.fn((ctx: Context, config: any) => {
      applied.push(config)
      ctx.fiber.on('update', (config, next) => {
        received.push(config)
        return next()
      })
    })

    const fiber = root.use({ apply, Config }, { ok: true })
    await fiber
    expect(applied).to.deep.equal([{ ok: true, validated: true }])

    await fiber.update({ ok: true, extra: 1 })

    expect(received).to.deep.equal([{ ok: true, extra: 1, validated: true }])
    expect(fiber.config).to.deep.equal({ ok: true, extra: 1 })
  })

  it('keeps the source config when a listener handles the update', async () => {
    const root = new Context()
    const received: any[] = []
    const applied: any[] = []
    const fiber = root.use({
      Config,
      apply(ctx: Context, config: any) {
        applied.push(config)
        ctx.fiber.on('update', (config) => {
          received.push(config)
        })
      },
    }, { ok: true })
    await fiber

    const source = { ok: true, extra: 1 }
    await fiber.update(source)
    expect(received).to.deep.equal([{ ok: true, extra: 1, validated: true }])
    expect(applied).to.have.length(1)
    expect(fiber.config).to.equal(source)

    fiber.restart()
    await fiber
    expect(applied).to.deep.equal([
      { ok: true, validated: true },
      { ok: true, extra: 1, validated: true },
    ])
  })
})

describe('fiber.update()', () => {
  it('reloads with each new configuration by default', async () => {
    const root = new Context()
    const applied: number[] = []
    const fiber = root.use((_ctx, config: { value: number }) => {
      applied.push(config.value)
    }, { value: 0 })
    await fiber
    for (const value of [1, 2]) {
      await fiber.update({ value })
      await fiber
    }
    expect(applied).to.deep.equal([0, 1, 2])
    await root.fiber.dispose()
  })

  it('removes update listeners when the execution unloads', async () => {
    const root = new Context()
    const calls: number[] = []
    const fiber = root.use((ctx: Context, _: { n: number }) => {
      ctx.fiber.on('update', (config, next) => {
        calls.push(config.n)
        return next()
      })
    }, { n: 0 })

    await fiber
    await fiber.update({ n: 1 })
    await fiber
    await fiber.update({ n: 2 })
    await fiber
    expect(calls).to.deep.equal([1, 2])
  })
})

describe('Fiber: validation and settlement', () => {
  it('starts loading before a same-turn update without a schema', async () => {
    const applied: number[] = []
    const fiber = new Context().use((_ctx, value: number) => { applied.push(value) }, 0)
    expect(fiber.state).toBe(FiberState.LOADING)
    const update = fiber.update(1)
    await fiber
    await update
    expect(applied).toEqual([0, 1])
  })

  it.each(['initial', 'update'])('preserves %s validation across dependency checks and rejected proposals', async (phase) => {
    const active = phase === 'update'
    const root = new Context()
    const gate = Promise.withResolvers<void>()
    const applied: number[] = []
    const fiber = root.use({
      Config: schema(async value => {
        if (value === 1) await gate.promise
        if (value === 2) throw new Error('invalid')
        return { value }
      }),
      apply(_ctx: Context, value: number) { applied.push(value) },
    }, active ? 0 : 1)
    if (active) await fiber
    const earlier = active ? fiber.update(1) : undefined
    const inertia = fiber.inertia
    const waiter = fiber.settle()
    fiber.setInject([])
    expect(fiber.inertia).toBe(inertia)
    const rejected = fiber.update(2)
    expect(fiber.inertia).toBe(inertia)
    await expect(rejected).rejects.toThrow('invalid')
    expect(fiber.inertia).toBe(inertia)
    gate.resolve()
    expect((await waiter).state).toBe(FiberState.ACTIVE)
    expect(applied).toEqual(active ? [0, 1] : [1])
    await earlier
  })

  it.each(['loading', 'updating', 'unloading'])('waits for validation after %s finishes', async (phase) => {
    const root = new Context()
    const work = Promise.withResolvers<void>()
    const validation = Promise.withResolvers<void>()
    const seen: number[] = []
    const fiber = root.use({
      Config: schema(async value => {
        if (value === 2) await validation.promise
        return { value }
      }),
      async apply(ctx: Context, value: number) {
        seen.push(value)
        ctx.fiber.on('update', async (next: number) => {
          if (next === 1) await work.promise
          seen.push(next)
        })
        if (phase === 'loading') await work.promise
        return () => work.promise
      },
    }, 0)
    if (phase === 'loading') {
      await fiber.inertia
    } else {
      await fiber
      if (phase === 'updating') await fiber.update(1)
      else fiber.restart()
    }
    const waiter = fiber.settle()
    const current = fiber.inertia
    const request = fiber.update(2)
    work.resolve()
    await current
    expect(fiber.inertia).toBeDefined()
    expect(fiber.inertia).not.toBe(current)
    expect(fiber.state).toBe(phase === 'unloading' ? FiberState.VALIDATING : FiberState.UPDATING)
    validation.resolve()
    expect((await waiter).state).toBe(FiberState.ACTIVE)
    expect(seen.at(-1)).toBe(2)
    await request
    await root.fiber.dispose()
  })

  it.each(['initial', 'update'])('releases dependencies without waiting for %s validation', async (phase) => {
    const active = phase === 'update'
    const root = new Context()
    const provider = root.provide(['dep'], (ctx) => { ctx.dep = {} })
    await provider
    const gate = Promise.withResolvers<void>()
    const calls: unknown[] = []
    const fiber = root.use({
      inject: ['dep'],
      Config: schema(async value => {
        calls.push(value)
        if (value === 1) await gate.promise
        return { value }
      }),
      apply(_ctx: Context, _value: number) {},
    }, active ? 0 : 1)
    if (active) await fiber
    const request = active ? fiber.update(1) : undefined
    expect(fiber.state).toBe(active ? FiberState.UPDATING : FiberState.VALIDATING)
    const waiter = fiber.settle()
    await provider.dispose()
    expect(await waiter).toEqual({ state: FiberState.PENDING, inject: ['dep'], provide: [] })
    expect(fiber.inertia).toBeUndefined()
    await expect(fiber).rejects.toMatchObject({ code: 'PENDING' })
    await root.provide(['dep'], (ctx) => { ctx.dep = {} })
    expect(fiber.state).toBe(FiberState.VALIDATING)
    gate.resolve()
    await fiber
    await request
    expect(fiber.config).toBe(1)
    expect(calls).toEqual(active ? [0, 1] : [1])
    await root.fiber.dispose()
  })
})

describe('Fiber: concurrent updates', () => {
  it.each([false, true])('applies the latest config on the running instance (inject: %s)', async (inject) => {
    const root = new Context()
    await root.provide(['foo'], (ctx) => { ctx.foo = 1 })
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const applied: number[] = []
    const fiber = root.use({
      inject: inject ? ['foo'] : [],
      async apply(ctx: Context.Inject<'foo'>, config: { value: number }) {
        applied.push(config.value)
        if (inject) expect(ctx.foo).to.equal(1)
        ctx.fiber.on('update', async (config) => {
          if (config.value === 1) {
            started.resolve()
            await release.promise
          }
          applied.push(config.value)
        })
      },
    }, { value: 0 })
    await fiber

    const first = fiber.update({ value: 1 })
    await started.promise
    expect(fiber.state).to.equal(FiberState.UPDATING)
    expect(fiber.config).to.deep.equal({ value: 1 })

    const second = fiber.update({ value: 2 })
    const third = fiber.update({ value: 3 })
    // an update submitted during a phase is kept aside, not written to the config
    expect(fiber.config).to.deep.equal({ value: 1 })

    release.resolve()
    // the second update is superseded by the third, which resolves
    await expect(second).rejects.toBeInstanceOf(UpdateSupersededError)
    await Promise.all([first, third])
    await fiber

    expect(applied).to.deep.equal([0, 1, 3])
    expect(fiber.config).to.deep.equal({ value: 3 })
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    await root.fiber.dispose()
  })

  it('can load a newer input without waiting for the original validator', async () => {
    const root = new Context()
    const errors = captureErrors(root)
    const first = Promise.withResolvers<never>()
    const applied: number[] = []
    const fiber = root.use({
      Config: schema(async value => value === 0 ? first.promise : { value }),
      apply(_ctx: Context, value: number) { applied.push(value) },
    }, 0)
    expect(fiber.state).toBe(FiberState.VALIDATING)
    const loading = fiber.then()
    await fiber.update(1)
    await loading
    first.reject(new Error('obsolete'))
    await fiber.dispose()
    expect(applied).toEqual([1])
    expect(errors).toEqual([])
  })

  it('does not supersede the load in flight with a later config', async () => {
    const root = new Context()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const applied: number[] = []
    const fiber = root.use(async (_ctx, config: { value: number }) => {
      applied.push(config.value)
      started.resolve()
      await release.promise
    }, { value: 1 })
    await started.promise
    const first = fiber.update({ value: 2 })
    const second = fiber.update({ value: 3 })
    // an update neither writes the config of a phase nor runs a chain in it
    expect(fiber.state).to.equal(FiberState.LOADING)
    expect(fiber.config).to.deep.equal({ value: 1 })
    release.resolve()
    await expect(first).rejects.toBeInstanceOf(UpdateSupersededError)
    await Promise.all([second, fiber])

    // the load runs to the end with its own config, and the update chain that
    // follows it restarts the execution on the latest one
    expect(applied).to.deep.equal([1, 3])
    expect(fiber.config).to.deep.equal({ value: 3 })
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    await root.fiber.dispose()
  })

  it('waits for the winning proposal but not a superseded validator', async () => {
    const root = new Context()
    const first = Promise.withResolvers<void>()
    const last = Promise.withResolvers<void>()
    const committed: number[] = []
    const applied: number[] = []
    const calls: unknown[] = []
    const fiber = root[Context.components].use({
      Config: schema(async value => {
        calls.push(value)
        if (value === 1) await first.promise
        if (value === 3) await last.promise
        return { value }
      }),
      apply(_ctx: Context, value: number) { applied.push(value) },
    }, 0, { commit(raw) { committed.push(raw) } })
    await fiber
    const a = fiber.update(1)
    const b = fiber.update(2)
    const c = fiber.update(3)
    expect(calls).toEqual([0, 1, 2, 3])
    const settled = mock.fn()
    const waiter = fiber.then(settled)
    await setImmediate()
    expect(fiber.state).toBe(FiberState.UPDATING)
    expect(settled.mock.calls).toHaveLength(0)
    expect(committed).toEqual([])
    last.resolve()
    await c
    await expect(a).rejects.toBeInstanceOf(UpdateSupersededError)
    await expect(b).rejects.toBeInstanceOf(UpdateSupersededError)
    await waiter
    expect(settled.mock.calls).toHaveLength(1)
    first.resolve()
    expect(fiber.state).toBe(FiberState.ACTIVE)
    expect(committed).toEqual([3])
    expect(applied).toEqual([0, 3])
    expect(calls).toEqual([0, 1, 2, 3])
  })

  it('falls back to the latest valid result when a later validator rejects', async () => {
    const root = new Context()
    const gate = Promise.withResolvers<void>()
    const calls: unknown[] = []
    const seen: unknown[] = []
    const fiber = root.use({
      Config: schema(async value => {
        calls.push(value)
        if (value === 2) await gate.promise
        return { value: value === 1 ? undefined : value }
      }),
      apply(_ctx: Context, value: unknown) { seen.push(value) },
    }, 0)
    await fiber
    const valid = fiber.update(1)
    const invalid = fiber.update(2)
    const waiter = fiber.settle()
    expect(fiber.config).toBe(0)
    gate.reject(undefined)
    await expect(invalid).rejects.toBeUndefined()
    await valid
    expect((await waiter).state).toBe(FiberState.ACTIVE)
    expect(fiber.config).toBe(1)
    expect(seen).toEqual([0, undefined])
    expect(calls).toEqual([0, 1, 2])
  })

  it('coalesces updates during unloading', async () => {
    const root = new Context()
    const unloading = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const applied: number[] = []
    const fiber = root.use((_ctx, config: { value: number }) => {
      applied.push(config.value)
      return async () => {
        if (config.value !== 0) return
        unloading.resolve()
        await release.promise
      }
    }, { value: 0 })
    await fiber

    const first = fiber.update({ value: 1 })
    await unloading.promise
    const second = fiber.update({ value: 2 })
    expect(applied).to.deep.equal([0])
    expect(fiber.state).to.equal(FiberState.UNLOADING)
    release.resolve()
    await Promise.all([first, second])
    await fiber

    expect(applied).to.deep.equal([0, 2])
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    await root.fiber.dispose()
  })

  it('restarts with the accepted value if the pending proposal fails', async () => {
    const root = new Context()
    const gate = Promise.withResolvers<never>()
    const unloading = Promise.withResolvers<void>()
    const seen: number[] = []
    let validations = 0
    const fiber = root.use({
      Config: schema(async value => {
        if (value === 2) return gate.promise
        if (validations++) throw new Error('validated twice')
        return { value: 10 }
      }),
      apply(_ctx: Context, value: number) {
        seen.push(value)
        return () => unloading.resolve()
      },
    }, 1)
    await fiber
    const update = fiber.update(2)
    expect(fiber.state).toBe(FiberState.UPDATING)
    fiber.restart()
    expect(fiber.state).toBe(FiberState.UNLOADING)
    await Promise.all([unloading.promise, fiber.inertia])
    expect(fiber.state).toBe(FiberState.VALIDATING)
    gate.reject(new Error('invalid'))
    await expect(update).rejects.toThrow('invalid')
    await fiber
    expect(seen).toEqual([10, 10])
    expect(validations).toBe(1)
  })

  it.each(['restart', 'config ABA'])('honors %s while loading even when config is unchanged', async (mode) => {
    const root = new Context()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const original = { value: 1 }
    const applied: number[] = []
    const fiber = root.use(async (_ctx, config: { value: number }) => {
      applied.push(config.value)
      started.resolve()
      await release.promise
    }, original)

    await started.promise
    let queued: Promise<void>[] = []
    if (mode === 'restart') {
      fiber.restart()
    } else {
      queued = [expect(fiber.update({ value: 2 })).rejects.toBeInstanceOf(UpdateSupersededError), fiber.update(original)]
    }
    release.resolve()
    await Promise.all(queued)
    await fiber

    expect(applied).to.deep.equal([1, 1])
    expect(fiber.config).to.equal(original)
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    await root.fiber.dispose()
  })

  it('cleans up a superseded failure without failing the latest execution', async () => {
    const root = new Context()
    const errors = captureErrors(root)
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const applied: number[] = []
    const disposed: number[] = []
    let runs = 0
    const fiber = root.use(async (ctx, config: { value: number }) => {
      applied.push(config.value)
      ctx.effect(() => () => { disposed.push(config.value) })
      if (runs++) return
      started.resolve()
      await release.promise
      throw new Error('superseded load')
    }, { value: 1 })

    await started.promise
    // a restart supersedes the load that is about to fail
    fiber.restart()
    const settled = fiber.then()
    release.resolve()
    await settled

    expect(applied).to.deep.equal([1, 1])
    expect(disposed).to.deep.equal([1])
    expect(errors.map(e => e.error.message)).to.deep.equal(['superseded load'])
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    await root.fiber.dispose()
    expect(disposed).to.deep.equal([1, 1])
  })

  it('waits for dependencies and loads only the latest config', async () => {
    const root = new Context()
    const applied: number[] = []
    const fiber = root.use(Component.define({
      inject: ['foo'],
      apply(ctx, config: { value: number }) {
        expect(ctx.foo).to.equal('available')
        applied.push(config.value)
      },
    }), { value: 0 })

    const first = fiber.update({ value: 1 })
    await Promise.all([first, fiber.update({ value: 2 })])
    expect(fiber.state).to.equal(FiberState.PENDING)
    expect(applied).to.deep.equal([])
    await root.provide(['foo'], (ctx) => { ctx.foo = 'available' })
    await fiber

    expect(applied).to.deep.equal([2])
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    await root.fiber.dispose()
  })

  it('keeps the instance when a listener accepts an update during loading', async () => {
    const root = new Context()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const applied: number[] = []
    const received: number[] = []
    const fiber = root.use(async (ctx, config: { value: number }) => {
      applied.push(config.value)
      ctx.fiber.on('update', (config) => { received.push(config.value) })
      started.resolve()
      await release.promise
    }, { value: 1 })

    await started.promise
    const updating = fiber.update({ value: 2 })
    release.resolve()
    await updating
    await fiber

    expect(applied).to.deep.equal([1])
    expect(received).to.deep.equal([2])
    expect(fiber.config).to.deep.equal({ value: 2 })
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    await root.fiber.dispose()
  })

  it('rejects an invalid config without disturbing the running update', async () => {
    const root = new Context()
    const Config: any = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate: (value: any) => value?.ok ? { value } : { issues: [{ message: 'not ok' }] },
      },
    }
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const received: boolean[] = []
    const fiber = root.use({
      Config,
      apply(ctx: Context) {
        ctx.fiber.on('update', async (config: { ok: boolean }) => {
          received.push(config.ok)
          if (received.length === 1) {
            started.resolve()
            await release.promise
          }
        })
      },
    }, { ok: true })
    await fiber

    const updating = fiber.update({ ok: true })
    await started.promise
    // the invalid config is rejected when validated without disturbing the running update
    const invalid = fiber.update({ ok: false })
    release.resolve()
    await updating
    await expect(invalid).rejects.toThrow('invalid config')
    await fiber

    expect(received).to.deep.equal([true])
    expect(fiber.config).to.deep.equal({ ok: true })
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    await root.fiber.dispose()
  })
})

describe('Fiber: update failures and recovery', () => {
  it('keeps the initial failure separate from rejected proposals and only retries a new input', async () => {
    const root = new Context()
    const failure = new Error('initial')
    const proposal = Promise.withResolvers<void>()
    const errors = captureErrors(root)
    const gate = Promise.withResolvers<void>()
    const calls: unknown[] = []
    const fiber = root.use({
      inject: ['foo'],
      Config: schema(async value => {
        calls.push(value)
        if (value === 0) {
          await gate.promise
          throw failure
        }
        if (value === 1) await proposal.promise
        if (value !== 3) return { issues: [{ message: 'bad update' }] }
        return { value }
      }),
      apply(_ctx: Context, _value: number) {},
    }, 0)
    const pending = fiber.update(1)
    expect(await fiber.settle()).toEqual({ state: FiberState.PENDING, inject: ['foo'], provide: [] })
    gate.resolve()
    await setImmediate()
    // The failure is visible even before another update triggers a lifecycle decision.
    expect(await fiber.settle()).toEqual({ state: FiberState.FAILED, reason: failure })
    const later = fiber.update(2)
    expect(fiber.snapshot).toEqual({ state: FiberState.FAILED, reason: failure })
    await expect(later).rejects.toBeInstanceOf(ValidationError)
    proposal.resolve()
    await expect(pending).rejects.toBeInstanceOf(ValidationError)
    await root.provide(['foo'], (ctx) => { ctx.foo = 1 })
    await expect(fiber).rejects.toBe(failure)
    fiber.restart()
    await expect(fiber).rejects.toBe(failure)
    await fiber.update(3)
    await fiber
    expect(fiber.state).toBe(FiberState.ACTIVE)
    expect(calls).toEqual([0, 1, 2, 3])
    expect(errors).toHaveLength(1)
  })

  it('reports the failure of a load started by an update to an awaiting caller', async () => {
    const root = new Context()
    const applied: number[] = []
    const fiber = root.use((_ctx, config: { value: number }) => {
      applied.push(config.value)
      if (config.value === 2) throw new Error('latest load failed')
    }, { value: 0 })
    await fiber

    // the update chain succeeds; the load it schedules reports its own failure
    await fiber.update({ value: 2 })
    await expect(fiber).rejects.toThrow('latest load failed')

    expect(applied).to.deep.equal([0, 2])
    expect(fiber.state).to.equal(FiberState.FAILED)
    await root.fiber.dispose()
  })

  it('reports a failed reload even when the caller awaits neither the update nor the fiber', async () => {
    const root = new Context()
    const errors = captureErrors(root)
    const fiber = root.use((_ctx, config: { fail: boolean }) => {
      if (config.fail) throw new Error('reload failed')
    }, { fail: false })
    await fiber
    fiber.update({ fail: true })
    await setImmediate()
    expect(fiber.state).to.equal(FiberState.FAILED)
    expect(errors.map(e => e.error.message)).to.deep.equal(['reload failed'])
    await root.fiber.dispose()
  })

  it('waits for recovery and publishes its service only when the retry finishes', async () => {
    const root = new Context()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let runs = 0
    await root.provide(['dep'], (ctx) => { ctx.dep = {} })
    const fiber = root.use({
      inject: ['dep'],
      provide: ['foo'],
      async apply(ctx) {
        if (runs++ === 0) throw new Error('initial failure')
        ctx.foo = { value: 1 }
        entered.resolve()
        await release.promise
      },
    })
    await fiber.settle()
    expect(fiber.state).to.equal(FiberState.FAILED)

    await fiber.update(undefined)
    const settled = mock.fn()
    const task = fiber.then(settled)
    await entered.promise
    await setImmediate()
    expect(settled.mock.calls).to.have.length(0)
    // the retry is a load, so the fiber is not available yet
    expect(fiber.state).to.equal(FiberState.LOADING)
    expect(root.get('foo')).to.be.undefined

    release.resolve()
    await task
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    expect(root.get('foo')).to.deep.equal({ value: 1 })
    await root.fiber.dispose()
  })

  it('reports the new failure when an update retries a failed fiber', async () => {
    const root = new Context()
    const fiber = root.use((_ctx: Context, config: { message: string }) => {
      throw new Error(config.message)
    }, { message: 'initial failure' })
    await expect(fiber).rejects.toThrow('initial failure')

    await fiber.update({ message: 'retry failure' })
    await expect(fiber).rejects.toThrow('retry failure')
    expect(fiber.state).to.equal(FiberState.FAILED)
    await root.fiber.dispose()
  })
})

describe('Fiber: update listener errors', () => {
  it.each(['before next', 'after next', 'after an accepting downstream handler'])('keeps the update of a handler that fails %s', async (mode) => {
    const root = new Context()
    const errors = captureErrors(root)
    const applied: number[] = []
    const commit = mock.fn()
    const fiber = root[Context.components].use((ctx: Context, config: { value: number }) => {
      applied.push(config.value)
      ctx.fiber.on('update', async (config, next) => {
        if (mode !== 'before next') await next()
        throw new Error('handler failed')
      })
      if (mode === 'after an accepting downstream handler') {
        ctx.fiber.on('update', () => {})
      }
    }, { value: 0 }, { commit })
    await fiber

    // the update is applied before the chain runs, so the chain cannot reject it
    await fiber.update({ value: 1 })
    expect(fiber.config).to.deep.equal({ value: 1 })
    expect(commit.mock.calls.map(call => call.arguments[0])).to.deep.equal([{ value: 1 }])

    if (mode === 'after next') {
      // the default tail restarts the execution before the failure, so the
      // failure is only logged and the restarted load decides the result
      await fiber
      expect(applied).to.deep.equal([0, 1])
      expect(fiber.state).to.equal(FiberState.ACTIVE)
    } else {
      // the execution is still the target when the chain fails
      await expect(fiber).rejects.toThrow('handler failed')
      expect(applied).to.deep.equal([0])
      expect(fiber.state).to.equal(FiberState.FAILED)
    }
    expect(errors.map(e => e.error.message)).to.deep.equal(['handler failed'])
    await root.fiber.dispose()
  })

  it('survives a service listener that throws when a load hands over to an update', async () => {
    const root = new Context()
    const errors = captureErrors(root)
    const release = Promise.withResolvers<void>()
    const fiber = root.provide(['foo'], async (ctx) => {
      ctx.foo = { value: 1 }
      await release.promise
    })
    const updating = Promise.resolve(fiber.update({}))
    root[Context.services].on('service', (name: string) => {
      if (name === 'foo') throw new Error('service listener boom')
    }, { global: true })

    release.resolve()
    await updating
    await fiber

    expect(fiber.state).to.equal(FiberState.ACTIVE)
    // the listener fails on every notification of the restart, and nothing else is reported
    expect(new Set(errors.flatMap(e => e.error.errors.map((error: Error) => error.message)))).to.deep.equal(new Set(['service listener boom']))
    await root.fiber.dispose()
  })

  it('survives a status listener that throws', async () => {
    const root = new Context()
    const errors = captureErrors(root)
    const fiber = root.use((ctx) => {
      ctx.fiber.on('update', () => {})
    })
    await fiber
    root[Context.components].on('status', (fiber: any) => {
      if (fiber.state === FiberState.UPDATING) throw new Error('listener boom')
    })

    await fiber.update({})
    await fiber

    expect(fiber.state).to.equal(FiberState.ACTIVE)
    expect(errors.flatMap(e => e.error.errors.map((error: Error) => error.message))).to.deep.equal(['listener boom'])
    await root.fiber.dispose()
  })
})

describe('Fiber: updates and disposal', () => {
  it('waits for the running update before dispose resolves', async () => {
    const root = new Context()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const disposed = mock.fn()
    const fiber = root.use((ctx) => {
      ctx.fiber.on('update', async () => {
        started.resolve()
        await release.promise
      })
      return disposed
    })
    await fiber

    const updating = fiber.update({ value: 1 })
    await started.promise
    const disposing = fiber.dispose()
    let done = false
    disposing.then(() => { done = true })
    await new Promise(resolve => setTimeout(resolve, 10))
    // the update chain is part of inertia, so disposal waits for it
    expect(done).to.be.false

    release.resolve()
    await Promise.all([updating, disposing])
    expect(fiber.state).to.equal(FiberState.DISPOSED)
    // the execution is cleaned up only after the chain returned
    expect(disposed.mock.calls).to.have.length(1)
    await root.fiber.dispose()
  })

  it('does not load a queued config after disposal', async () => {
    const root = new Context()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const applied: number[] = []
    const disposed = mock.fn()
    const fiber = root.use(async (_ctx, config: { value: number }) => {
      applied.push(config.value)
      started.resolve()
      await release.promise
      return disposed
    }, { value: 1 })

    await started.promise
    const updating = fiber.update({ value: 2 })
    const disposing = fiber.dispose()
    await expect(updating).rejects.toBeInstanceOf(FiberError)
    await expect(updating).rejects.toMatchObject({ code: 'DISPOSED' })
    release.resolve()
    await disposing

    expect(applied).to.deep.equal([1])
    expect(disposed.mock.calls).to.have.length(1)
    expect(fiber.state).to.equal(FiberState.DISPOSED)
    await root.fiber.dispose()
  })

  it.each([false, true])('disposes without waiting for stalled validations (active: %s)', async (active) => {
    const root = new Context()
    const gate = Promise.withResolvers<never>()
    const fiber = root.use({
      Config: schema(async value => !active || value === 1 ? gate.promise : { value }),
      apply(_ctx: Context, _value: number) {},
    }, 0)
    if (active) await fiber
    const update = fiber.update(1)
    expect(fiber.state).toBe(active ? FiberState.UPDATING : FiberState.VALIDATING)
    const waiter = fiber.settle()
    const disposing = fiber.dispose()
    expect(fiber.state).toBe(active ? FiberState.UNLOADING : FiberState.DISPOSED)
    await disposing
    expect(await waiter).toEqual({ state: FiberState.DISPOSED })
    await expect(update).rejects.toBeInstanceOf(FiberError)
    await expect(update).rejects.toMatchObject({ code: 'DISPOSED' })
    expect(fiber.state).toBe(FiberState.DISPOSED)
    expect(fiber.config).toBe(0)
  })

  it('rejects an update on a disposed fiber', async () => {
    const root = new Context()
    const applied: number[] = []
    const fiber = root.use((_ctx, config: { value: number }) => {
      applied.push(config.value)
    }, { value: 0 })
    await fiber
    await fiber.dispose()

    const update = fiber.update({ value: 1 })
    await expect(update).rejects.toBeInstanceOf(FiberError)
    await expect(update).rejects.toMatchObject({ code: 'DISPOSED' })
    expect(fiber.config).to.deep.equal({ value: 0 })
    expect(applied).to.deep.equal([0])
    expect(fiber.state).to.equal(FiberState.DISPOSED)
    await root.fiber.dispose()
  })
})

describe('Fiber: update validation and commit', () => {
  // a config is invalid when its value is negative
  const Config: any = {
    '~standard': {
      version: 1,
      vendor: 'test',
      validate: (value: any) => value.value < 0 ? { issues: [{ message: 'negative value' }] } : { value },
    },
  }

  const committed = (commit: ReturnType<typeof mock.fn>) => commit.mock.calls.map(call => call.arguments[0])

  it('loads the applied config when an update pending during unloading fails validation', async () => {
    const root = new Context()
    const unloading = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const applied: number[] = []
    const commit = mock.fn()
    const fiber = root[Context.components].use({
      Config,
      apply(_ctx: Context, config: { value: number }) {
        applied.push(config.value)
        return async () => {
          if (config.value !== 0) return
          unloading.resolve()
          await release.promise
        }
      },
    }, { value: 0 }, { commit })
    await fiber

    await fiber.update({ value: 1 })
    await unloading.promise
    const pending = fiber.update({ value: -1 })
    release.resolve()

    await expect(pending).rejects.toThrow('negative value')
    await fiber
    expect(applied).to.deep.equal([0, 1])
    expect(fiber.config).to.deep.equal({ value: 1 })
    expect(committed(commit)).to.deep.equal([{ value: 1 }])
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    await root.fiber.dispose()
  })

  it('reloads a failed fiber only with an update that passes validation', async () => {
    const root = new Context()
    const failure = new Error('initial failure')
    const applied: number[] = []
    const commit = mock.fn()
    const fiber = root[Context.components].use({
      Config,
      apply(_ctx: Context, config: { value: number }) {
        applied.push(config.value)
        if (config.value === 0) throw failure
      },
    }, { value: 0 }, { commit })
    await expect(fiber).rejects.toBe(failure)

    const first = fiber.update({ value: -1 })
    const last = fiber.update({ value: -2 })
    expect(fiber.inertia).toBeUndefined()
    const waiter = fiber.settle()
    await expect(first).rejects.toThrow('negative value')
    await expect(last).rejects.toThrow('negative value')
    expect(await waiter).toEqual({ state: FiberState.FAILED, reason: failure })
    expect(fiber.state).to.equal(FiberState.FAILED)
    expect(fiber.config).to.deep.equal({ value: 0 })
    await expect(fiber).rejects.toBe(failure)

    await fiber.update({ value: 1 })
    expect(committed(commit)).to.deep.equal([{ value: 1 }])
    await fiber
    expect(applied).to.deep.equal([0, 1])
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    await root.fiber.dispose()
  })

  it('rejects an update that fails validation on an active fiber', async () => {
    const root = new Context()
    const received: number[] = []
    const commit = mock.fn()
    const fiber = root[Context.components].use({
      Config,
      apply(ctx: Context) {
        ctx.fiber.on('update', (config: { value: number }) => { received.push(config.value) })
      },
    }, { value: 0 }, { commit })
    await fiber
    const states: FiberState[] = []
    root[Context.components].on('status', (target: any) => {
      if (target === fiber) states.push(target.state)
    })

    await expect(fiber.update({ value: -1 })).rejects.toThrow('negative value')
    expect(states).to.deep.equal([])
    expect(received).to.deep.equal([])
    expect(commit.mock.calls).to.have.length(0)
    expect(fiber.config).to.deep.equal({ value: 0 })
    expect(fiber.state).to.equal(FiberState.ACTIVE)

    await fiber.update({ value: 1 })
    await fiber
    expect(received).toEqual([1])
    expect(states).to.deep.equal([FiberState.UPDATING, FiberState.ACTIVE])
    await root.fiber.dispose()
  })

  it('falls back to an earlier update when the later ones fail validation', async () => {
    const root = new Context()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const received: number[] = []
    const commit = mock.fn()
    const fiber = root[Context.components].use({
      Config,
      apply(ctx: Context) {
        ctx.fiber.on('update', async (config: { value: number }) => {
          received.push(config.value)
          if (config.value !== 1) return
          started.resolve()
          await release.promise
        })
      },
    }, { value: 0 }, { commit })
    await fiber

    const first = fiber.update({ value: 1 })
    await started.promise
    const updates = [
      fiber.update({ value: 2 }),
      fiber.update({ value: 3 }),
      fiber.update({ value: -1 }),
      fiber.update({ value: -2 }),
    ]
    // a pending update is committed when it is applied, not when it is submitted
    expect(committed(commit)).to.deep.equal([{ value: 1 }])
    release.resolve()
    await first

    // as if each update were applied in the order of submission
    await expect(updates[0]).rejects.toBeInstanceOf(UpdateSupersededError)
    await updates[1]
    await expect(updates[2]).rejects.toThrow('negative value')
    await expect(updates[3]).rejects.toThrow('negative value')
    await fiber
    expect(received).to.deep.equal([1, 3])
    expect(committed(commit)).to.deep.equal([{ value: 1 }, { value: 3 }])
    expect(fiber.config).to.deep.equal({ value: 3 })
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    await root.fiber.dispose()
  })

  it('applies and commits an update on a pending fiber', async () => {
    const root = new Context()
    const applied: number[] = []
    const commit = mock.fn()
    const fiber = root[Context.components].use({
      inject: ['foo'],
      Config,
      apply(_ctx: Context, config: { value: number }) {
        applied.push(config.value)
      },
    }, { value: 0 }, { commit })

    await fiber.update({ value: 1 })
    expect(committed(commit)).to.deep.equal([{ value: 1 }])
    expect(fiber.config).to.deep.equal({ value: 1 })
    expect(fiber.state).to.equal(FiberState.PENDING)

    await expect(fiber.update({ value: -1 })).rejects.toThrow('negative value')
    expect(fiber.config).to.deep.equal({ value: 1 })
    expect(applied).to.deep.equal([])
    await root.fiber.dispose()
  })

  it.each(['throws', 'rejects'])('keeps the update when the commit %s', async (mode) => {
    const root = new Context()
    const errors = captureErrors(root)
    const commit = mode === 'throws'
      ? () => { throw new Error('commit failed') }
      : async () => { throw new Error('commit failed') }
    const fiber = root[Context.components].use((ctx: Context) => {
      ctx.fiber.on('update', () => {})
    }, { value: 0 }, { commit })
    await fiber

    await fiber.update({ value: 1 })
    await fiber
    expect(fiber.config).to.deep.equal({ value: 1 })
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    expect(errors.map(e => e.error.message)).to.deep.equal(['commit failed'])
    await root.fiber.dispose()
  })
})
