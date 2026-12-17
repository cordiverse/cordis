import { Context, FiberState } from '../src/index.ts'
import { describe, expect, it } from 'vitest'
import { mock } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { captureErrors } from './utils.ts'

const superseded = { code: 'SUPERSEDED' }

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

describe('Fiber: concurrent updates', () => {
  it.each([false, true])('applies the latest config on the running instance (inject: %s)', async (inject) => {
    const root = new Context()
    root.provide('foo', 1)
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const applied: number[] = []
    const fiber = root.use({
      inject: inject ? ['foo'] : [],
      async apply(ctx: Context, config: { value: number }) {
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
    await expect(second).rejects.toMatchObject(superseded)
    await Promise.all([first, third])
    await fiber

    expect(applied).to.deep.equal([0, 1, 3])
    expect(fiber.config).to.deep.equal({ value: 3 })
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    await root.fiber.dispose()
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
    await expect(first).rejects.toMatchObject(superseded)
    await Promise.all([second, fiber])

    // the load runs to the end with its own config, and the update chain that
    // follows it restarts the execution on the latest one
    expect(applied).to.deep.equal([1, 3])
    expect(fiber.config).to.deep.equal({ value: 3 })
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    await root.fiber.dispose()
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
      queued = [expect(fiber.update({ value: 2 })).rejects.toMatchObject(superseded), fiber.update(original)]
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
    const fiber = root.use({
      inject: ['foo'],
      apply(ctx: Context, config: { value: number }) {
        expect(ctx.foo).to.equal('available')
        applied.push(config.value)
      },
    }, { value: 0 })

    await Promise.all([fiber.update({ value: 1 }), fiber.update({ value: 2 })])
    expect(fiber.state).to.equal(FiberState.PENDING)
    expect(applied).to.deep.equal([])
    root.provide('foo', 'available')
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
    // the invalid config is kept pending, and rejected when it is resolved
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
    root.provide('dep', {})
    const fiber = root.inject(['dep'], async (ctx) => {
      if (runs++ === 0) throw new Error('initial failure')
      ctx.provide('foo', { value: 1 })
      entered.resolve()
      await release.promise
    })
    await fiber.then(undefined, () => {})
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
    const fiber = root.use(async (ctx) => {
      ctx.provide('foo', { value: 1 })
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
    await expect(updating).rejects.toMatchObject(superseded)
    release.resolve()
    await disposing

    expect(applied).to.deep.equal([1])
    expect(disposed.mock.calls).to.have.length(1)
    expect(fiber.state).to.equal(FiberState.DISPOSED)
    await root.fiber.dispose()
  })

  it('rejects an update on a disposed fiber', async () => {
    const root = new Context()
    const applied: number[] = []
    const fiber = root.use((_ctx, config: { value: number }) => {
      applied.push(config.value)
    }, { value: 0 })
    await fiber
    await fiber.dispose()

    await expect(fiber.update({ value: 1 })).rejects.toMatchObject({ code: 'DISPOSED' })
    expect(fiber.config).to.deep.equal({ value: 0 })
    expect(applied).to.deep.equal([0])
    expect(fiber.state).to.equal(FiberState.DISPOSED)
    await root.fiber.dispose()
  })
})

describe('Fiber: update resolution and commit', () => {
  // a config is invalid when its value is negative
  const Config: any = {
    '~standard': {
      version: 1,
      vendor: 'test',
      validate: (value: any) => value.value < 0 ? { issues: [{ message: 'negative value' }] } : { value },
    },
  }

  const committed = (commit: ReturnType<typeof mock.fn>) => commit.mock.calls.map(call => call.arguments[0])

  it('loads the applied config when an update pending during unloading fails to resolve', async () => {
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

  it('reloads a failed fiber only with an update that resolves', async () => {
    const root = new Context()
    const applied: number[] = []
    const commit = mock.fn()
    const fiber = root[Context.components].use({
      Config,
      apply(_ctx: Context, config: { value: number }) {
        applied.push(config.value)
        if (config.value === 0) throw new Error('initial failure')
      },
    }, { value: 0 }, { commit })
    await expect(fiber).rejects.toThrow('initial failure')

    await expect(fiber.update({ value: -1 })).rejects.toThrow('negative value')
    expect(fiber.state).to.equal(FiberState.FAILED)
    expect(fiber.config).to.deep.equal({ value: 0 })
    await expect(fiber).rejects.toThrow('initial failure')

    await fiber.update({ value: 1 })
    expect(committed(commit)).to.deep.equal([{ value: 1 }])
    await fiber
    expect(applied).to.deep.equal([0, 1])
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    await root.fiber.dispose()
  })

  it('rejects an update that fails to resolve on an active fiber', async () => {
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

    // a valid update is published through UPDATING
    await fiber.update({ value: 1 })
    await fiber
    expect(states).to.deep.equal([FiberState.UPDATING, FiberState.ACTIVE])
    await root.fiber.dispose()
  })

  it('falls back to an earlier update when the later ones fail to resolve', async () => {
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
    await expect(updates[0]).rejects.toMatchObject(superseded)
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
