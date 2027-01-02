import { Context, FiberError, FiberState, Service, UpdateSupersededError } from '../src/index.ts'
import { expect, describe, it, vi } from 'vitest'
import { mock } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { captureErrors, schema, sleep } from './utils.ts'

describe('Fiber errors', () => {
  it('distinguishes lifecycle and update errors', () => {
    const lifecycle = new FiberError('DISPOSED')
    const superseded = new UpdateSupersededError()
    expect(FiberError.is(lifecycle)).toBe(true)
    expect(FiberError.is(superseded)).toBe(false)
    expect(UpdateSupersededError.is(superseded)).toBe(true)
    expect(UpdateSupersededError.is(lifecycle)).toBe(false)
  })
})

describe('Fiber: failures', () => {
  it('reverts effects registered before a component throws', async () => {
    const root = new Context()
    const dispose = mock.fn()
    const errors = captureErrors(root)
    const apply = mock.fn((ctx: Context, config: { foo?: boolean } | undefined) => {
      ctx.effect(() => dispose)
      if (!config?.foo) throw new Error('component error')
    })

    const fiber1 = root.use(apply)
    const fiber2 = root.use(apply, { foo: true })
    await sleep()
    expect(fiber1.state).to.equal(FiberState.FAILED)
    expect(fiber2.state).to.equal(FiberState.ACTIVE)
    expect(errors.map(e => e.error.message)).to.deep.equal(['component error'])

    expect(dispose.mock.calls).to.have.length(1)
  })

  // any value may be thrown, and the fiber fails on each of them
  const thrown = [undefined, null, 0, '', 'plain', { code: 1 }, Symbol('thrown'), Object.create(null)]

  it.each(thrown)('fails with the value thrown by a component (%s)', async (value) => {
    const root = new Context()
    const errors = captureErrors(root)
    const fiber = root.plugin(() => { throw value })
    const error = await fiber.then(() => expect.unreachable(), reason => reason)

    expect(error).to.equal(value)
    expect(fiber.state).to.equal(FiberState.FAILED)
    expect(errors).to.have.length(1)
    expect(errors[0].error).to.equal(value)
  })

  it.each(thrown)('fails with the value thrown by an update listener (%s)', async (value) => {
    const root = new Context()
    const errors = captureErrors(root)
    const fiber = root.plugin((ctx) => {
      ctx.fiber.on('update', () => { throw value })
    })
    await fiber
    await fiber.update({})
    const error = await fiber.then(() => expect.unreachable(), reason => reason)

    expect(error).to.equal(value)
    expect(fiber.state).to.equal(FiberState.FAILED)
    expect(errors).to.have.length(1)
    expect(errors[0].error).to.equal(value)
  })
})

describe('Fiber: function components', () => {
  it('resolves without an instance when a function returns nothing', async () => {
    const root = new Context()
    const fiber = root.use(function () {})
    expect(await fiber).toBeUndefined()
    expect(fiber.snapshot).toMatchObject({ state: FiberState.ACTIVE, value: undefined })
  })

  it('rejects a primitive returned by a function as an invalid effect', async () => {
    const root = new Context()
    captureErrors(root)
    const fiber = root.use(function () { return 42 })
    await expect(fiber).rejects.toThrow('Invalid effect')
    expect(fiber.state).toBe(FiberState.FAILED)
  })

  it('reverts the effect returned by a function declaration', async () => {
    const root = new Context()
    const dispose = vi.fn()
    function plugin() {
      return dispose
    }

    const fiber = root.use(plugin)
    await fiber
    expect(dispose).not.toHaveBeenCalled()
    await fiber.dispose()
    expect(dispose).toHaveBeenCalledTimes(1)
  })
})

describe('fiber.dispose()', () => {
  it('reports a cleanup error without rejecting disposal', async () => {
    const root = new Context()
    const errors = captureErrors(root)
    const dispose = mock.fn(() => {
      throw new Error('test')
    })
    const component = (ctx: Context) => {
      return dispose
    }

    const fiber = root.use(component)
    await fiber
    expect(dispose.mock.calls).to.have.length(0)
    await expect(fiber.dispose()).resolves.toBeUndefined()
    await sleep()
    expect(dispose.mock.calls).to.have.length(1)
    expect(errors.map(e => e.error.message)).to.deep.equal(['test'])
  })

  it.each(['sync', 'async'])('completes the unload when the dispose option fails (%s)', async (mode) => {
    const root = new Context()
    const errors = captureErrors(root)
    const fiber = root.use(() => {}, {}, {
      dispose() {
        if (mode === 'sync') throw new Error('dispose')
        return Promise.reject(new Error('dispose'))
      },
    })
    await fiber
    await expect(fiber.dispose()).resolves.toBeUndefined()
    await sleep()
    expect(fiber.state).to.equal(FiberState.DISPOSED)
    expect(errors.map(e => e.error.message)).to.deep.equal(['dispose'])
  })

  it('settles a pending fiber to DISPOSED on dispose', async () => {
    const root = new Context()
    const fiber = root.inject(['never-provided'], () => {})
    const transitions: [FiberState, FiberState][] = []
    const off = root[Context.events].on('internal/status', (current, oldState) => {
      if (current === fiber) {
        transitions.push([oldState, current.state])
      }
    })

    try {
      expect(fiber.state).to.equal(FiberState.PENDING)

      await fiber.dispose()

      expect(fiber.inertia).to.equal(undefined)
      expect(fiber.state).to.equal(FiberState.DISPOSED)
      expect(transitions).to.deep.equal([
        [FiberState.PENDING, FiberState.DISPOSED],
      ])
    } finally {
      off()
    }
  })

  it('settles a failed fiber to DISPOSED on dispose', async () => {
    const root = new Context()

    const fiber = root.use(() => {
      throw new Error('boom')
    })
    const transitions: [FiberState, FiberState][] = []

    await expect(fiber).rejects.toThrow('boom')
    expect(fiber.state).to.equal(FiberState.FAILED)

    const off = root[Context.events].on('internal/status', (current, oldState) => {
      if (current === fiber) {
        transitions.push([oldState, current.state])
      }
    })

    try {
      await fiber.dispose()

      expect(fiber.inertia).to.equal(undefined)
      expect(fiber.state).to.equal(FiberState.DISPOSED)
      expect(transitions).to.deep.equal([
        [FiberState.FAILED, FiberState.DISPOSED],
      ])
    } finally {
      off()
    }
  })

  it('settles a fiber disposed while its failure unloads', async () => {
    const root = new Context()
    const release = Promise.withResolvers<void>()
    const fiber = root.use(async (ctx) => {
      ctx.effect(() => () => release.promise)
      throw new Error('boom')
    })
    await new Promise<void>(resolve => setTimeout(resolve))
    expect(fiber.state).to.equal(FiberState.UNLOADING)

    // waits for the unload that the failure started
    const settled = fiber.settle()
    const disposed = fiber.dispose()
    release.resolve()
    await disposed
    expect(fiber.state).to.equal(FiberState.DISPOSED)
    expect(await settled).toEqual({ state: FiberState.DISPOSED })
  })

  it('allows a component to dispose itself during its initial execution', async () => {
    const cleanup = mock.fn()
    const fiber = new Context().use((ctx) => {
      ctx.fiber.dispose()
      return cleanup
    })
    expect(fiber.state).toBe(FiberState.UNLOADING)
    expect((await fiber.settle()).state).toBe(FiberState.DISPOSED)
    expect(cleanup.mock.calls).toHaveLength(1)
  })

  it('keeps the active dispose sequence stable', async () => {
    const root = new Context()
    const fiber = root.use(() => {})
    await fiber

    const transitions: [FiberState, FiberState][] = []
    const off = root[Context.events].on('internal/status', (current, oldState) => {
      if (current === fiber) {
        transitions.push([oldState, current.state])
      }
    })

    try {
      await fiber.dispose()

      expect(fiber.inertia).to.equal(undefined)
      expect(fiber.state).to.equal(FiberState.DISPOSED)
      expect(transitions).to.deep.equal([
        [FiberState.ACTIVE, FiberState.UNLOADING],
        [FiberState.UNLOADING, FiberState.DISPOSED],
      ])
    } finally {
      off()
    }
  })
})

describe('fiber.restart()', () => {
  it('reloads an active fiber', async () => {
    const root = new Context()
    const callback = mock.fn()
    const fiber = root.use(callback)

    await fiber
    fiber.restart()
    await fiber

    expect(callback.mock.calls).to.have.length(2)
    expect(fiber.state).to.equal(FiberState.ACTIVE)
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
    const settled = fiber.then()
    release.resolve()
    await settled

    expect(events).to.deep.equal(['load 1', 'dispose 1', 'load 2'])
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    await root.fiber.dispose()
  })

  it('throws DISPOSED when restarting a disposed fiber', async () => {
    const root = new Context()
    const fiber = root.use(() => {})
    await fiber
    await fiber.dispose()

    expect(() => fiber.restart()).to.throw(FiberError).with.property('code', 'DISPOSED')
  })

  it('restarts a failed fiber when dependencies are satisfied', async () => {
    const root = new Context()
    let shouldFail = true
    const callback = mock.fn(() => {
      if (shouldFail) throw new Error('boom')
    })
    const fiber = root.use(callback)
    await expect(fiber).rejects.toThrow('boom')
    expect(fiber.state).to.equal(FiberState.FAILED)

    shouldFail = false
    fiber.restart()
    await fiber
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    expect(callback.mock.calls).to.have.length(2)
  })

  it('moves a failed fiber to PENDING on restart when dependencies are missing', async () => {
    const root = new Context()
    let shouldFail = true
    const callback = mock.fn(() => {
      if (shouldFail) throw new Error('boom')
    })
    const provider = root.provide(['dep'], (ctx) => { ctx.dep = 1 })
    await provider
    const fiber = root.inject(['dep'], callback)
    await expect(fiber).rejects.toThrow('boom')
    expect(fiber.state).to.equal(FiberState.FAILED)

    await provider.dispose()
    shouldFail = false
    fiber.restart()
    expect(fiber.state).to.equal(FiberState.PENDING)
    expect(callback.mock.calls).to.have.length(1)

    await root.provide(['dep'], (ctx) => { ctx.dep = 2 })
    await fiber
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    expect(callback.mock.calls).to.have.length(2)
  })

  it('restarts a fiber unloading after failure', async () => {
    const root = new Context()
    const release = Promise.withResolvers<void>()
    let shouldFail = true
    const callback = mock.fn(async (ctx: Context) => {
      if (!shouldFail) return
      ctx.effect(() => () => release.promise)
      throw new Error('boom')
    })
    const fiber = root.use(callback)
    await sleep()
    expect(fiber.state).to.equal(FiberState.UNLOADING)

    shouldFail = false
    fiber.restart()
    release.resolve()
    await fiber
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    expect(callback.mock.calls).to.have.length(2)
  })
})

describe('Fiber: lifecycle states', () => {
  it('exposes inertia during synchronous loads and updates without delaying settlement', async () => {
    const phases: [FiberState, Promise<void> | undefined][] = []
    const fiber = new Context().use((ctx) => {
      phases.push([ctx.fiber.state, ctx.fiber.inertia])
      ctx.fiber.on('update', () => {
        phases.push([ctx.fiber.state, ctx.fiber.inertia])
      })
    })
    expect(fiber.state).toBe(FiberState.ACTIVE)
    expect(fiber.inertia).toBeUndefined()
    const update = fiber.update({})
    expect(fiber.state).toBe(FiberState.ACTIVE)
    expect(fiber.inertia).toBeUndefined()
    expect(phases).toEqual([
      [FiberState.LOADING, expect.any(Promise)],
      [FiberState.UPDATING, expect.any(Promise)],
    ])
    await Promise.all([update, phases[0][1], phases[1][1]])
  })

  it('reports isLive and isReady across lifecycle states and disposal during UPDATING', async () => {
    const root = new Context()
    const loadGate = Promise.withResolvers<void>()
    const updateStarted = Promise.withResolvers<void>()
    const updateGate = Promise.withResolvers<void>()
    const unloadGate = Promise.withResolvers<void>()

    const pending = root.inject(['never-provided'], () => {})
    expect(pending.state).to.equal(FiberState.PENDING)
    expect(pending.isLive).to.equal(false)
    expect(pending.isReady).to.equal(false)

    const fiber = root.use({
      provide: ['svc'],
      async apply(ctx) {
        ctx.svc = { value: 1 }
        ctx.fiber.on('update', async () => {
          updateStarted.resolve()
          await updateGate.promise
        })
        await loadGate.promise
        return () => unloadGate.promise
      },
    }, undefined, { async config() {} })
    expect(fiber.snapshot).toEqual({ state: FiberState.VALIDATING, inertia: fiber.inertia })
    expect(fiber.isLive).toBe(false)
    expect(fiber.isReady).toBe(false)
    await fiber.inertia
    expect(fiber.state).to.equal(FiberState.LOADING)
    expect(fiber.isLive).to.equal(true)
    expect(fiber.isReady).to.equal(false)

    loadGate.resolve()
    await fiber
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    expect(fiber.isLive).to.equal(true)
    expect(fiber.isReady).to.equal(true)

    const consumerDisposed = mock.fn()
    const consumer = root.inject(['svc', 'other'], () => consumerDisposed)
    expect(consumer.state).to.equal(FiberState.PENDING)

    const updating = fiber.update({})
    const validation = fiber.inertia
    expect(fiber.state).toBe(FiberState.UPDATING)
    expect(fiber.isLive).toBe(true)
    expect(fiber.isReady).toBe(true)
    expect(root.get('svc')).toEqual({ value: 1 })
    await updateStarted.promise
    expect(fiber.inertia).not.toBe(validation)
    expect(fiber.state).to.equal(FiberState.UPDATING)
    expect(fiber.isLive).to.equal(true)
    expect(fiber.isReady).to.equal(true)
    expect(root.get('svc')).to.deep.equal({ value: 1 })

    expect(fiber.isDisposed).to.equal(false)
    const disposing = fiber.dispose()
    expect(root[Context.components].has(fiber.component)).to.equal(false)
    expect(fiber.state).to.equal(FiberState.UPDATING)
    expect(fiber.isDisposed).to.equal(true)
    expect(fiber.isLive).to.equal(true)
    expect(fiber.isReady).to.equal(true)
    expect(root.get('svc')).to.deep.equal({ value: 1 })

    await root.provide(['other'], (ctx) => { ctx.other = 1 })
    await consumer
    expect(consumer.state).to.equal(FiberState.ACTIVE)

    updateGate.resolve()
    await updating
    await sleep()
    expect(fiber.state).to.equal(FiberState.UNLOADING)
    expect(fiber.isLive).to.equal(false)
    expect(fiber.isReady).to.equal(false)
    expect(root.get('svc')).to.equal(undefined)
    expect(root.inject(['svc'], () => {}).state).to.equal(FiberState.PENDING)

    unloadGate.resolve()
    await disposing
    expect(fiber.state).to.equal(FiberState.DISPOSED)
    expect(fiber.isDisposed).to.equal(true)
    expect(fiber.isLive).to.equal(false)
    expect(fiber.isReady).to.equal(false)
    expect(consumerDisposed.mock.calls).to.have.length(1)
    expect(consumer.state).to.equal(FiberState.PENDING)
    await root.fiber.dispose()
  })

  it('rejects effect registration outside live states without side effects', async () => {
    const root = new Context()
    const expectNotLive = (ctx: Context) => {
      const child = mock.fn()
      const fiberEvents = mock.fn()
      const off = root[Context.events].on('internal/fiber', fiberEvents)
      try {
        expect(() => ctx.fiber.assertLive()).to.throw(FiberError).with.property('code', 'NOT_LIVE')
        expect(() => ctx.effect(() => () => {})).to.throw(FiberError).with.property('code', 'NOT_LIVE')
        expect(() => ctx.use(child)).to.throw(FiberError).with.property('code', 'NOT_LIVE')
        expect(root[Context.components].has(child)).to.equal(false)
        expect(fiberEvents.mock.calls).to.have.length(0)
      } finally {
        off()
      }
    }

    // PENDING
    const pending = root.inject(['never-provided'], () => {})
    expect(pending.state).to.equal(FiberState.PENDING)
    expectNotLive(pending.ctx)

    // FAILED
    const failed = root.use(() => { throw new Error('boom') })
    await expect(failed).rejects.toThrow('boom')
    expect(failed.state).to.equal(FiberState.FAILED)
    expectNotLive(failed.ctx)

    // UNLOADING during restart
    const unloadGate = Promise.withResolvers<void>()
    const reloading = root.use(() => () => unloadGate.promise)
    await reloading
    const { id } = reloading
    reloading.restart()
    expect(root[Context.components].get(reloading.component)?.has(reloading)).to.equal(true)
    expect(reloading.state).to.equal(FiberState.UNLOADING)
    expectNotLive(reloading.ctx)
    unloadGate.resolve()
    await reloading
    expect(reloading.state).to.equal(FiberState.ACTIVE)
    expect(reloading.id).to.equal(id)

    // VALIDATING and DISPOSED
    const validating = root.use({ Config: schema(async value => ({ value })), apply() {} })
    expectNotLive(validating.ctx)
    await validating.dispose()
    expectNotLive(validating.ctx)
    await root.fiber.dispose()
  })

  it('accepts effects and tasks after disposal starts during LOADING', async () => {
    const root = new Context()
    const loadGate = Promise.withResolvers<void>()
    const fiber = root.use(async () => { await loadGate.promise })
    const { id, signal } = fiber
    const disposing = fiber.dispose()
    expect(root[Context.components].has(fiber.component)).toBe(false)
    expect(fiber.id).toBe(id)
    expect(fiber.state).toBe(FiberState.LOADING)
    expect(fiber.isDisposed).toBe(true)
    expect(fiber.isLive).toBe(true)
    expect(fiber.signal).toBe(signal)
    expect(signal.aborted).toBe(true)

    const timeline: string[] = []
    fiber.effect(() => () => timeline.push('revert'))
    const taskGate = Promise.withResolvers<void>()
    fiber.task(async () => {
      await taskGate.promise
      timeline.push('task')
    })
    loadGate.resolve()
    await sleep()
    expect(timeline).toEqual([])
    taskGate.resolve()
    await disposing
    expect(timeline).toEqual(['task', 'revert'])
    expect(fiber.state).toBe(FiberState.DISPOSED)
    await root.fiber.dispose()
  })
})

describe('Fiber: registration', () => {
  it('calls create once after registration and before validation even with missing dependencies', async () => {
    const root = new Context()
    const events: string[] = []
    const component = { inject: ['foo'], apply() { events.push('apply') } }
    const fiber = root.use(component, undefined, {
      create() {
        if (root[Context.components].get(component)?.has(this)) events.push('create')
      },
      config(raw, validate) {
        events.push('validate')
        return validate(raw)
      },
    })
    expect(events).toEqual(['create', 'validate'])
    root.provide(['foo'], () => {})
    fiber.restart()
    await fiber
    expect(events).toEqual(['create', 'validate', 'apply', 'apply'])
    await root.fiber.dispose()
  })

  it('emits internal/fiber after registry membership changes and before status transitions', async () => {
    const root = new Context()
    const events: (
      | ['fiber', boolean, boolean, FiberState]
      | ['status', FiberState, FiberState]
    )[] = []
    const component = () => {}

    root[Context.events].on('internal/fiber', (fiber) => {
      if (fiber.component !== component) return
      const inRegistry = root[Context.components].has(component)
      const inFibers = root[Context.components].get(component)?.has(fiber) ?? false
      events.push(['fiber', inRegistry, inFibers, fiber.state])
    })
    root[Context.events].on('internal/status', (fiber, oldState) => {
      if (fiber.component !== component) return
      events.push(['status', oldState, fiber.state])
    })

    const fiber = root.use(component)
    await fiber
    await fiber.dispose()

    expect(events).to.deep.equal([
      ['fiber', true, true, FiberState.PENDING],
      ['status', FiberState.PENDING, FiberState.LOADING],
      ['status', FiberState.LOADING, FiberState.ACTIVE],
      ['fiber', false, false, FiberState.ACTIVE],
      ['status', FiberState.ACTIVE, FiberState.UNLOADING],
      ['status', FiberState.UNLOADING, FiberState.DISPOSED],
    ])
  })

  it('reports errors from internal/fiber listeners without interrupting registration or disposal', async () => {
    const root = new Context()
    const errors = captureErrors(root)
    const disposed = mock.fn()
    const component = () => disposed

    root[Context.events].on('internal/fiber', (fiber) => {
      if (fiber.component !== component) return
      throw new Error(root[Context.components].get(component)?.has(fiber) ? 'add boom' : 'remove boom')
    })

    const fiber = root.use(component)
    await fiber
    expect(fiber.state).to.equal(FiberState.ACTIVE)

    await fiber.dispose()
    expect(fiber.state).to.equal(FiberState.DISPOSED)
    expect(disposed.mock.calls).to.have.length(1)
    expect(root[Context.components].has(component)).to.equal(false)
    expect(errors.map(e => ({ fiber: e.fiber, message: e.error.message }))).to.deep.equal([
      { fiber: root.fiber, message: 'add boom' },
      { fiber: root.fiber, message: 'remove boom' },
    ])
  })
})

describe('await fiber', () => {
  class Foo {
    constructor(public ctx: Context, public config: { value: number }) {}
  }

  it('resolves to the instance of an active class component', async () => {
    const root = new Context()
    const instance = await root.use(Foo, { value: 1 })
    expect(instance).toBeInstanceOf(Foo)
    expect(instance.config).to.deep.equal({ value: 1 })
  })

  it('resolves to undefined for a function component', async () => {
    const root = new Context()
    expect(await root.use(() => {})).to.equal(undefined)
    expect(await root.use({ apply: () => {} })).to.equal(undefined)
  })

  it('resolves to the instance of the current execution', async () => {
    const root = new Context()
    const fiber = root.use(Foo, { value: 1 })
    const first = await fiber
    fiber.restart()
    const second = await fiber
    expect(second).toBeInstanceOf(Foo)
    expect(second).to.not.equal(first)
  })

  it('rejects with the missing services for a pending fiber', async () => {
    const root = new Context()
    class Consumer extends Foo {
      static inject = ['foo']
    }
    const pending = root.use(Consumer, { value: 1 })
    expect(await pending.settle()).toEqual({ state: FiberState.PENDING, inject: ['foo'], provide: [] })
    const error = await pending.then(undefined, reason => reason)
    expect(FiberError.is(error)).toBe(true)
    expect(error).toMatchObject({ code: 'PENDING', inject: ['foo'], provide: [], message: 'fiber is pending: missing foo' })
  })

  it('rejects for a disposed fiber', async () => {
    const root = new Context()
    const disposed = root.use(Foo, { value: 1 })
    await disposed
    await disposed.dispose()
    expect(await disposed.settle()).toEqual({ state: FiberState.DISPOSED })
    await expect(disposed).rejects.toMatchObject({ code: 'DISPOSED' })
  })
})

describe('fiber.then()', () => {
  // a component whose instance is a thenable that rejects
  class Thenable {
    then(_: unknown, onRejected?: (reason: unknown) => unknown) {
      return Promise.reject(new Error('adopted')).then(undefined, onRejected)
    }
  }

  it('passes the instance as is to onFulfilled', async () => {
    const root = new Context()
    const fiber = root.use(Thenable)
    expect(await fiber.settle()).toEqual({ state: FiberState.ACTIVE, value: expect.any(Thenable) })
    const onRejected = vi.fn()
    const instance = await fiber.then(value => ({ value }), onRejected)
    expect(instance.value).toBeInstanceOf(Thenable)
    expect(onRejected).not.toHaveBeenCalled()
  })

  it('adopts the instance where it resolves a promise', async () => {
    const root = new Context()
    const fiber = root.use(Thenable)
    await expect(fiber).rejects.toThrow('adopted')
    await expect(fiber.then()).rejects.toThrow('adopted')
    expect(fiber.state).to.equal(FiberState.ACTIVE)
  })
})

describe('Fiber: service changes', () => {
  it.each(['loading', 'unloading'])('reloads after cleanup when a replacement provider is requested during %s', async (phase) => {
    const root = new Context()
    const provider = root.provide(['foo'], (ctx) => { ctx.foo = 1 })
    await provider
    const loaded = Promise.withResolvers<void>()
    const cleaned = Promise.withResolvers<void>()
    const values: number[] = []
    const fiber = root.inject(['foo'], async (ctx) => {
      values.push(ctx.foo)
      await loaded.promise
      return () => cleaned.promise
    })
    await setImmediate()
    expect(fiber.state).to.equal(FiberState.LOADING)
    const disposal = provider.dispose()
    const replace = () => root.provide(['foo'], (ctx) => { ctx.foo = 2 })
    let replacement = phase === 'loading' ? replace() : undefined
    expect(fiber.state).to.equal(FiberState.LOADING)

    loaded.resolve()
    await setImmediate()
    expect(fiber.state).to.equal(FiberState.UNLOADING)
    replacement ??= replace()
    await setImmediate()
    expect(fiber.state).to.equal(FiberState.UNLOADING)
    expect(values).to.deep.equal([1])

    cleaned.resolve()
    await disposal
    await replacement
    await fiber
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    expect(values).to.deep.equal([1, 2])
  })

  it('does not acquire a staged service while its withdrawal is queued', async () => {
    const root = new Context()
    const bar = root.provide(['bar'], ctx => { ctx.bar = 2 })
    root.inject(['foo'], () => { bar.dispose() })
    const apply = vi.fn()
    root.inject(['bar', 'foo'], apply)
    root.provide(['foo'], ctx => { ctx.foo = 1 })
    expect(bar.isReady).toBe(false)
    expect(apply).not.toHaveBeenCalled()
    await root.fiber.dispose()
  })

  it('skips ACTIVE when a committed dependency starts unloading during apply', async () => {
    const root = new Context()
    const bar = root.provide(['bar'], () => {})
    const consumer = root.inject(['foo', 'bar'], () => { bar.dispose() })
    const states: FiberState[] = []
    root[Context.events].on('internal/status', (fiber) => {
      if (fiber === consumer) states.push(fiber.state)
    })
    root.provide(['foo'], () => {})
    expect(states).toEqual([FiberState.LOADING, FiberState.UNLOADING])
    await root.fiber.dispose()
  })

  it.each(['loading', 'active'])('skips the update chain of a %s consumer while withdrawal is queued', async (state) => {
    const root = new Context()
    const bar = root.provide(['bar'], () => {})
    const listener = vi.fn(async () => {})
    let update!: Promise<void>
    const consumer = root.inject(state === 'loading' ? ['foo', 'bar'] : ['bar'], (ctx) => {
      ctx.fiber.on('update', listener)
      if (state === 'loading') {
        bar.dispose()
        update = ctx.fiber.update(1)
      }
    })
    if (state === 'active') {
      root.inject(['foo'], () => {
        bar.dispose()
        update = consumer.update(1)
      })
    }
    root.provide(['foo'], () => {})
    expect(consumer.state).toBe(FiberState.UNLOADING)
    expect(listener).not.toHaveBeenCalled()
    await update
    expect(consumer.config).toBe(1)
    expect(consumer.state).toBe(FiberState.PENDING)
    await root.fiber.dispose()
  })

  it('finishes the same load when a held service recovers before commit', async () => {
    const root = new Context()
    let available = true
    await root.use(class extends Service.define({ provide: 'foo' }) {
      [Service.resolve]() { return available ? [] : undefined }
    })
    const started = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const steps: string[] = []
    const fiber = root.inject(['foo'], async function* () {
      steps.push('start')
      started.resolve()
      await gate.promise
      yield () => {}
      steps.push('finish')
    })
    await started.promise
    const signal = fiber.signal
    available = false
    root[Context.services].notify(['foo'], { inject: () => true })
    available = true
    root[Context.services].notify(['foo'], { inject: () => true })
    gate.resolve()
    await fiber
    expect(signal.aborted).toBe(false)
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    expect(steps).to.deep.equal(['start', 'finish'])
  })

  it('finishes the iterator before unloading when a service stays unavailable', async () => {
    const root = new Context()
    const provider = root.provide(['foo'], (ctx) => { ctx.foo = 1 })
    await provider
    const started = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const steps: string[] = []
    const fiber = root.inject(['foo'], async function* () {
      started.resolve()
      await gate.promise
      yield () => { steps.push('cleanup') }
      steps.push('finish')
    })
    await started.promise
    const signal = fiber.signal
    signal.addEventListener('abort', () => { steps.push('aborted') })
    const disposal = provider.dispose()
    expect(signal.aborted).toBe(false)
    gate.resolve()
    await disposal
    await fiber.settle()
    expect(signal.aborted).toBe(true)
    expect(fiber.state).to.equal(FiberState.PENDING)
    expect(steps).to.deep.equal(['finish', 'aborted', 'cleanup'])
  })

  it('returns an active consumer to PENDING when its provider is disposed', async () => {
    const root = new Context()
    const provider = root.provide(['foo'], (ctx) => { ctx.foo = 1 })
    await provider
    const gate = Promise.withResolvers<void>()
    const fiber = root.inject(['foo'], () => () => gate.promise)
    await fiber
    expect(fiber.state).to.equal(FiberState.ACTIVE)

    const disposal = provider.dispose()
    await setImmediate()
    expect(fiber.state).to.equal(FiberState.UNLOADING)
    gate.resolve()
    await disposal
    expect(fiber.snapshot).to.deep.equal({ state: FiberState.PENDING, inject: ['foo'], provide: [] })
  })

  it('does not retry a failed load when a service is replaced', async () => {
    const root = new Context()
    const apply = mock.fn(() => { throw new Error('boom') })
    const provider = root.provide(['foo'], (ctx) => { ctx.foo = 1 })
    await provider
    const fiber = root.inject(['foo'], apply)
    await fiber.settle()
    expect(fiber.state).to.equal(FiberState.FAILED)
    await provider.dispose()
    await root.provide(['foo'], (ctx) => { ctx.foo = 2 })
    await fiber.settle()
    expect(apply.mock.calls).to.have.length(1)
    expect(fiber.state).to.equal(FiberState.FAILED)
  })

  it('loads the latest config when the provider reloads', async () => {
    const applied: [number, string][] = []

    class Provider extends Service {
      value: number

      constructor(ctx: Context, config: { value: number }) {
        super(ctx, 'provider')
        this.value = config.value
      }
    }

    const Consumer = {
      inject: ['provider'],
      apply(ctx: Context, config: { mode: string }) {
        applied.push([(ctx as any).provider.value, config.mode])
      },
    }

    const root = new Context()
    const provider = root.use(Provider, { value: 1 })
    const consumer = root.use(Consumer, { mode: 'old' })

    await provider
    await consumer

    await Promise.all([provider.update({ value: 2 }), consumer.update({ mode: 'new' })])
    await provider
    await consumer

    expect(applied).to.deep.equal([
      [1, 'old'],
      [2, 'new'],
    ])
    expect(consumer.state).to.equal(FiberState.ACTIVE)
  })
})

describe('fiber.setInject()', () => {
  it('loads a pending fiber when its missing requirement is removed', async () => {
    const root = new Context()
    const fiber = root.inject(['missing'], () => {})
    expect(fiber.state).to.equal(FiberState.PENDING)
    fiber.setInject([])
    await fiber
    expect(fiber.state).to.equal(FiberState.ACTIVE)
  })

  it('releases removed services without reloading', async () => {
    const root = new Context()
    const provider = root.provide(['a'], (ctx) => { ctx.a = 1 })
    await provider
    await root.provide(['b'], (ctx) => { ctx.b = 2 })
    const apply = vi.fn()
    const fiber = root.use({ inject: ['a', 'b'], apply })
    await fiber
    const ctx = fiber.ctx as any

    fiber.setInject(['b'])
    expect(ctx.b).to.equal(2)
    expect(() => ctx.a).to.throw(/without inject/)
    await provider.dispose()
    await fiber
    expect(apply).toHaveBeenCalledTimes(1)
  })

  it('unloads before acquiring an available service from its own child', async () => {
    const root = new Context()
    const fiber = root.use(async (ctx: Context) => {
      await ctx.provide(['b'], (child) => { child.b = 2 })
    })
    await fiber
    fiber.setInject(['b'])
    await fiber.settle()
    expect(fiber.snapshot).to.deep.equal({ state: FiberState.PENDING, inject: ['b'], provide: [] })
  })

  it('resumes when a newly declared service becomes available', async () => {
    const root = new Context()
    await root.provide(['a'], (ctx) => { ctx.a = {} })
    const apply = vi.fn()
    const fiber = root.use({ inject: ['a'], apply })
    await fiber

    fiber.setInject(['a', 'b'])
    await fiber.settle()
    expect(fiber.snapshot).to.deep.equal({ state: FiberState.PENDING, inject: ['b'], provide: [] })

    await root.provide(['b'], (ctx) => { ctx.b = {} })
    await fiber
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    expect(apply).toHaveBeenCalledTimes(2)
  })

  it('re-resolves the services of all names', async () => {
    const root = new Context()
    let available = true
    await root.use(class extends Service.define({ provide: 'a' }) {
      [Service.resolve]() { return available ? [] : undefined }
    })
    const fiber = root.use({ inject: ['a'], apply() {} })
    await fiber

    available = false
    fiber.setInject({ a: { foo: 1 } })
    await fiber.settle()
    expect(fiber.snapshot).to.deep.equal({ state: FiberState.PENDING, inject: ['a'], provide: [] })
  })

  it.each([false, true])('reloads only if an addition survives until the load commits (keep: %s)', async (keep) => {
    const root = new Context()
    const gate = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    let loads = 0
    const fiber = root.use(async () => {
      loads++
      started.resolve()
      await gate.promise
    })
    await started.promise
    fiber.setInject(['b'])
    await root.provide(['b'], (ctx) => { ctx.b = 2 })
    expect(() => (fiber.ctx as any).b).to.throw(/without inject/)
    if (!keep) fiber.setInject([])
    gate.resolve()
    await fiber
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    if (keep) expect((fiber.ctx as any).b).to.equal(2)
    expect(loads).to.equal(keep ? 2 : 1)
  })

  it.each(['before', 'after'])('keeps the execution when setInject removes a service %s withdrawal during an update', async (order) => {
    const root = new Context()
    const provider = root.provide(['a'], (ctx) => { ctx.a = 1 })
    await provider
    const gate = Promise.withResolvers<void>()
    let loads = 0
    const fiber = root.use({
      inject: ['a'],
      apply(ctx) {
        loads++
        ctx.fiber.on('update', () => gate.promise)
      },
    })
    await fiber
    await fiber.update({})
    if (order === 'before') fiber.setInject([])
    let disposed = false
    const disposal = provider.dispose().then(() => { disposed = true })
    if (order === 'after') fiber.setInject([])
    await setImmediate()
    expect(disposed).toBe(false)
    expect((fiber.ctx as any).a).to.equal(1)
    gate.resolve()
    await fiber
    await disposal
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    expect(loads).to.equal(1)
  })

  it('keeps the execution when a removed name is restored with the same binding before commit', async () => {
    const root = new Context()
    await root.provide(['a'], (ctx) => { ctx.a = 1 })
    await root.provide(['b'], (ctx) => { ctx.b = 2 })
    const gate = Promise.withResolvers<void>()
    const fiber = root.inject(['a', 'b'], (ctx) => {
      ctx.fiber.on('update', () => gate.promise)
    })
    await fiber
    const signal = fiber.signal
    await fiber.update({})
    fiber.setInject(['b'])
    fiber.setInject(['b', 'a'])
    gate.resolve()
    await fiber
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    expect(signal.aborted).toBe(false)
  })

  it('reloads if a removed name is restored while its provider is unloading', async () => {
    const root = new Context()
    const provider = root.provide(['a'], (ctx) => { ctx.a = 1 })
    await provider
    const gate = Promise.withResolvers<void>()
    const values: number[] = []
    const fiber = root.use({
      inject: ['a'],
      apply(ctx) {
        values.push((ctx as any).a)
        ctx.fiber.on('update', () => gate.promise)
      },
    })
    await fiber
    await fiber.update({})
    fiber.setInject([])
    const disposal = provider.dispose()
    const replacement = root.provide(['a'], (ctx) => { ctx.a = 2 })
    fiber.setInject(['a'])
    gate.resolve()
    await disposal
    await replacement
    await fiber
    expect(values).to.deep.equal([1, 2])
  })

  it('unloads with the previous view if an addition is still missing after an update', async () => {
    const root = new Context()
    await root.provide(['a'], (ctx) => { ctx.a = 1 })
    const gate = Promise.withResolvers<void>()
    const values: number[] = []
    const fiber = root.use({
      inject: ['a'],
      apply(ctx) {
        ctx.fiber.on('update', () => gate.promise)
        return () => { values.push((ctx as any).a) }
      },
    })
    await fiber
    await fiber.update({})
    fiber.setInject(['b'])
    gate.resolve()
    await fiber.settle()
    expect(fiber.snapshot).to.deep.equal({ state: FiberState.PENDING, inject: ['b'], provide: [] })
    expect(values).to.deep.equal([1])
  })

  it('uses the new declaration for the next load without cancelling an unload', async () => {
    const root = new Context()
    const gate = Promise.withResolvers<void>()
    let loads = 0
    const fiber = root.use(() => {
      loads++
      return () => gate.promise
    })
    await fiber
    fiber.restart()
    expect(fiber.state).to.equal(FiberState.UNLOADING)
    fiber.setInject(['b'])
    await setImmediate()
    expect(fiber.state).to.equal(FiberState.UNLOADING)
    gate.resolve()
    await fiber.settle()
    expect(fiber.snapshot).to.deep.equal({ state: FiberState.PENDING, inject: ['b'], provide: [] })
    expect(loads).to.equal(1)

    await root.provide(['b'], (ctx) => { ctx.b = 2 })
    await fiber
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    expect(loads).to.equal(2)
  })

  it('does not recover a failed fiber when the declaration changes', async () => {
    const root = new Context()
    const error = new Error('load failed')
    const fiber = root.use(() => { throw error })
    await fiber.settle()
    fiber.setInject(['missing'])
    expect(fiber.snapshot).to.deep.equal({ state: FiberState.FAILED, reason: error })
  })

  it('throws on a disposed fiber', async () => {
    const root = new Context()
    const fiber = root.use(() => {})
    await fiber.dispose()
    expect(() => fiber.setInject([])).to.throw(FiberError).with.property('code', 'DISPOSED')
  })
})

describe('fiber.snapshot', () => {
  class Foo {
    constructor(public ctx: Context) {}
  }

  it('reports the inertia of a loading fiber', async () => {
    const root = new Context()
    const release = Promise.withResolvers<void>()
    const fiber = root.use(async () => {
      await release.promise
    })
    await new Promise<void>(resolve => setTimeout(resolve))
    expect(fiber.snapshot).to.deep.equal({ state: FiberState.LOADING, inertia: fiber.inertia })
    release.resolve()
    await fiber
    expect(fiber.snapshot).to.deep.equal({ state: FiberState.ACTIVE, value: undefined })
  })

  it('reports the instance and the inertia of an updating fiber', async () => {
    const root = new Context()
    const release = Promise.withResolvers<void>()
    const fiber = root.use(class {
      constructor(public ctx: Context, public config: {}) {
        ctx.fiber.on('update', () => release.promise)
      }
    }, {})
    const instance = await fiber
    await fiber.update({})
    expect(fiber.snapshot).to.deep.equal({ state: FiberState.UPDATING, value: instance, inertia: fiber.inertia })
    release.resolve()
    await fiber
    expect(fiber.snapshot).to.deep.equal({ state: FiberState.ACTIVE, value: instance })
  })

  it('reports the inertia of an unloading fiber', async () => {
    const root = new Context()
    const release = Promise.withResolvers<void>()
    const fiber = root.use((ctx) => {
      ctx.effect(() => () => release.promise)
    })
    await fiber
    const disposing = fiber.dispose()
    await new Promise<void>(resolve => setTimeout(resolve))
    expect(fiber.snapshot).to.deep.equal({ state: FiberState.UNLOADING, inertia: fiber.inertia })
    release.resolve()
    await disposing
    expect(fiber.snapshot).to.deep.equal({ state: FiberState.DISPOSED })
  })

  it('reports the instance of an active fiber', async () => {
    const root = new Context()
    const fiber = root.use(Foo)
    const instance = await fiber
    expect(fiber.snapshot).to.deep.equal({ state: FiberState.ACTIVE, value: instance })
  })

  it('reports the failure of a failed fiber', async () => {
    const root = new Context()
    const error = new Error('boom')
    const fiber = root.use(() => {
      throw error
    })
    expect(await fiber.settle()).toEqual({ state: FiberState.FAILED, reason: error })
    await expect(fiber).rejects.toBe(error)
  })

  it('reports the unavailable services of a pending fiber', async () => {
    const root = new Context()
    const fiber = root.inject(['foo', 'bar'], () => {})
    await fiber.settle()
    expect(fiber.snapshot).to.deep.equal({ state: FiberState.PENDING, inject: ['foo', 'bar'], provide: [] })

    const provider = root.provide(['foo'], (ctx) => { ctx.foo = 1 })
    await provider
    await fiber.settle()
    expect(fiber.snapshot).to.deep.equal({ state: FiberState.PENDING, inject: ['bar'], provide: [] })

    await root.provide(['bar'], (ctx) => { ctx.bar = 1 })
    await fiber
    expect(fiber.snapshot.state).to.equal(FiberState.ACTIVE)

    await provider.dispose()
    await fiber.settle()
    expect(fiber.snapshot).to.deep.equal({ state: FiberState.PENDING, inject: ['foo'], provide: [] })
  })

  it('reports the failure until a failed fiber is disposed', async () => {
    const root = new Context()
    const error = new Error('boom')
    const fiber = root.use(() => {
      throw error
    })
    await expect(fiber).rejects.toBe(error)

    const snapshots: unknown[] = []
    root[Context.events].on('internal/fiber', (current) => {
      if (current === fiber) snapshots.push(fiber.snapshot)
    })
    root[Context.events].on('internal/status', (current) => {
      if (current === fiber) snapshots.push(fiber.snapshot)
    })
    await fiber.dispose()

    expect(snapshots).to.deep.equal([
      { state: FiberState.FAILED, reason: error },
      { state: FiberState.DISPOSED },
    ])
  })
})

describe('fiber.leak()', () => {
  it('leaves a disposer to the fiber that takes it over', async () => {
    const root = new Context()
    const source = root.use(() => {})
    await source
    const target = root.use(() => {})
    await target
    const dispose = mock.fn()
    const child = source.ctx.effect(() => dispose)
    source.leak(child)
    target.ctx.effect(() => child)

    await source.dispose()
    expect(dispose.mock.calls).to.have.length(0)
    await target.dispose()
    expect(dispose.mock.calls).to.have.length(1)
  })

  it('does not leak a disposer of another fiber', async () => {
    const root = new Context()
    const source = root.use(() => {})
    await source
    const other = root.use(() => {})
    await other
    const dispose = mock.fn()
    const child = source.ctx.effect(() => dispose)
    other.leak(child)
    await source.dispose()
    expect(dispose.mock.calls).to.have.length(1)
  })
})
