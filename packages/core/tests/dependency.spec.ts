import { describe, expect, it, vi } from 'vitest'
import { Component, Context, type Dependency, FiberState, Service } from '../src/index.ts'
import { captureErrors } from './utils.ts'

describe('Service.resolve', () => {
  it('reads the provider’s dependencies with the injecting fiber and its metadata', async () => {
    const root = new Context()
    root.provide(['bar'], ctx => { ctx.bar = 42 })
    let seen: unknown
    root.use(class extends Service.define({ provide: 'foo', inject: ['bar'] }) {
      [Service.resolve]() {
        seen = [this.ctx.bar, this.ctx.fiber, this[Service.resolveIntercept]()]
        return []
      }
    })
    const consumer = root.inject({ foo: { key: 1 } }, () => {})
    await consumer
    expect(seen).toEqual([42, consumer, { key: 1 }])
    await root.fiber.dispose()
  })

  it('checks liveness before looking up the dependency provider', async () => {
    const root = new Context()
    const pending = root.inject(['missing'], () => {})
    expect(() => pending.dependency('missing')).toThrow(expect.objectContaining({ code: 'NOT_LIVE' }))
    await root.fiber.dispose()
  })

  it('uses the current service value and passes the injecting context to plain objects', async () => {
    const root = new Context()
    const provider = root.provide(['foo'], ctx => {
      ctx.foo = {
        [Service.resolve](ctx: Context) {
          return ctx.fiber.inject.foo ? [] : undefined
        },
      }
    })
    const consumer = root.inject(['foo'], () => {})
    expect(consumer.state).toBe(FiberState.PENDING)
    consumer.setInject({ foo: {} })
    expect(consumer.state).toBe(FiberState.ACTIVE)
    provider.ctx.set('foo', 42)
    consumer.setInject(['foo'])
    expect(consumer.state).toBe(FiberState.ACTIVE)
    await root.fiber.dispose()
  })

  it('waits for the owner to publish and drains the consumer before the owner and provider', async () => {
    const root = new Context()
    const steps: string[] = []
    let dependency: Dependency | undefined
    class Foo extends Service.define({ provide: 'foo' }) {
      create() {
        return this.ctx.fiber.dependency('foo')
      }

      [Service.resolve]() {
        return dependency ? [dependency] : []
      }

      [Component.setup]() {
        return () => steps.push('provider')
      }
    }
    const provider = root.use(Foo)
    const gate = Promise.withResolvers<void>()
    const owner = root.inject(['foo'], async ctx => {
      dependency = ctx.foo.create()
      await gate.promise
      return () => steps.push('owner')
    })
    expect(dependency?.fiber).toBe(owner)
    const consumer = root.inject(['foo'], ctx => async () => {
      await Promise.resolve()
      expect(ctx.foo).toBeInstanceOf(Foo)
      steps.push('consumer')
    })
    expect(consumer.state).toBe(FiberState.PENDING)
    gate.resolve()
    await owner
    await consumer
    await provider.dispose()
    expect(steps).toEqual(['consumer', 'owner', 'provider'])
    await root.fiber.dispose()
  })

  it('compares dependencies as a set, including replacements from the same owner', async () => {
    const root = new Context()
    let selected: readonly Dependency[] | undefined
    const provider = root.provide(['foo'], ctx => { ctx.foo = { [Service.resolve]: () => selected } })
    const notify = () => root[Context.services].notify(['foo'], { inject: () => true })
    const apply = vi.fn()
    const consumer = root.inject(['foo'], apply)
    const a = provider.dependency('foo')
    const b = provider.dependency('foo')
    selected = [a, b]
    notify()
    await consumer
    selected = [b, a, b]
    notify()
    await consumer
    expect(apply).toHaveBeenCalledTimes(1)
    selected = [b, provider.dependency('foo')]
    notify()
    await consumer
    expect(apply).toHaveBeenCalledTimes(2)
    consumer.setInject([])
    await provider.dispose()
    expect(consumer.state).toBe(FiberState.ACTIVE)
    expect(apply).toHaveBeenCalledTimes(2)
    await root.fiber.dispose()
  })

  it('allows a ready owner to add a dependency during an in-place update', async () => {
    const root = new Context()
    const gate = Promise.withResolvers<void>()
    let selected: Dependency | undefined
    root.provide(['foo'], ctx => {
      ctx.foo = { [Service.resolve]: (ctx: Context) => ctx.fiber.inject.foo ? selected && [selected] : [] }
    })
    const owner = root.inject(['foo'], ctx => {
      ctx.fiber.on('update', () => {
        selected = ctx.fiber.dependency('foo')
        root[Context.services].notify(['foo'], { inject: () => true })
        return gate.promise
      })
    })
    const consumer = root.inject({ foo: true }, () => {})
    expect(consumer.state).toBe(FiberState.PENDING)
    await owner.update({})
    expect(owner.state).toBe(FiberState.UPDATING)
    expect(consumer.state).toBe(FiberState.ACTIVE)
    gate.resolve()
    await owner
    await owner.dispose()
    expect(consumer.state).toBe(FiberState.PENDING)
    await root.fiber.dispose()
  })

  it('does not reactivate a previous execution’s dependency when its owner restarts', async () => {
    const root = new Context()
    let selected: Dependency | undefined
    root.provide(['foo'], ctx => {
      ctx.foo = { [Service.resolve]: (ctx: Context) => ctx.fiber.inject.foo ? selected && [selected] : [] }
    })
    const owner = root.inject(['foo'], () => {})
    selected = owner.dependency('foo')
    const consumer = root.inject({ foo: true }, () => {})
    await consumer
    owner.restart()
    await owner
    const notify = () => root[Context.services].notify(['foo'], { inject: () => true })
    notify()
    expect(consumer.state).toBe(FiberState.PENDING)
    selected = owner.dependency('foo')
    notify()
    await consumer
    await root.fiber.dispose()
  })

  it('reports an unavailable dependency in a pending snapshot before its owner publishes withdrawal', async () => {
    const root = new Context()
    let dependency: Dependency | undefined
    const resolve = vi.fn(() => dependency ? [dependency] : [])
    root.provide(['foo'], ctx => { ctx.foo = { [Service.resolve]: resolve } })
    const owner = root.inject(['foo'], ctx => { dependency = ctx.fiber.dependency('foo') })
    const consumer = root.inject(['foo', 'missing'], () => {})
    expect(consumer.snapshot).toMatchObject({ inject: ['missing'] })
    let snapshot: unknown
    let calls: number | undefined
    root.inject(['bar'], () => {
      owner.dispose()
      resolve.mockClear()
      snapshot = consumer.snapshot
      calls = resolve.mock.calls.length
    })
    root.provide(['bar'], () => {})
    expect(snapshot).toMatchObject({ state: FiberState.PENDING, inject: ['foo', 'missing'] })
    expect(calls).toBe(0)
    await root.fiber.dispose()
  })

  it.each([0, 1])('waits for the last consumer before reverting owner effects (dependency %i drains last)', async (last) => {
    const root = new Context()
    const dependencies: Dependency[] = []
    root.provide(['foo'], ctx => {
      ctx.foo = {
        [Service.resolve](ctx: Context) {
          const index = ctx.fiber.inject.foo
          return index == null ? [] : [dependencies[index]]
        },
      }
    })
    const steps: string[] = []
    const owner = root.inject(['foo'], ctx => {
      dependencies.push(ctx.fiber.dependency('foo'), ctx.fiber.dependency('foo'))
      return () => steps.push('owner')
    })
    const gate = Promise.withResolvers<void>()
    const first = root.inject({ foo: 1 - last }, () => {})
    root.inject({ foo: last }, () => async () => {
      await gate.promise
      steps.push('last')
    })
    const unloading = owner.dispose()
    await first.settle()
    expect(steps).toEqual([])
    gate.resolve()
    await unloading
    expect(steps).toEqual(['last', 'owner'])
    await root.fiber.dispose()
  })

  it('retains the owner through a second injection after releasing the first', async () => {
    const root = new Context()
    const steps: string[] = []
    const provider = root.provide(['foo', 'bar'], ctx => {
      const extra = ctx.fiber.dependency('foo')
      ctx.foo = { [Service.resolve]: () => [extra, extra] }
      return () => steps.push('provider')
    })
    const consumer = root.inject(['foo', 'bar'], () => async () => {
      await Promise.resolve()
      steps.push('consumer')
    })
    const signal = consumer.signal
    consumer.setInject(['bar'])
    expect(signal.aborted).toBe(false)
    await provider.dispose()
    expect(steps).toEqual(['consumer', 'provider'])
    await root.fiber.dispose()
  })

  it('can select a surviving dependency after a provider restart', async () => {
    const root = new Context()
    let selected: Dependency | undefined
    const provider = root.provide(['foo'], ctx => {
      ctx.foo = { [Service.resolve]: () => selected ? [selected] : [] }
    })
    const owner = root.inject(['foo'], () => {})
    selected = owner.dependency('foo')
    // Keep the owner alive across the provider restart.
    owner.setInject([])
    const consumer = root.inject(['foo'], () => {})
    await consumer
    provider.restart()
    await provider
    await consumer
    await owner.dispose()
    expect(consumer.state).toBe(FiberState.PENDING)
    await root.fiber.dispose()
  })

  it('does not notify a replacement provision when an old dependency is withdrawn', async () => {
    const root = new Context()
    const provider = root.provide(['foo'], () => {})
    const owner = root.inject(['foo'], () => {})
    owner.dependency('foo')
    owner.setInject([])
    await provider.dispose()
    const resolve = vi.fn(() => [])
    root.provide(['foo'], ctx => { ctx.foo = { [Service.resolve]: resolve } })
    await root.inject(['foo'], () => {})
    resolve.mockClear()
    await owner.dispose()
    expect(resolve).not.toHaveBeenCalled()
    await root.fiber.dispose()
  })

  it('rejects dependencies of a different provision in another realm', async () => {
    const root = new Context()
    const errors = captureErrors(root)
    const outer = root.provide(['foo'], () => {})
    const dependency = outer.dependency('foo')
    const scoped = root.isolate('foo')
    const provider = scoped.provide(['foo'], ctx => {
      ctx.foo = { [Service.resolve]: () => [dependency] }
    })
    const consumer = scoped.inject(['foo'], () => {})
    expect(consumer.state).toBe(FiberState.PENDING)
    expect(errors).toHaveLength(1)
    expect(errors[0].fiber).toBe(provider)
    expect(errors[0].error).toBeInstanceOf(TypeError)
    await root.fiber.dispose()
  })

  it('requires the owner to have access to the service', async () => {
    const root = new Context()
    root.provide(['foo'], () => {})
    const owner = root.use(() => {})
    expect(() => root.fiber.dependency('foo')).toThrow(/foo/)
    expect(() => owner.dependency('foo')).toThrow(/foo/)
    await root.fiber.dispose()
  })

  it('rechecks only the affected realm without republishing the service on owner withdrawal', async () => {
    const root = new Context()
    const scoped = root.isolate('foo')
    const other = vi.fn(() => [])
    root.provide(['foo'], ctx => { ctx.foo = { [Service.resolve]: other } })
    root.inject(['foo'], () => {})
    const dependencies: Dependency[] = []
    const resolve = vi.fn(() => dependencies)
    scoped.provide(['foo'], ctx => { ctx.foo = { [Service.resolve]: resolve } })
    const owner = scoped.inject(['foo'], ctx => {
      dependencies.push(ctx.fiber.dependency('foo'), ctx.fiber.dependency('foo'))
    })
    const consumer = scoped.inject(['foo'], () => {})
    const publish = vi.fn()
    scoped[Context.events].on('internal/service', publish)
    resolve.mockClear()
    other.mockClear()
    await owner.dispose()
    expect(consumer.state).toBe(FiberState.PENDING)
    expect(resolve).toHaveBeenCalledTimes(1)
    expect(other).not.toHaveBeenCalled()
    expect(publish).not.toHaveBeenCalled()
    await root.fiber.dispose()
  })
})
