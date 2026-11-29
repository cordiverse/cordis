import { Context, FiberState } from '../src/index.ts'
import { describe, expect, it } from 'vitest'
import { mock } from 'node:test'

describe('Fiber: concurrent updates', () => {
  it.each([false, true])('applies the latest config on the running instance (inject: %s)', async (inject) => {
    const root = new Context()
    root.provide('foo', 1)
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const applied: number[] = []
    const fiber = await root.use({
      inject: inject ? ['foo'] : [],
      async apply(ctx: Context, config: { value: number }) {
        applied.push(config.value)
        if (inject) expect(ctx.foo).to.equal(1)
        ctx.on('internal/update', async (config) => {
          if (config.value === 1) {
            started.resolve()
            await release.promise
          }
          applied.push(config.value)
        })
      },
    }, { value: 0 })

    const first = fiber.update({ value: 1 })
    await started.promise
    expect(fiber.state).to.equal(FiberState.UPDATING)
    expect(fiber.config).to.deep.equal({ value: 1 })

    // the second request is superseded before it is dispatched
    const second = mock.fn()
    Promise.resolve(fiber.update({ value: 2 })).then(second)
    const third = Promise.resolve(fiber.update({ value: 3 })).then(second)
    await Promise.resolve()
    expect(second.mock.calls).to.have.length(1)
    // a request submitted during a phase is kept aside, not written to the config
    expect(fiber.config).to.deep.equal({ value: 1 })

    release.resolve()
    await Promise.all([first, third])
    await fiber.settle()

    expect(applied).to.deep.equal([0, 1, 3])
    expect(second.mock.calls).to.have.length(2)
    expect(fiber.config).to.deep.equal({ value: 3 })
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    await root.fiber.dispose()
  })

  it('does not supersede the load in flight with a later config', async () => {
    const root = new Context()
    const applied: number[] = []
    const fiber = root.use((_ctx, config: { value: number }) => {
      applied.push(config.value)
    }, { value: 1 })
    const first = fiber.update({ value: 2 })
    const second = fiber.update({ value: 3 })
    // an update neither writes the config of a phase nor runs a chain in it
    expect(fiber.state).to.equal(FiberState.LOADING)
    expect(fiber.config).to.deep.equal({ value: 1 })
    await Promise.all([first, second, fiber.settle()])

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
    const fiber = await root.use((_ctx, config: { value: number }) => {
      applied.push(config.value)
      return async () => {
        if (config.value !== 0) return
        unloading.resolve()
        await release.promise
      }
    }, { value: 0 })

    const first = fiber.update({ value: 1 })
    await unloading.promise
    const second = fiber.update({ value: 2 })
    expect(applied).to.deep.equal([0])
    expect(fiber.state).to.equal(FiberState.UNLOADING)
    release.resolve()
    await Promise.all([first, second])
    await fiber.settle()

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
    const queued = mode === 'restart'
      ? [fiber.restart(), fiber.settle()]
      : [fiber.update({ value: 2 }), fiber.update(original)]
    release.resolve()
    await Promise.all(queued)
    await fiber.settle()

    expect(applied).to.deep.equal([1, 1])
    expect(fiber.config).to.equal(original)
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    await root.fiber.dispose()
  })

  it('cleans up a superseded failure without failing the latest execution', async () => {
    const root = new Context()
    const logged = mock.fn()
    ;(root.logger as any).error = logged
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
    const settled = fiber.settle()
    release.resolve()
    await settled

    expect(applied).to.deep.equal([1, 1])
    expect(disposed).to.deep.equal([1])
    expect(logged.mock.calls).to.have.length(1)
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    await root.fiber.dispose()
    expect(disposed).to.deep.equal([1, 1])
  })

  it('reports the failure of a load started by an update through settle', async () => {
    const root = new Context()
    ;(root.logger as any).error = mock.fn()
    const applied: number[] = []
    const fiber = await root.use((_ctx, config: { value: number }) => {
      applied.push(config.value)
      if (config.value === 2) throw new Error('latest load failed')
    }, { value: 0 })

    // the update chain succeeds; the load it schedules reports its own failure
    await fiber.update({ value: 2 })
    await expect(fiber.settle()).rejects.toThrow('latest load failed')

    expect(applied).to.deep.equal([0, 2])
    expect(fiber.state).to.equal(FiberState.FAILED)
    await root.fiber.dispose()
  })

  it.each([true, false])('rejects the request of a failing handler (next: %s)', async (callsNext) => {
    const root = new Context()
    ;(root.logger as any).error = mock.fn()
    const applied: number[] = []
    const fiber = await root.use((ctx, config: { value: number }) => {
      applied.push(config.value)
      ctx.on('internal/update', async (config, next) => {
        if (callsNext) await next()
        throw new Error('handler failed')
      })
    }, { value: 0 })

    await expect(fiber.update({ value: 1 })).rejects.toThrow('handler failed')
    await fiber.settle().catch(() => {})

    // a failure before the chain tail fails the fiber; one after the tail only
    // rejects the request, because the execution is already superseded
    expect(applied).to.deep.equal(callsNext ? [0, 1] : [0])
    expect(fiber.state).to.equal(callsNext ? FiberState.ACTIVE : FiberState.FAILED)
    await root.fiber.dispose()
  })

  it('survives a service listener that throws when a load hands over to an update', async () => {
    const root = new Context()
    const logged = mock.fn()
    ;(root.logger as any).error = logged
    const release = Promise.withResolvers<void>()
    const fiber = root.use(async (ctx) => {
      ctx.provide('foo', { value: 1 })
      await release.promise
    })
    const updating = Promise.resolve(fiber.update({}))
    root.on('internal/service', (name: string) => {
      if (name === 'foo') throw new Error('service listener boom')
    }, { global: true })

    release.resolve()
    await updating
    await fiber.settle()

    expect(fiber.state).to.equal(FiberState.ACTIVE)
    expect(logged.mock.calls[0].arguments[0].message).to.equal('service listener boom')
    await root.fiber.dispose()
  })

  it('survives a status listener that throws', async () => {
    const root = new Context()
    const logged = mock.fn()
    ;(root.logger as any).error = logged
    const fiber = await root.use((ctx) => {
      ctx.on('internal/update', () => {})
    })
    root.on('internal/status', (fiber: any) => {
      if (fiber.state === FiberState.UPDATING) throw new Error('listener boom')
    }, { global: true })

    await fiber.update({})
    await fiber.settle()

    expect(fiber.state).to.equal(FiberState.ACTIVE)
    expect(logged.mock.calls).to.have.length(1)
    expect(logged.mock.calls[0].arguments[0].message).to.equal('listener boom')
    await root.fiber.dispose()
  })

  it('publishes the service of a recovery load only when it finishes', async () => {
    const root = new Context()
    ;(root.logger as any).error = mock.fn()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let runs = 0
    const fiber = root.use(async (ctx) => {
      if (runs++ === 0) throw new Error('initial failure')
      ctx.provide('foo', { value: 1 })
      entered.resolve()
      await release.promise
    })
    await fiber.settle().catch(() => {})
    expect(fiber.state).to.equal(FiberState.FAILED)

    await fiber.update({})
    await entered.promise
    // the retry is a load, so the fiber is not available yet
    expect(fiber.state).to.equal(FiberState.LOADING)
    expect(root.get('foo')).to.be.undefined

    release.resolve()
    await fiber.settle()
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    expect(root.get('foo')).to.deep.equal({ value: 1 })
    await root.fiber.dispose()
  })

  it('waits for the running update before dispose resolves', async () => {
    const root = new Context()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const disposed = mock.fn()
    const fiber = await root.use((ctx) => {
      ctx.on('internal/update', async () => {
        started.resolve()
        await release.promise
      })
      return disposed
    })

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

  it('stops advancing an outdated async generator and collects its final yield', async () => {
    const root = new Context()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const events: string[] = []
    let runs = 0
    const fiber = root.use(async function* (_ctx, _config: { value: number }) {
      events.push(`load ${++runs}`)
      if (runs > 1) return
      started.resolve()
      await release.promise
      yield () => { events.push('dispose 1') }
      events.push('outdated continuation')
    }, { value: 1 })

    await started.promise
    fiber.restart()
    const settled = fiber.settle()
    release.resolve()
    await settled

    expect(events).to.deep.equal(['load 1', 'dispose 1', 'load 2'])
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    await root.fiber.dispose()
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
    await fiber.settle()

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
      ctx.on('internal/update', (config) => { received.push(config.value) })
      started.resolve()
      await release.promise
    }, { value: 1 })

    await started.promise
    const updating = fiber.update({ value: 2 })
    release.resolve()
    await updating
    await fiber.settle()

    expect(applied).to.deep.equal([1])
    expect(received).to.deep.equal([2])
    expect(fiber.config).to.deep.equal({ value: 2 })
    expect(fiber.state).to.equal(FiberState.ACTIVE)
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
    release.resolve()
    await Promise.all([updating, disposing])

    expect(applied).to.deep.equal([1])
    expect(disposed.mock.calls).to.have.length(1)
    expect(fiber.state).to.equal(FiberState.DISPOSED)
    await root.fiber.dispose()
  })

  it('rejects an invalid config without disturbing the running update', async () => {
    const root = new Context()
    ;(root.logger as any).error = mock.fn()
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
    const fiber = await root.use({
      Config,
      apply(ctx: Context) {
        ctx.on('internal/update', async (config: { ok: boolean }) => {
          received.push(config.ok)
          if (received.length === 1) {
            started.resolve()
            await release.promise
          }
        })
      },
    }, { ok: true })

    const updating = fiber.update({ ok: true })
    await started.promise
    // validation stays synchronous: the request is refused before it is queued
    expect(() => fiber.update({ ok: false })).to.throw('invalid config')
    release.resolve()
    await updating
    await fiber.settle()

    expect(received).to.deep.equal([true])
    expect(fiber.config).to.deep.equal({ ok: true })
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    await root.fiber.dispose()
  })

  it('keeps the config of an update on a disposed fiber without a load', async () => {
    const root = new Context()
    const applied: number[] = []
    const fiber = await root.use((_ctx, config: { value: number }) => {
      applied.push(config.value)
    }, { value: 0 })
    await fiber.dispose()

    // no error, and nothing runs
    await fiber.update({ value: 1 })
    expect(fiber.config).to.deep.equal({ value: 1 })
    expect(applied).to.deep.equal([0])
    expect(fiber.state).to.equal(FiberState.DISPOSED)
    await root.fiber.dispose()
  })
})
