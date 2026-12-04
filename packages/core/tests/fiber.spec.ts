import { Context, FiberState, Service, ValidationError } from '../src/index.ts'
import { expect, describe, it, vi } from 'vitest'
import { mock } from 'node:test'
import { captureLogs, event, sleep, withTimers } from './utils.ts'

describe('Fiber', () => {
  it('inertia lock 1', withTimers(async (root) => {
    const dispose = root.provide('foo', 1)
    const fiber = root.inject(['foo'], async () => {
      await sleep(1000)
      return () => sleep(1000)
    })
    await vi.advanceTimersByTimeAsync(400) // 400
    expect(fiber.state).to.equal(FiberState.LOADING)
    dispose()
    await vi.advanceTimersByTimeAsync(400) // 800
    expect(fiber.state).to.equal(FiberState.LOADING)
    await vi.advanceTimersByTimeAsync(400) // 1200
    expect(fiber.state).to.equal(FiberState.UNLOADING)
    root.provide('foo', 1)
    await vi.advanceTimersByTimeAsync(1000) // 2200
    expect(fiber.state).to.equal(FiberState.LOADING)
    await vi.advanceTimersByTimeAsync(1000) // 3200
    expect(fiber.state).to.equal(FiberState.ACTIVE)
  }))

  it('inertia lock 2', withTimers(async (root) => {
    const dispose = root.provide('foo', 1)
    const fiber = root.inject(['foo'], async () => {
      await sleep(1000)
      return () => sleep(1000)
    })
    await vi.advanceTimersByTimeAsync(400) // 400
    expect(fiber.state).to.equal(FiberState.LOADING)
    dispose()
    await vi.advanceTimersByTimeAsync(400) // 800
    expect(fiber.state).to.equal(FiberState.LOADING)
    root.provide('foo', 2)
    await vi.advanceTimersByTimeAsync(400) // 1200
    // A new binding from the same provider still supersedes the old load.
    expect(fiber.state).to.equal(FiberState.UNLOADING)
    await vi.advanceTimersByTimeAsync(1000) // 2200
    expect(fiber.state).to.equal(FiberState.LOADING)
    await vi.advanceTimersByTimeAsync(1000) // 3200
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    expect(fiber.ctx.foo).to.equal(2)
  }))

  it('inertia lock 3', withTimers(async (root) => {
    class Foo extends Service {
      constructor(ctx: Context) {
        super(ctx, 'foo')
      }
    }
    const provider = await root.use(Foo)
    const fiber = root.inject(['foo'], async () => {
      await sleep(1000)
      return () => sleep(1000)
    })
    await vi.advanceTimersByTimeAsync(400) // 400
    expect(fiber.state).to.equal(FiberState.LOADING)
    await vi.runAllTimersAsync() // 1000
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    await Promise.all([
      provider.dispose(),
      vi.runAllTimersAsync(), // 2000
    ])
    expect(fiber.state).to.equal(FiberState.PENDING)
  }))

  it('component error', async () => {
    const root = new Context()
    const callback = mock.fn()
    const logs = captureLogs(root)
    const apply = mock.fn((ctx: Context, config: { foo?: boolean } | undefined) => {
      ctx.on(event, callback)
      if (!config?.foo) throw new Error('component error')
    })

    const fiber1 = root.use(apply)
    const fiber2 = root.use(apply, { foo: true })
    await sleep()
    expect(fiber1.state).to.equal(FiberState.FAILED)
    expect(fiber2.state).to.equal(FiberState.ACTIVE)
    // expect(apply.mock.calls).to.have.length(2)
    expect(logs.error.map(m => m.args[0].message)).to.deep.equal(['component error'])

    root.emit(event)
    expect(callback.mock.calls).to.have.length(1)
  })

  it('exposes the error of a failed fiber', async () => {
    const root = new Context()
    ;(root.logger as any).error = mock.fn()
    const fiber = root.plugin(() => {
      throw new Error('boom')
    })
    await sleep()
    expect(fiber.state).to.equal(FiberState.FAILED)
    expect(fiber.error).to.be.instanceOf(Error)
    expect(fiber.error).to.have.property('message', 'boom')
  })

  it('clears the error when a failed fiber recovers', async () => {
    const root = new Context()
    ;(root.logger as any).error = mock.fn()
    const apply = mock.fn(() => {
      throw new Error('boom')
    })
    const fiber = root.plugin(apply)
    await sleep()
    expect(fiber.error).to.be.instanceOf(Error)

    apply.mock.mockImplementationOnce(() => {})
    await fiber.update(undefined)
    expect(fiber.error).to.equal(undefined)
    expect(fiber.state).to.equal(FiberState.ACTIVE)
  })

  it('reports unresolved injected services', async () => {
    const root = new Context()
    const fiber = root.inject(['foo', 'bar'], () => {})
    await sleep()
    expect(fiber.state).to.equal(FiberState.PENDING)
    expect(fiber.missing).to.deep.equal(['foo', 'bar'])

    const disposeFoo = root.provide('foo', 1)
    await sleep()
    expect(fiber.state).to.equal(FiberState.PENDING)
    expect(fiber.missing).to.deep.equal(['bar'])

    root.provide('bar', 2)
    await sleep()
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    expect(fiber.missing).to.deep.equal([])

    await disposeFoo()
    await sleep()
    expect(fiber.state).to.equal(FiberState.PENDING)
    expect(fiber.missing).to.deep.equal(['foo'])
  })

  it('reports no missing services for a disposed fiber', async () => {
    const root = new Context()
    const fiber = root.inject(['foo'], () => {})
    await sleep()
    expect(fiber.missing).to.deep.equal(['foo'])
    await fiber.dispose()
    expect(fiber.missing).to.deep.equal([])
  })

  it('failed fiber does not re-enter on dependency refresh', async () => {
    const root = new Context()
    const apply = mock.fn(() => { throw new Error('boom') })
    const dispose = root.provide('foo', 1)
    const fiber = root.inject(['foo'], apply)
    await sleep()
    expect(fiber.state).to.equal(FiberState.FAILED)
    await dispose()
    root.provide('foo', 2)
    await sleep()
    expect(apply.mock.calls).to.have.length(1)
    expect(fiber.state).to.equal(FiberState.FAILED)
  })

  // any value may be thrown, and the fiber fails on each of them
  const thrown = [undefined, null, 0, '', 'plain', { code: 1 }, Symbol('thrown')]

  it.each(thrown)('fails with the value thrown by a component (%s)', async (value) => {
    const root = new Context()
    const logs = captureLogs(root)
    const fiber = root.plugin(() => { throw value })
    const error = await fiber.settle().then(() => expect.unreachable(), reason => reason)

    expect(error).to.equal(value)
    expect(fiber.state).to.equal(FiberState.FAILED)
    expect(logs.error).to.have.length(1)
    expect(logs.error[0].args[0]).to.be.instanceOf(Error)
  })

  it.each(thrown)('fails with the value thrown by an update listener (%s)', async (value) => {
    const root = new Context()
    const logs = captureLogs(root)
    const fiber = await root.plugin((ctx) => {
      ctx.on('internal/update', () => { throw value })
    })
    await fiber.update({})
    const error = await fiber.settle().then(() => expect.unreachable(), reason => reason)

    expect(error).to.equal(value)
    expect(fiber.state).to.equal(FiberState.FAILED)
    expect(logs.error).to.have.length(1)
    expect(logs.error[0].args[0]).to.be.instanceOf(Error)
  })

  it('update recovers a failed fiber', async () => {
    const root = new Context()
    const apply = mock.fn((): void => { throw new Error('boom') })
    root.provide('foo', 1)
    const fiber = root.inject(['foo'], apply)
    await sleep()
    expect(fiber.state).to.equal(FiberState.FAILED)
    apply.mock.mockImplementationOnce(() => {})
    fiber.update(undefined)
    await fiber.settle()
    expect(apply.mock.calls).to.have.length(2)
    expect(fiber.state).to.equal(FiberState.ACTIVE)
  })

  it('update waits for asynchronous recovery', async () => {
    const root = new Context()
    const { promise, resolve } = Promise.withResolvers<void>()
    const fiber = root.use(async (_ctx: Context, config: { fixed: boolean }) => {
      if (!config.fixed) throw new Error('boom')
      await promise
    }, { fixed: false })
    await expect(fiber.await()).rejects.toThrow('boom')

    const settled = mock.fn()
    fiber.update({ fixed: true })
    const task = fiber.settle().then(settled)
    try {
      await sleep()
      expect(settled.mock.calls).to.have.length(0)
    } finally {
      resolve()
      await task
    }
    expect(fiber.state).to.equal(FiberState.ACTIVE)
  })

  it('update surfaces a failed recovery to its caller', async () => {
    const root = new Context()
    const fiber = root.use((_ctx: Context, config: { message: string }) => {
      throw new Error(config.message)
    }, { message: 'initial failure' })
    await expect(fiber.await()).rejects.toThrow('initial failure')

    fiber.update({ message: 'retry failure' })
    await expect(fiber.settle()).rejects.toThrow('retry failure')
    expect(fiber.state).to.equal(FiberState.FAILED)
  })

  it('update surfaces a failed reload to its caller', async () => {
    const root = new Context()
    const apply = mock.fn(() => {})
    const fiber = root.use(apply)
    await fiber
    apply.mock.mockImplementationOnce(() => {
      throw new Error('boom')
    })
    await fiber.update({})
    await expect(fiber.settle()).rejects.toThrow('boom')
    expect(fiber.state).to.equal(FiberState.FAILED)
  })

  // the fiber reports the failure itself, so a caller that never asks for the
  // result must not be punished with an unhandled rejection
  it('update does not leak a dropped failure', async () => {
    const root = new Context()
    const apply = mock.fn(() => {})
    const fiber = root.use(apply)
    await fiber
    apply.mock.mockImplementationOnce(() => {
      throw new Error('boom')
    })
    fiber.update({})
    await sleep()
    expect(fiber.state).to.equal(FiberState.FAILED)
  })

  it('dispose error', async () => {
    const root = new Context()
    const logs = captureLogs(root)
    const dispose = mock.fn(() => {
      throw new Error('test')
    })
    const component = (ctx: Context) => {
      return dispose
    }

    const fiber = await root.use(component)
    expect(dispose.mock.calls).to.have.length(0)
    await expect(fiber.dispose()).resolves.toBeUndefined()
    await sleep()
    expect(dispose.mock.calls).to.have.length(1)
    expect(logs.error.map(m => m.args[0].message)).to.deep.equal(['test'])
  })

  it.each(['sync', 'async'])('completes the unload when the dispose option fails (%s)', async (mode) => {
    const root = new Context()
    const logs = captureLogs(root)
    const fiber = root.registry.use(() => {}, {}, {
      dispose() {
        if (mode === 'sync') throw new Error('dispose')
        return Promise.reject(new Error('dispose'))
      },
    })
    await fiber.settle()
    await expect(fiber.dispose()).resolves.toBeUndefined()
    await sleep()
    expect(fiber.state).to.equal(FiberState.DISPOSED)
    expect(logs.error.map(m => m.args[0].message)).to.deep.equal(['dispose'])
  })

  it('settles a pending fiber to DISPOSED on dispose', async () => {
    const root = new Context()
    const fiber = root.inject(['never-provided'], () => {})
    const target = Object.getPrototypeOf(fiber)
    const transitions: [FiberState, FiberState][] = []
    const off = root.on('internal/status', (current, oldState) => {
      if (current === target) {
        transitions.push([oldState, current.state])
      }
    })

    try {
      expect(fiber.state).to.equal(FiberState.PENDING)

      await fiber.dispose()

      expect(fiber.uid).to.equal(null)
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
    const target = Object.getPrototypeOf(fiber)
    const transitions: [FiberState, FiberState][] = []

    await expect(fiber.await()).rejects.toThrow('boom')
    expect(fiber.state).to.equal(FiberState.FAILED)

    const off = root.on('internal/status', (current, oldState) => {
      if (current === target) {
        transitions.push([oldState, current.state])
      }
    })

    try {
      await fiber.dispose()

      expect(fiber.uid).to.equal(null)
      expect(fiber.inertia).to.equal(undefined)
      expect(fiber.state).to.equal(FiberState.DISPOSED)
      expect(transitions).to.deep.equal([
        [FiberState.FAILED, FiberState.DISPOSED],
      ])
      await fiber.settle()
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
    await settled
  })

  it('keeps the active dispose sequence stable', async () => {
    const root = new Context()
    const fiber = root.use(() => {})
    await fiber.await()

    const target = Object.getPrototypeOf(fiber)
    const transitions: [FiberState, FiberState][] = []
    const off = root.on('internal/status', (current, oldState) => {
      if (current === target) {
        transitions.push([oldState, current.state])
      }
    })

    try {
      await fiber.dispose()

      expect(fiber.uid).to.equal(null)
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

  it('update config on wrapped fiber', async () => {
    const root = new Context()
    const callback = mock.fn()

    const fiber = root.use(callback, { msg: 'hello' })
    await fiber
    expect(callback.mock.calls).to.have.length(1)
    expect(callback.mock.calls[0].arguments[1]).to.deep.equal({ msg: 'hello' })

    fiber.update({ msg: 'world' })
    await fiber
    expect(callback.mock.calls).to.have.length(2)
    expect(callback.mock.calls[1].arguments[1]).to.deep.equal({ msg: 'world' })

    fiber.update({ msg: '!!!' })
    await fiber
    expect(callback.mock.calls).to.have.length(3)
    expect(callback.mock.calls[2].arguments[1]).to.deep.equal({ msg: '!!!' })
  })

  it('restart wrapped fiber', async () => {
    const root = new Context()
    const callback = mock.fn()
    const fiber = root.use(callback)

    await fiber
    fiber.restart()
    await fiber.settle()

    expect(callback.mock.calls).to.have.length(2)
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    expect(Object.hasOwn(fiber, 'state')).to.equal(false)
    expect(Object.hasOwn(fiber, 'inertia')).to.equal(false)
  })

  it('update config while injected service reloads', async () => {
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

    provider.update({ value: 2 })
    consumer.update({ mode: 'new' })

    await Promise.all([provider.await(), consumer.await()])

    const base = Object.getPrototypeOf(consumer)
    expect(applied).to.deep.equal([
      [1, 'old'],
      [2, 'new'],
    ])
    expect(consumer.config).to.equal(base.config)
    expect(consumer.state).to.equal(base.state)
    expect(consumer.state).to.equal(FiberState.ACTIVE)
    expect(Object.hasOwn(consumer, 'config')).to.equal(false)
    expect(Object.hasOwn(consumer, 'state')).to.equal(false)
    expect(Object.hasOwn(consumer, 'inertia')).to.equal(false)
  })
})

// config is resolved on every reload, so an invalid config can only be
// detected up front while the dependencies are satisfied
describe('Fiber: config validation', () => {
  const Config: any = {
    '~standard': {
      version: 1,
      vendor: 'test',
      validate: (value: any) => value?.ok
        ? { value: { ...value, resolved: true } }
        : { issues: [{ message: 'not ok' }] },
    },
  }

  it('fail on first load', async () => {
    const root = new Context()
    const apply = mock.fn(() => {})

    const fiber = root.use({ apply, Config }, { ok: false })
    await sleep()

    expect(apply.mock.calls).to.have.length(0)
    expect(fiber.state).to.equal(FiberState.FAILED)
  })

  it('keep a running component on update', async () => {
    const root = new Context()
    const apply = mock.fn(() => {})

    const fiber = root.use({ apply, Config }, { ok: true })
    await fiber
    expect(apply.mock.calls).to.have.length(1)

    await expect(fiber.update({ ok: false })).rejects.toThrow('invalid config')
    await sleep()

    expect(apply.mock.calls).to.have.length(1)
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    expect(fiber.config).to.deep.equal({ ok: true })
  })

  it('keep the issues and their paths', () => {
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
  it('pass the resolved config to listeners', async () => {
    const root = new Context()
    const received: any[] = []
    const applied: any[] = []
    const apply = mock.fn((ctx: Context, config: any) => {
      applied.push(config)
      ctx.on('internal/update', (config, next) => {
        received.push(config)
        return next()
      })
    })

    const fiber = root.use({ apply, Config }, { ok: true })
    await fiber
    expect(applied).to.deep.equal([{ ok: true, resolved: true }])

    await fiber.update({ ok: true, extra: 1 })

    expect(received).to.deep.equal([{ ok: true, extra: 1, resolved: true }])
    expect(fiber.config).to.deep.equal({ ok: true, extra: 1 })
  })

  it('keep the source config when a listener handles the update', async () => {
    const root = new Context()
    const received: any[] = []
    const applied: any[] = []
    const fiber = await root.use({
      Config,
      apply(ctx: Context, config: any) {
        applied.push(config)
        ctx.on('internal/update', (config) => {
          received.push(config)
        })
      },
    }, { ok: true })

    const source = { ok: true, extra: 1 }
    await fiber.update(source)
    expect(received).to.deep.equal([{ ok: true, extra: 1, resolved: true }])
    expect(applied).to.have.length(1)
    expect(fiber.config).to.equal(source)

    fiber.restart()
    await fiber.settle()
    expect(applied).to.deep.equal([
      { ok: true, resolved: true },
      { ok: true, extra: 1, resolved: true },
    ])
  })
})

describe('fiber.leak()', () => {
  it('leaves a disposer to the fiber that takes it over', async () => {
    const root = new Context()
    const source = await root.use(() => {})
    const target = await root.use(() => {})
    const dispose = mock.fn()
    const child = source.ctx.effect(() => dispose)
    expect(source.leak(child)).to.be.true
    target.ctx.effect(() => child)

    await source.dispose()
    expect(dispose.mock.calls).to.have.length(0)
    await target.dispose()
    expect(dispose.mock.calls).to.have.length(1)
  })

  it('does not leak a disposer of another fiber', async () => {
    const root = new Context()
    const source = await root.use(() => {})
    const other = await root.use(() => {})
    const dispose = mock.fn()
    const child = source.ctx.effect(() => dispose)
    expect(other.leak(child)).to.be.false
    await source.dispose()
    expect(dispose.mock.calls).to.have.length(1)
  })
})
