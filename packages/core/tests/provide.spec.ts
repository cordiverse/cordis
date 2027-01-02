import { describe, expect, it, vi } from 'vitest'
import { Context, FiberError, FiberState, Inject, Provide, Service } from '../src/index.ts'
import { captureErrors, schema } from './utils.ts'

describe('fiber-scoped provision', () => {
  it('rejects a legacy string declaration instead of treating it as an array of characters', () => {
    const root = new Context()
    expect(() => root.provide('foo' as any, () => {})).toThrow(TypeError)
  })

  it.each([
    { inject: ['http', 'logger'], provide: [], details: 'missing http, logger' },
    { inject: [], provide: ['server', 'timer'], details: 'conflicting server, timer' },
    { inject: ['http', 'logger'], provide: ['server', 'timer'], details: 'missing http, logger; conflicting server, timer' },
  ])('reports pending requirements: $details', async ({ inject, provide, details }) => {
    const root = new Context()
    const errors = captureErrors(root)
    if (provide.length) await root.use({ provide, apply() {} })
    const fiber = root.use({ inject, provide, apply() {} })
    expect(await fiber.settle()).toEqual({ state: FiberState.PENDING, inject, provide })
    const error = await fiber.then(undefined, reason => reason)
    expect(error).toBeInstanceOf(FiberError)
    expect(error).toMatchObject({ code: 'PENDING', inject, provide, message: `fiber is pending: ${details}` })
    expect(errors).toEqual([])
    await root.fiber.dispose()
  })

  it('takes no partial ownership and reports only current conflicts', async () => {
    const root = new Context()
    const a = root.provide(['a'], () => {})
    const both = root.provide(['a', 'b', 'a'], (ctx) => {
      ctx.a = 1
      ctx.b = 2
    })
    expect(both.provide).toEqual(['a', 'b'])
    const initial = await both.settle()
    const error = await both.then(undefined, reason => reason)
    const b = root.provide(['b'], () => {})
    await b
    expect(both.snapshot).toMatchObject({ provide: ['a', 'b'] })
    await a.dispose()
    expect(both.snapshot).toMatchObject({ provide: ['b'] })
    await b.dispose()
    await both
    expect([root.get('a'), root.get('b')]).toEqual([1, 2])
    expect(initial).toEqual({ state: FiberState.PENDING, inject: [], provide: ['a'] })
    expect(error).toMatchObject({ provide: ['a'] })
    await root.fiber.dispose()
  })

  it('skips blocked requests and transfers ownership between competing waiters', async () => {
    const root = new Context()
    const owner = root.use({ inject: ['missing'], provide: ['a'], apply() {} })
    const b = root.provide(['b'], () => {})
    const both = root.provide(['a', 'b'], () => {})
    const waiters = [root.provide(['a'], () => {}), root.provide(['a'], () => {})]
    expect(owner.snapshot).toEqual({ state: FiberState.PENDING, inject: ['missing'], provide: [] })
    for (const waiter of waiters) expect(waiter.snapshot).toMatchObject({ provide: ['a'] })
    await owner.dispose()
    await Promise.all(waiters.map(fiber => fiber.settle()))
    const [winner, other] = waiters[0].isReady ? waiters : waiters.reverse()
    expect(winner.state).toBe(FiberState.ACTIVE)
    expect(other.snapshot).toMatchObject({ provide: ['a'] })
    await winner.dispose()
    await other
    await other.dispose()
    await b.dispose()
    await both
    await root.fiber.dispose()
  })

  it('allows assignment only during an execution, including its teardown', async () => {
    const root = new Context()
    const values: unknown[] = []
    const provider = root.use({
      provide: ['foo'],
      inject: ['bar'],
      apply(ctx) {
        ctx.set('foo', 'running')
        return () => {
          ctx.set('foo', 'closing')
          values.push(ctx.foo)
        }
      },
    })
    expect(provider.state).toBe(FiberState.PENDING)
    expect(() => provider.ctx.set('foo', 1)).toThrow(/without an execution/)
    const dependency = root.provide(['bar'], () => {})
    await provider
    expect(root.get('foo')).toBe('running')
    await dependency.dispose()
    expect(values).toEqual(['closing'])
    expect(provider.state).toBe(FiberState.PENDING)
    expect(() => provider.ctx.set('foo', 2)).toThrow(/without an execution/)
    await root.fiber.dispose()
  })

  it('keeps ownership through validation, execution, restart, failure and recovery', async () => {
    const root = new Context()
    const validation = Promise.withResolvers<void>()
    const setup = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const error = new Error('failed to load')
    let fail = false
    const owner = root.use({
      provide: ['foo'],
      schema: schema(async value => {
        await validation.promise
        return { value }
      }),
      async apply() {
        started.resolve()
        await setup.promise
        if (fail) throw error
      },
    })
    const waiter = root.provide(['foo'], () => {})
    const check = (state: FiberState) => {
      expect(owner.state).toBe(state)
      expect(waiter.snapshot).toEqual({ state: FiberState.PENDING, inject: [], provide: ['foo'] })
    }
    check(FiberState.VALIDATING)
    validation.resolve()
    await started.promise
    check(FiberState.LOADING)
    setup.resolve()
    await owner
    check(FiberState.ACTIVE)
    fail = true
    owner.restart()
    check(FiberState.UNLOADING)
    await expect(Promise.resolve(owner)).rejects.toBe(error)
    check(FiberState.FAILED)
    fail = false
    await owner.update({})
    await owner
    check(FiberState.ACTIVE)
    await owner.dispose()
    await waiter
    await root.fiber.dispose()
  })

  it('does not mask a validation failure when a contested slot becomes available', async () => {
    const root = new Context()
    const error = new Error('invalid config')
    const owner = root.provide(['foo'], () => {})
    const failed = root.use({ provide: ['foo'], schema: schema(() => { throw error }), apply() {} })
    expect(failed.snapshot).toEqual({ state: FiberState.FAILED, reason: error })
    await owner.dispose()
    expect(failed.snapshot).toEqual({ state: FiberState.FAILED, reason: error })
    const waiter = root.provide(['foo'], () => {})
    expect(waiter.snapshot).toMatchObject({ provide: ['foo'] })
    await failed.dispose()
    await waiter
    await root.fiber.dispose()
  })

  it.each([false, true])('reconciles only after the old execution drains (updating: %s)', async (updating) => {
    const root = new Context()
    const update = Promise.withResolvers<void>()
    const cleanup = Promise.withResolvers<void>()
    const draining = Promise.withResolvers<void>()
    const old = {
      provide: ['a', 'b'],
      apply(ctx: Context) {
        ctx.fiber.on('update', () => update.promise)
        return () => {
          draining.resolve()
          return cleanup.promise
        }
      },
    }
    const owner = root.use(old)
    await owner
    const a = root.provide(['a'], () => {})
    const b = root.provide(['b'], () => {})
    if (updating) await owner.update({})
    expect(owner.state).toBe(updating ? FiberState.UPDATING : FiberState.ACTIVE)
    expect(a.snapshot).toMatchObject({ provide: ['a'] })
    root[Context.components].replace(old, { provide: ['b', 'other'], apply() {} })
    expect(owner.provide).toEqual(['b', 'other'])
    const other = root.provide(['other'], () => {})
    await other
    update.resolve()
    await draining.promise
    expect(a.snapshot).toMatchObject({ provide: ['a'] })
    expect(b.snapshot).toMatchObject({ provide: ['b'] })
    await other.dispose()
    cleanup.resolve()
    await owner
    await a
    expect(b.snapshot).toMatchObject({ provide: ['b'] })
    expect(root.provide(['other'], () => {}).snapshot).toMatchObject({ provide: ['other'] })
    await root.fiber.dispose()
  })

  it('releases even common slots on a contested replacement', async () => {
    const root = new Context()
    const left = { provide: ['a'], apply() {} }
    const right = { provide: ['b'], apply() {} }
    const a = root.use(left)
    const b = root.use(right)
    await Promise.all([a, b])
    const both = { provide: ['a', 'b'], apply() {} }
    root[Context.components].replace(left, both)
    root[Context.components].replace(right, both)
    await Promise.all([a.settle(), b.settle()])
    const [winner, waiting] = a.isReady ? [a, b] : [b, a]
    expect(winner.state).toBe(FiberState.ACTIVE)
    expect(waiting.snapshot).toEqual({ state: FiberState.PENDING, inject: [], provide: ['a', 'b'] })
    await winner.dispose()
    await waiting
    await root.fiber.dispose()
  })

  it('tracks only current declarations while waiting', async () => {
    const root = new Context()
    const a = root.provide(['a'], () => {})
    const b = root.provide(['b'], () => {})
    const old = { provide: ['a'], apply: vi.fn() }
    const waiting = root.use(old)
    const disposed = root.provide(['b'], () => {})
    await disposed.dispose()
    root[Context.components].replace(old, { provide: ['b'], apply() {} })
    await a.dispose()
    expect(waiting.snapshot).toMatchObject({ provide: ['b'] })
    await b.dispose()
    await waiting
    expect(old.apply).not.toHaveBeenCalled()
    expect(disposed.state).toBe(FiberState.DISPOSED)
    await root.fiber.dispose()
  })

  it('rejects overlapping declarations synchronously before changing registry or fiber state', async () => {
    const root = new Context()
    const registry = root[Context.components]
    const invalid = { inject: { foo: null }, provide: ['bar', 'foo'], apply() {} }
    const old = { provide: ['foo'], apply() {} }
    expect(() => root.use(invalid)).toThrow(TypeError)
    expect(registry.has(invalid)).toBe(false)
    expect(() => registry.replace(old, invalid)).toThrow(TypeError)
    const owner = root.use(old)
    await owner
    expect(() => registry.replace(old, invalid)).toThrow(TypeError)
    expect(() => owner.setInject(['foo'])).toThrow(TypeError)
    expect(owner.component).toBe(old)
    expect(registry.get(old)?.has(owner)).toBe(true)
    expect(registry.has(invalid)).toBe(false)
    expect(owner.inject).toEqual({})
    expect(owner.state).toBe(FiberState.ACTIVE)
    await root.fiber.dispose()
  })

  it('rejects reserved names before registering or replacing a component', async () => {
    const root = new Context()
    const registry = root[Context.components]
    const old = { provide: ['foo'], apply() {} }
    const owner = root.use(old)
    await owner
    const invalid = { provide: ['foo', 'std'], apply() {} }
    expect(() => root.use(invalid)).toThrow(TypeError)
    expect(() => registry.replace(old, invalid)).toThrow(TypeError)
    expect(registry.has(invalid)).toBe(false)
    expect(owner.component).toBe(old)
    expect(registry.get(old)?.has(owner)).toBe(true)
    expect(owner.provide).toEqual(['foo'])
    expect(() => owner.setInject(['fiber'])).toThrow(TypeError)
    expect(owner.inject).toEqual({})
    expect(owner.state).toBe(FiberState.ACTIVE)
    await root.fiber.dispose()
  })

  it('validates inject and provide declarations in resolve()', () => {
    expect(Inject.resolve(undefined)).toEqual({})
    expect(Inject.resolve(null)).toEqual({})
    expect(Provide.resolve(undefined)).toEqual([])
    expect(Provide.resolve(null)).toEqual([])

    for (const invalid of [false, 0, '', 'foo', () => {}, ['foo', 123]]) {
      expect(() => Inject.resolve(invalid as any)).toThrow(TypeError)
    }
    for (const invalid of [false, 0, '', 'foo', {}, () => {}, ['foo', 123]]) {
      expect(() => Provide.resolve(invalid as any)).toThrow(TypeError)
    }
    for (const name of ['fiber', 'std', 'get', 'effect', 'on', 'toString']) {
      expect(() => Inject.resolve([name])).toThrow(TypeError)
      expect(() => Inject.resolve({ [name]: null })).toThrow(TypeError)
      expect(() => Provide.resolve([name])).toThrow(TypeError)
    }
  })
})

describe('service publication', () => {
  it('releases old slots without publishing an unfinished replacement', async () => {
    const root = new Context()
    const gate = Promise.withResolvers<void>()
    const old = { inject: ['missing'], provide: ['a'], apply() {} }
    const owner = root.use(old)
    const waiter = root.provide(['a'], () => {})
    root[Context.components].replace(old, { provide: ['b'], apply() { return gate.promise } })
    expect(waiter.isReady).toBe(true)
    expect(owner.state).toBe(FiberState.LOADING)
    gate.resolve()
    await owner
    await root.fiber.dispose()
  })

  it('defers updates but allows a queued load to unload immediately', async () => {
    const root = new Context()
    const states: FiberState[] = []
    let update!: Promise<void>
    root.inject(['foo'], () => {
      const fiber = root.provide(['a'], () => {})
      update = fiber.update({})
      states.push(fiber.state)
      fiber.dispose()
      states.push(fiber.state)
    })
    root.provide(['foo'], () => {})
    expect(states).toEqual([FiberState.LOADING, FiberState.UNLOADING])
    await expect(update).rejects.toMatchObject({ code: 'DISPOSED' })
    await root.fiber.dispose()
  })

  it('skips publication if a dependency is already unloading before its withdrawal is delivered', async () => {
    const root = new Context()
    const dependency = root.provide(['bar'], () => {})
    const apply = vi.fn()
    const events: unknown[] = []
    root[Context.events].on('internal/service', (name, value) => {
      if (name === 'a') events.push(value)
    })
    root.inject(['foo'], () => {
      root.use({ inject: ['bar'], provide: ['a'], apply })
      dependency.dispose()
    })
    root.provide(['foo'], () => {})
    expect(apply).toHaveBeenCalledOnce()
    expect(events).toEqual([])
    await root.fiber.dispose()
  })

  it('publishes the initial load before a synchronous update restarts it', async () => {
    const root = new Context()
    const gate = Promise.withResolvers<void>()
    const events: unknown[] = []
    const values: number[] = []
    root[Context.events].on('internal/service', (_, value) => events.push(value))
    root.inject(['foo'], (ctx) => { values.push(ctx.foo) })
    const provider = root.use({
      provide: ['foo'],
      apply(ctx, value: number) {
        ctx.foo = value
        if (value === 1) return gate.promise
      },
    }, 1)
    const update = provider.update(2)
    gate.resolve()
    await update
    await provider
    expect(events).toEqual([1, undefined, 2])
    expect(values).toEqual([1, 2])
    await root.fiber.dispose()
  })

  it('notifies consumers before dispatching a queued asynchronous update', async () => {
    const root = new Context()
    const load = Promise.withResolvers<void>()
    const update = Promise.withResolvers<void>()
    const order: string[] = []
    root.inject(['foo'], () => { order.push('consumer') })
    const provider = root.provide(['foo'], (ctx) => {
      ctx.fiber.on('update', () => {
        order.push('update')
        return update.promise
      })
      return load.promise
    })
    const accepted = provider.update({})
    load.resolve()
    await accepted
    expect(order).toEqual(['consumer', 'update'])
    expect(provider.state).toBe(FiberState.UPDATING)
    update.resolve()
    await provider
    await root.fiber.dispose()
  })

  it('publishes all service events before a newly loaded consumer can dispose the provider', async () => {
    const root = new Context()
    const events: [string, unknown][] = []
    const consumerEvents: unknown[] = []
    root[Context.events].on('internal/service', (name, value) => events.push([name, value]))
    const gate = Promise.withResolvers<void>()
    const provider = root.provide(['foo', 'bar'], (ctx) => {
      ctx.foo = 1
      ctx.bar = 2
      return gate.promise
    })
    root.inject(['foo'], (ctx) => {
      ctx[Context.events].on('internal/service', (_, value) => consumerEvents.push(value))
      provider.dispose()
    })
    gate.resolve()
    expect((await provider.settle()).state).toBe(FiberState.DISPOSED)
    expect(events.slice(0, 2)).to.have.deep.members([['foo', 1], ['bar', 2]])
    expect(events.slice(2)).to.have.deep.members([['foo', undefined], ['bar', undefined]])
    expect(consumerEvents).not.toContain(1)
    expect(consumerEvents).not.toContain(2)
    await root.fiber.dispose()
  })

  it('publishes availability and withdrawal in the order requested', async () => {
    const root = new Context()
    const bar = root.provide(['bar'], ctx => { ctx.bar = 2 })
    const publications: [string, unknown][] = []
    root[Context.events].on('internal/service', (name, value) => {
      if (name !== 'foo') publications.push([name, value])
    })
    root.inject(['foo'], () => {
      root.provide(['a'], ctx => { ctx.a = 1 })
      bar.dispose()
    })
    root.provide(['foo'], () => {})
    expect(publications).toEqual([['a', 1], ['bar', undefined]])
    await root.fiber.dispose()
  })
})

describe('ServiceRegistry.notify()', () => {
  it('filters notifications independently of the caller and emits service only on readiness changes', async () => {
    const root = new Context()
    let ready = false
    class Guard extends Service.define({ provide: 'foo' }) {
      [Service.resolve]() { return ready ? [] : undefined }
    }
    const scoped = root.isolate('foo').isolate('bar')
    await root.use(Guard)
    await scoped.use(Guard)
    const outside = root.inject(['foo'], () => {})
    const inside = scoped.inject(['foo'], () => {})
    await root.provide(['bar'], () => {})
    const pending = root.isolate('bar', root[Context.isolate].bar)
    const gate = Promise.withResolvers<void>()
    const provider = pending.provide(['bar'], () => gate.promise)
    expect(provider.state).toBe(FiberState.PENDING)
    // Change only the request's realm so it becomes eligible without releasing a slot.
    pending[Context.isolate].bar = scoped[Context.isolate].bar
    const events: string[] = []
    scoped[Context.events].on('internal/service', name => events.push(name))
    ready = true
    const inScope = (ctx: Context, name: string) => ctx[Context.isolate][name] === scoped[Context.isolate][name]
    root[Context.services].notify(['bar'], { provide: () => false })
    expect(provider.state).toBe(FiberState.PENDING)
    root[Context.services].notify(['bar'], { provide: inScope })
    expect(events).toEqual([])
    gate.resolve()
    await provider
    root[Context.services].notify(['foo'], { inject: inScope })
    await inside
    expect(outside.state).toBe(FiberState.PENDING)
    expect(events).toEqual(['bar'])
    await root.fiber.dispose()
  })

  it('advances nested notifications immediately but serializes service publication', async () => {
    const root = new Context()
    let ready = false
    class Guard extends Service.define({ provide: 'bar' }) {
      [Service.resolve]() { return ready ? [] : undefined }
    }
    root.use(Guard)
    const provider = root.use({ inject: ['bar'], provide: ['a'], apply(ctx) { ctx.a = 1 } })
    const consumers: string[] = []
    root.inject(['a'], () => { consumers.push('waiting') })
    let during: unknown[] = []
    root.inject(['foo'], () => {
      ready = true
      root[Context.services].notify(['bar'], { inject: () => true })
      root.inject(['a'], () => { consumers.push('new') })
      during = [provider.state, provider.isReady, root.get('a'), consumers.length]
    })
    root.provide(['foo'], () => {})
    expect(during).toEqual([FiberState.LOADING, false, undefined, 0])
    expect(provider.isReady).toBe(true)
    expect(root.get('a')).toBe(1)
    expect(consumers).to.have.members(['waiting', 'new'])
    await root.fiber.dispose()
  })
})
