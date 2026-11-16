import { setImmediate } from 'node:timers/promises'
import { describe, expect, it, vi } from 'vitest'
import { Context, Fiber, Service } from '../src/index.ts'

function fixture() {
  const root = new Context()
  const timeline: string[] = []
  const gate = Promise.withResolvers<void>()
  let closed = false
  class Provider extends Service {
    constructor(ctx: Context) {
      super(ctx, 'foo')
    }

    * [Service.init]() {
      closed = false
      yield () => {
        closed = true
        timeline.push('provider closed')
      }
    }

    read() {
      timeline.push(`consumer read: ${closed ? 'closed' : 'open'}`)
    }
  }
  return { root, Provider, gate, timeline, isClosed: () => closed }
}

describe('Service disposal', () => {
  it.each(['consumer', 'provider', 'root'])('releases an injected binding after providing the same name in another realm (%s)', async (action) => {
    const root = new Context()
    const provider = root.use(ctx => ctx.provide('foo', { value: 1 }))
    await provider
    const consumer = root.inject(['foo'], (ctx) => {
      ctx.isolate('foo').provide('foo', { outer: ctx.foo })
    })
    await consumer
    const task = action === 'root' ? root.fiber.dispose()
      : action === 'provider' ? provider.dispose()
        : consumer.dispose().then(() => provider.dispose())
    let disposed = false
    task.then(() => disposed = true)
    await setImmediate()
    expect(disposed).toBe(true)
    await task
    await root.fiber.dispose()
  })

  it('waits for a disposing consumer that has already left the registry', async () => {
    const root = new Context()
    const gate = Promise.withResolvers<void>()
    const timeline: string[] = []
    const provider = root.use(() => {})
    await provider
    const withdraw = provider.ctx.provide('foo', {})
    const consumer = root.inject(['foo'], () => async () => {
      await gate.promise
      timeline.push('consumer finished')
    })
    await consumer
    const disposing = consumer.dispose()
    let withdrawn = false
    const withdrawing = Promise.resolve(withdraw()).then(() => {
      withdrawn = true
      timeline.push('withdraw completed')
    })
    await setImmediate()
    const withdrawnDuringCleanup = withdrawn
    gate.resolve()
    await Promise.all([disposing, withdrawing])
    expect(withdrawnDuringCleanup).toBe(false)
    expect(timeline).toEqual(['consumer finished', 'withdraw completed'])
    await root.fiber.dispose()
  })

  it.each(['returned', 'awaited'])('waits for a cleanup started by the %s disposer before the provider unloads', async (kind) => {
    const root = new Context()
    const gate = Promise.withResolvers<void>()
    const timeline: string[] = []
    const provider = root.use((ctx) => {
      ctx.provide('foo', {})
      ctx.effect(() => () => {
        timeline.push('provider closed')
      })
    })
    await provider
    let stop!: () => void | Promise<void>
    await root.inject(['foo'], async (ctx) => {
      const dispose = ctx.effect(() => async () => {
        await gate.promise
        timeline.push('consumer finished')
      })
      stop = kind === 'returned' ? dispose : await dispose
    })
    const stopping = stop()
    const unloading = provider.dispose()
    await setImmediate()
    gate.resolve()
    await Promise.all([stopping, unloading])
    expect(timeline).toEqual(['consumer finished', 'provider closed'])
    await root.fiber.dispose()
  })

  it('waits for the rollback of a failed effect before the provider unloads', async () => {
    const root = new Context()
    const gate = Promise.withResolvers<void>()
    const timeline: string[] = []
    const provider = root.use((ctx) => {
      ctx.provide('foo', {})
      ctx.effect(() => () => {
        timeline.push('provider closed')
      })
    })
    await provider
    let setup!: PromiseLike<unknown>
    await root.inject(['foo'], (ctx) => {
      setup = ctx.effect(async function* () {
        yield async () => {
          await gate.promise
          timeline.push('consumer finished')
        }
        throw new Error('test')
      })
    })
    await expect(Promise.resolve(setup)).rejects.toThrow('test')
    const unloading = provider.dispose()
    await setImmediate()
    gate.resolve()
    await unloading
    expect(timeline).toEqual(['consumer finished', 'provider closed'])
    await root.fiber.dispose()
  })

  it('withdraws one binding without waiting for another binding from the same provider', async () => {
    const root = new Context()
    const gate = Promise.withResolvers<void>()
    const provider = root.use(() => {})
    await provider
    const withdraw = provider.ctx.provide('foo', {})
    provider.ctx.provide('bar', {})
    const first = root.inject(['foo'], () => {})
    await first
    const second = root.inject(['bar'], () => async () => {
      await gate.promise
    })
    await second
    const disposing = second.dispose()
    let withdrawn = false
    const withdrawing = Promise.resolve(withdraw()).then(() => withdrawn = true)
    await setImmediate()
    const withdrawnDuringOtherCleanup = withdrawn
    gate.resolve()
    await Promise.all([disposing, withdrawing])
    expect(withdrawnDuringOtherCleanup).toBe(true)
    await first.dispose()
    await root.fiber.dispose()
  })

  it.each(['provider', 'root', 'provider first', 'consumer first', 'restart'])(
    'retains resources during consumer cleanup (%s)', async (action) => {
      const { root, Provider, gate, timeline, isClosed } = fixture()
      const provider = root.use(Provider)
      await provider
      const consumer = root.inject(['foo'], (ctx) => {
        ctx.effect(() => async () => {
          await gate.promise
          ctx.foo.read()
        })
      })
      await consumer
      let task: Promise<unknown>
      if (action === 'root') {
        task = root.fiber.dispose()
      } else if (action === 'restart') {
        task = Promise.resolve(provider.restart()).then(() => provider)
      } else if (action === 'consumer first') {
        task = Promise.all([consumer.dispose(), provider.dispose()])
      } else if (action === 'provider first') {
        task = Promise.all([provider.dispose(), consumer.dispose()])
      } else {
        task = provider.dispose()
      }
      await setImmediate()
      const closedDuringDrain = isClosed()
      gate.resolve()
      await task
      expect(closedDuringDrain).toBe(false)
      expect(timeline).toEqual(['consumer read: open', 'provider closed'])
      if (action === 'restart') {
        await consumer
        expect(consumer.ctx.foo).toBeDefined()
      }
      await root.fiber.dispose()
    },
  )

  it('retains transitive dependencies while a consumer providing another service drains', async () => {
    const { root, Provider, gate, timeline, isClosed } = fixture()
    const fibers: Fiber[] = []
    const owner = root.use((ctx) => {
      fibers.push(ctx.use(Provider))
      fibers.push(ctx.inject(['foo'], (ctx) => {
        ctx.provide('bar', {})
        return () => ctx.foo.read()
      }))
      fibers.push(ctx.inject(['bar'], () => async () => {
        timeline.push('consumer draining')
        await gate.promise
        timeline.push('consumer finished')
      }))
    })
    await owner
    await Promise.all(fibers)
    const task = owner.dispose()
    await setImmediate()
    const closedDuringDrain = isClosed()
    gate.resolve()
    await task
    expect(closedDuringDrain).toBe(false)
    expect(timeline).toEqual(['consumer draining', 'consumer finished', 'consumer read: open', 'provider closed'])
  })

  it.each([false, true])('retains dependencies through in-flight setup and rollback (failure: %s)', async (fail) => {
    const { root, Provider, gate, timeline, isClosed } = fixture()
    const error = new Error('setup failed')
    const log = vi.spyOn(root.logger, 'error').mockImplementation(() => {})
    const provider = root.use(Provider)
    await provider
    const consumer = root.inject(['foo'], async function* (ctx) {
      timeline.push('setup started')
      yield () => {
        ctx.foo.read()
        timeline.push('setup rolled back')
      }
      await gate.promise
      ctx.foo.read()
      if (fail) throw error
    })
    await setImmediate()
    const task = provider.dispose()
    await setImmediate()
    const closedDuringSetup = isClosed()
    gate.resolve()
    await task
    await consumer.dispose()
    expect(closedDuringSetup).toBe(false)
    expect(timeline).toEqual(['setup started', 'consumer read: open', 'consumer read: open', 'setup rolled back', 'provider closed'])
    expect(log).toHaveBeenCalledTimes(fail ? 1 : 0)
    log.mockRestore()
  })

  it('releases dependencies after a cleanup error', async () => {
    const { root, Provider, timeline } = fixture()
    const error = new Error('cleanup failed')
    const log = vi.spyOn(root.logger, 'error').mockImplementation(() => {})
    await root.use(Provider)
    await root.inject(['foo'], ctx => () => {
      ctx.foo.read()
      throw error
    })
    await root.fiber.dispose()
    expect(timeline).toEqual(['consumer read: open', 'provider closed'])
    expect(log).toHaveBeenCalledWith(error)
    log.mockRestore()
  })

  it('keeps provider listeners alive through the final consumer event', async () => {
    const root = new Context()
    const received = vi.fn()
    await root.use((ctx) => {
      ctx.provide('foo', {})
      ctx.on('custom-event', received)
    })
    await root.inject(['foo'], ctx => async () => {
      await setImmediate()
      ctx.emit('custom-event')
    })
    await root.fiber.dispose()
    expect(received).toHaveBeenCalledOnce()
  })

  it('allows unrelated providers and sibling effects to clean up concurrently', async () => {
    const { root, Provider, gate, isClosed } = fixture()
    const independent = vi.fn()
    const sibling = vi.fn()
    await root.use(Provider)
    await root.use((ctx) => {
      ctx.provide('bar', {})
      return independent
    })
    await root.inject(['foo'], (ctx) => {
      ctx.effect(() => async () => {
        await gate.promise
        ctx.foo.read()
      })
      ctx.effect(() => sibling)
    })
    const task = root.fiber.dispose()
    await setImmediate()
    const duringDrain = [isClosed(), independent.mock.calls.length, sibling.mock.calls.length]
    gate.resolve()
    await task
    expect(duringDrain).toEqual([false, 1, 1])
  })

  it.each([false, true])('supports composed provider effects (owner shutdown: %s)', async (ownerShutdown) => {
    const root = new Context()
    const gate = Promise.withResolvers<void>()
    const timeline: string[] = []
    let closed = false
    let provider!: Fiber
    let consumer!: Fiber
    const owner = root.use((ctx) => {
      provider = ctx.use((ctx) => {
        ctx.effect(function* () {
          yield ctx.effect(() => () => {
            closed = true
            timeline.push('provider closed')
          })
          yield ctx.provide('foo', { read: () => timeline.push(`consumer read: ${closed ? 'closed' : 'open'}`) })
        })
      })
      consumer = ctx.inject(['foo'], ctx => async () => {
        await gate.promise
        ctx.foo.read()
      })
    })
    await owner
    await Promise.all([provider, consumer])
    const task = ownerShutdown ? owner.dispose() : provider.dispose()
    await setImmediate()
    const closedDuringDrain = closed
    gate.resolve()
    await task
    expect(closedDuringDrain).toBe(false)
    expect(timeline).toEqual(['consumer read: open', 'provider closed'])
    await owner.dispose()
  })

  it('keeps an inherited service accessible to a child in a composed effect', async () => {
    const root = new Context()
    const read = vi.fn()
    let child!: Fiber
    const owner = root.use((ctx) => {
      ctx.provide('foo', { read })
      ctx.effect(function* () {
        child = ctx.use(ctx => () => ctx.foo.read())
        yield child.dispose
      })
    })
    await owner
    await child
    await owner.dispose()
    expect(read).toHaveBeenCalledOnce()
  })

  it('retains an ancestor injection until its child finishes cleanup', async () => {
    const { root, Provider, gate, timeline, isClosed } = fixture()
    await root.use(Provider)
    let child!: Fiber
    await root.inject(['foo'], (ctx) => {
      child = ctx.use(ctx => async () => {
        await gate.promise
        ctx.foo.read()
      })
    })
    await child
    const task = root.fiber.dispose()
    await setImmediate()
    const closedDuringDrain = isClosed()
    gate.resolve()
    await task
    expect(closedDuringDrain).toBe(false)
    expect(timeline).toEqual(['consumer read: open', 'provider closed'])
  })

  it('waits for a child that explicitly injects its parent service', async () => {
    const { root, Provider, gate, timeline, isClosed } = fixture()
    const provider = root.use(Provider)
    await provider
    await provider.ctx.inject(['foo'], ctx => async () => {
      await gate.promise
      ctx.foo.read()
    })
    const task = provider.dispose()
    await setImmediate()
    const closedDuringDrain = isClosed()
    gate.resolve()
    await task
    expect(closedDuringDrain).toBe(false)
    expect(timeline).toEqual(['consumer read: open', 'provider closed'])
  })

  it.each([false, true])('tracks same-name services in separate isolation realms (root shutdown: %s)', async (rootShutdown) => {
    const root = new Context()
    const gate = Promise.withResolvers<void>()
    const first = Symbol('first')
    const second = Symbol('second')
    const closed = vi.fn()
    const read = vi.fn()
    const provider = root.use((ctx) => {
      ctx.isolate('foo', first).provide('foo', { read })
      ctx.isolate('foo', second).provide('foo', {})
      return closed
    })
    await provider
    let draining = false
    const consumer = root.isolate('foo', first).inject(['foo'], ctx => async () => {
      draining = true
      await gate.promise
      ctx.foo.read()
    })
    await consumer
    const task = rootShutdown ? root.fiber.dispose() : provider.dispose()
    await setImmediate()
    const closedDuringDrain = closed.mock.calls.length
    const notified = draining
    gate.resolve()
    await consumer.dispose()
    await task
    expect(closedDuringDrain).toBe(0)
    expect(notified).toBe(true)
    expect(read).toHaveBeenCalledOnce()
    expect(closed).toHaveBeenCalledOnce()
    await root.fiber.dispose()
  })

  it('withdraws only the old binding without waiting for the next load', async () => {
    const root = new Context()
    const oldCleanup = Promise.withResolvers<void>()
    const newSetup = Promise.withResolvers<void>()
    const versions: number[] = []
    const provider = root.use(() => {})
    await provider
    const withdraw = provider.ctx.provide('foo', { version: 1 })
    const consumer = root.inject(['foo'], async (ctx) => {
      versions.push(ctx.foo.version)
      if (ctx.foo.version === 2) await newSetup.promise
      return async () => {
        await oldCleanup.promise
        versions.push(ctx.foo.version)
      }
    })
    await consumer
    let withdrawn = false
    const task = Promise.resolve(withdraw()).then(() => withdrawn = true)
    provider.ctx.provide('foo', { version: 2 })
    oldCleanup.resolve()
    await setImmediate()
    const withdrawnBeforeSetup = withdrawn
    const currentVersion = provider.ctx.foo?.version
    newSetup.resolve()
    await task
    await consumer
    expect(withdrawnBeforeSetup).toBe(true)
    expect(currentVersion).toBe(2)
    expect(versions).toEqual([1, 1, 2])
    await root.fiber.dispose()
  })

  it.each([false, true])('waits for current and withdrawn bindings during provider disposal (withdrawn first: %s)', async (withdrawnFirst) => {
    const { root, Provider, gate, timeline, isClosed } = fixture()
    const current = Promise.withResolvers<void>()
    const provider = root.use(Provider)
    await provider
    const withdraw = provider.ctx.provide('bar', {})
    await root.inject(['foo'], ctx => async () => {
      await current.promise
      ctx.foo.read()
    })
    await root.inject(['bar'], () => async () => {
      await gate.promise
      timeline.push('consumer finished')
    })
    const withdrawal = withdraw()
    provider.ctx.provide('bar', {})
    const task = provider.dispose()
    await setImmediate()
    const closedDuringDrain = isClosed()
    const [first, second] = withdrawnFirst ? [gate, current] : [current, gate]
    first.resolve()
    await setImmediate()
    const closedAfterFirst = isClosed()
    second.resolve()
    await Promise.all([withdrawal, task])
    expect(closedDuringDrain).toBe(false)
    expect(closedAfterFirst).toBe(false)
    expect(timeline).toEqual(withdrawnFirst
      ? ['consumer finished', 'consumer read: open', 'provider closed']
      : ['consumer read: open', 'consumer finished', 'provider closed'])
    await root.fiber.dispose()
  })

  it('replaces a binding from the same provider during consumer initialization', async () => {
    const root = new Context()
    const setup = Promise.withResolvers<void>()
    const versions: number[] = []
    const withdraw = root.provide('foo', { version: 1 })
    const consumer = root.inject(['foo'], async (ctx) => {
      versions.push(ctx.foo.version)
      await setup.promise
      return () => { versions.push(-ctx.foo.version) }
    })
    await setImmediate()
    let withdrawn = false
    const task = Promise.resolve(withdraw()).then(() => withdrawn = true)
    root.provide('foo', { version: 2 })
    setup.resolve()
    await consumer
    await setImmediate()
    const withdrawnAfterSetup = withdrawn
    const currentVersion = consumer.ctx.foo.version
    await consumer.dispose()
    await task
    expect(withdrawnAfterSetup).toBe(true)
    expect(currentVersion).toBe(2)
    expect(versions).toEqual([1, -1, 2, -2])
    await root.fiber.dispose()
  })
})
