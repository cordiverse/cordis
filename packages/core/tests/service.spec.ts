import { Context, FiberState, Service } from '../src/index.ts'
import { expect, describe, it } from 'vitest'
import { mock } from 'node:test'
import { Counter, getHookSnapshot, sleep } from './utils.ts'

describe('Service', () => {
  it('pending inject', async () => {
    class Foo extends Service {
      constructor(ctx: Context) {
        super(ctx, 'foo')
      }

      async [Service.init]() {
        await new Promise<void>((resolve, reject) => {
          this.ctx.on('custom-event', resolve)
        })
      }
    }

    const root = new Context()

    const callback = mock.fn()
    root.inject(['foo'], callback)
    expect(callback.mock.calls).to.have.length(0)

    // inject should be blocked by `Service.init`
    root.use(Foo)
    await sleep()
    expect(callback.mock.calls).to.have.length(0)

    root.emit('custom-event')
    await sleep()
    expect(callback.mock.calls).to.have.length(1)
  })

  it('traceable effect (with inject)', async () => {
    class Foo extends Service {
      static inject = ['counter']

      constructor(ctx: Context) {
        super(ctx, 'foo')
      }

      get value() {
        return this.ctx.counter.value
      }

      increase() {
        return this.ctx.counter.increase()
      }
    }

    const root = new Context()
    const warning = mock.fn()
    ;(root.logger as any).warn = warning
    root.provide('counter')
    root.set('counter', new Counter(root))

    await root.use(Foo)
    root.foo.increase()
    expect(root.foo.value).to.equal(1)
    expect(warning.mock.calls).to.have.length(0)

    const fiber = await root.inject(['foo'], (ctx) => {
      root.foo.increase()
      expect(ctx.foo.value).to.equal(2)
      expect(warning.mock.calls).to.have.length(0)
    })

    await fiber.dispose()
    root.foo.increase()
    expect(root.foo.value).to.equal(3)
    expect(warning.mock.calls).to.have.length(0)
  })

  it('traceable effect (without inject)', async () => {
    class Foo extends Service {
      constructor(ctx: Context) {
        super(ctx, 'foo')
      }

      get value() {
        return this.ctx.counter.value
      }

      increase() {
        return this.ctx.counter.increase()
      }
    }

    const root = new Context()
    root.provide('counter')
    root.set('counter', new Counter(root))

    await root.use(Foo)
    root.foo.increase()
    expect(root.foo.value).to.equal(1)

    const fiber = await root.inject(['foo'], (ctx) => {
      root.foo.increase()
      expect(root.foo.value).to.equal(2)
    })

    await fiber.dispose()
    root.foo.increase()
    expect(root.foo.value).to.equal(3)
  })

  it('compare snapshot', async () => {
    class Test extends Service {
      constructor(ctx: Context) {
        super(ctx, 'test')
        ctx.inject(['test'], () => {})
      }
    }

    const root = new Context()
    const before = getHookSnapshot(root)
    const fiber = await root.use(Test)
    const after = getHookSnapshot(root)
    await fiber.dispose()
    expect(before).to.deep.equal(getHookSnapshot(root))
    root.use(Test)
    expect(after).to.deep.equal(getHookSnapshot(root))
  })

  it('multiple injects', async () => {
    const foo = mock.fn()
    const bar = mock.fn()
    const qux = mock.fn()

    class Foo extends Service {
      static inject = ['qux']
      constructor(ctx: Context) {
        super(ctx, 'foo')
      }
      [Service.init] = foo
    }

    class Bar extends Service {
      static inject = ['foo', 'qux']
      constructor(ctx: Context) {
        super(ctx, 'bar')
      }
      [Service.init] = bar
    }

    class Qux extends Service {
      constructor(ctx: Context) {
        super(ctx, 'qux')
      }
      [Service.init] = qux
    }

    const root = new Context()
    await root.use(Foo)
    await root.use(Bar)
    await root.use(Qux)
    await sleep()
    expect(foo.mock.calls).to.have.length(1)
    expect(bar.mock.calls).to.have.length(1)
    expect(qux.mock.calls).to.have.length(1)
  })

  class Foo extends Service {
    active = false

    constructor(ctx: Context, public seq: string[]) {
      super(ctx, 'foo')
    }

    * [Service.init]() {
      this.active = true
      yield () => {
        this.active = false
        this.seq.push('foo')
      }
    }
  }

  function dependent(seq: string[]) {
    return (ctx: Context) => {
      ctx.effect(() => async () => {
        await sleep(10)
        seq.push(ctx.foo.active ? 'dependent' : 'dependent (stale)')
      })
    }
  }

  it('dispose dependents before provider', async () => {
    const root = new Context()
    const seq: string[] = []
    const fiber = root.use((ctx) => {
      ctx.use(Foo, seq)
      ctx.inject(['foo'], dependent(seq))
    })
    await sleep()
    await fiber.dispose()
    expect(seq).to.deep.equal(['dependent', 'foo'])
  })

  it('dispose dependents before provider restarts', async () => {
    const root = new Context()
    const seq: string[] = []
    const fiber = root.use(Foo, seq)
    const callback = mock.fn(dependent(seq))
    root.inject(['foo'], callback)
    await sleep()
    expect(callback.mock.calls).to.have.length(1)
    fiber.restart()
    await fiber.settle()
    expect(seq).to.deep.equal(['dependent', 'foo'])
    await sleep()
    expect(callback.mock.calls).to.have.length(2)
  })

  it('keeps the service available while its provider is updating', async () => {
    const root = new Context()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const provider = await root.use({
      apply(ctx: Context) {
        ctx.provide('foo', { value: 1 })
        ctx.on('internal/update', async () => {
          started.resolve()
          await release.promise
        })
      },
    })
    const consumer = mock.fn((_ctx: Context) => {})
    const updating = provider.update({})
    await started.promise
    expect(provider.state).to.equal(FiberState.UPDATING)

    // a strict lookup and a new consumer both see the provider
    expect(root.get('foo')).to.deep.equal({ value: 1 })
    const child = root.inject(['foo'], consumer)
    await child
    expect(consumer.mock.calls).to.have.length(1)

    release.resolve()
    await updating
    await provider.settle()
    expect(provider.state).to.equal(FiberState.ACTIVE)
    expect(child.ctx.foo.value).to.equal(1)
    await root.fiber.dispose()
  })

  it('dispose dependents before isolated provider', async () => {
    const root = new Context()
    const label = Symbol('realm')
    const callback = mock.fn()
    const dispose = mock.fn()
    root.isolate('foo', label).inject(['foo'], () => {
      callback()
      return dispose
    })
    const fiber = root.use((ctx) => {
      ctx.isolate('foo', label).provide('foo', {})
    })
    await sleep()
    expect(callback.mock.calls).to.have.length(1)
    await fiber.dispose()
    expect(dispose.mock.calls).to.have.length(1)
  })
})

describe('Service[Symbol.hasInstance]', () => {
  // a value with no `constructor` must answer the question instead of throwing
  it('answers for null and undefined', () => {
    expect((null as any) instanceof Service).to.equal(false)
    expect((undefined as any) instanceof Service).to.equal(false)
  })

  // `Function.prototype` has no `prototype` of its own, so this walks the chain
  // to its end before answering
  it('answers for a plain object after walking to the end of the chain', () => {
    expect({} instanceof Service).to.equal(false)
    expect([] instanceof Service).to.equal(false)
  })
})
