import type { StandardSchemaV1 } from '@standard-schema/spec'
import { Component, Context, FiberState, Service } from '../src/index.ts'
import { expect, describe, it } from 'vitest'
import { mock } from 'node:test'
import { captureErrors, Counter, sleep } from './utils.ts'

class Reader extends Service.define({ provide: 'reader' }) {
  read() {
    return this.ctx.get('foo')
  }
}

declare module '../src/index.ts' {
  interface Services {
    reader: Reader
  }
}

describe('Service without static provide', () => {
  class Legacy extends Service {
    constructor(ctx: Context) {
      super(ctx, 'foo')
    }
  }

  it('infers the slot during construction and waits for initialization before admitting consumers', async () => {
    const root = new Context()
    const started = Promise.withResolvers<void>()
    const ready = Promise.withResolvers<void>()
    let attempts = 0
    class Provider extends Legacy {
      constructor(ctx: Context) {
        attempts++
        super(ctx)
        expect(ctx.get('foo')).toBeInstanceOf(Provider)
      }

      async [Component.setup]() {
        started.resolve()
        await ready.promise
      }
    }
    const owner = root.use(Provider)
    const consumer = root.inject(['foo'], () => {})
    await started.promise
    expect(owner.provide).toEqual(['foo'])
    expect(consumer.state).toBe(FiberState.PENDING)
    ready.resolve()
    await owner
    await consumer
    expect(attempts).toBe(1)
    expect(() => new Provider(owner.ctx)).toThrow(/LOADING/)
    await root.fiber.dispose()
  })

  it('cancels a contested load and retains the inferred slot across restart until replacement', async () => {
    const root = new Context()
    const errors = captureErrors(root)
    const owner = root.provide(['foo'], () => {})
    await owner
    const legacy = root.use(Legacy)
    expect(await legacy.settle()).toEqual({ state: FiberState.PENDING, inject: [], provide: ['foo'] })
    expect(errors).toEqual([])
    await owner.dispose()
    await legacy
    const waiter = root.provide(['foo'], () => {})
    legacy.restart()
    await legacy
    expect(root.get('foo')).toBeInstanceOf(Legacy)
    expect(waiter.state).toBe(FiberState.PENDING)
    root[Context.components].replace(Legacy, () => {})
    await legacy
    expect(legacy.provide).toEqual([])
    await waiter
    await root.fiber.dispose()
  })

  it('rejects a reserved name when the constructor declares it', async () => {
    class Invalid extends Service {
      constructor(ctx: Context) {
        super(ctx, 'use')
      }
    }
    const root = new Context()
    await expect(root.use(Invalid)).rejects.toThrow(TypeError)
    await root.fiber.dispose()
  })

  it('does not infer a slot for a nested constructor or override an explicit declaration', async () => {
    const root = new Context()
    class Explicit extends Legacy {
      static provide = []
    }
    await expect(root.use(Explicit)).rejects.toThrow(/without provide/)
    await expect(root.use((ctx) => { new Legacy(ctx) })).rejects.toThrow(/without provide/)
    await root.use({ provide: ['foo'], apply(ctx) { new Legacy(ctx) } })
    expect(root.get('foo')).toBeInstanceOf(Legacy)
    await root.fiber.dispose()
  })
})

describe('Service', () => {
  it('pending inject', async () => {
    const gate = Promise.withResolvers<void>()

    class Foo extends Service.define({ provide: 'foo' }) {
      async [Component.setup]() {
        await gate.promise
      }
    }

    const root = new Context()

    const callback = mock.fn()
    root.inject(['foo'], callback)
    expect(callback.mock.calls).to.have.length(0)

    // inject should be blocked by `Component.setup`
    root.use(Foo)
    await sleep()
    expect(callback.mock.calls).to.have.length(0)

    gate.resolve()
    await sleep()
    expect(callback.mock.calls).to.have.length(1)
  })

  it('starts each execution with an undefined value and admits consumers without an assignment', async () => {
    const root = new Context()
    let first = true
    const provider = root.provide(['foo'], (ctx) => {
      expect(ctx.foo).toBeUndefined()
      if (first) ctx.foo = 1
    })
    await provider
    const seen: unknown[] = []
    const consumer = root.inject(['foo'], (ctx) => {
      seen.push(ctx.foo)
    })
    await consumer

    first = false
    provider.restart()
    await provider
    await consumer
    expect(seen).toEqual([1, undefined])
    await root.fiber.dispose()
  })

  it('traceable effect (with inject)', async () => {
    class Foo extends Service.define({ provide: 'foo', inject: ['counter'] }) {
      get value() {
        return this.ctx.counter.value
      }

      increase() {
        return this.ctx.counter.increase()
      }
    }

    const root = new Context() as Context.Inject<'foo'>
    await root.provide(['counter'], (ctx) => {
      ctx.counter = new Counter(ctx)
    })

    await root.use(Foo)
    root.foo.increase()
    expect(root.foo.value).to.equal(1)

    const fiber = root.inject(['foo'], (ctx) => {
      root.foo.increase()
      expect(ctx.foo.value).to.equal(2)
    })
    await fiber

    await fiber.dispose()
    root.foo.increase()
    expect(root.foo.value).to.equal(3)
  })

  it('traceable effect (inherited from the providing fiber)', async () => {
    class Foo extends Service<Context.Inject<'counter'>> {
      constructor(ctx: Context.Inject<'counter'>) {
        super(ctx, 'foo')
      }

      get value() {
        return this.ctx.counter.value
      }

      increase() {
        return this.ctx.counter.increase()
      }
    }

    const root = new Context() as Context.Inject<'foo'>
    await root.provide(['counter'], async (ctx) => {
      ctx.counter = new Counter(ctx)
      await ctx.use(Foo)
    })

    root.foo.increase()
    expect(root.foo.value).to.equal(1)

    const fiber = root.inject(['foo'], (ctx) => {
      root.foo.increase()
      expect(root.foo.value).to.equal(2)
    })
    await fiber

    await fiber.dispose()
    root.foo.increase()
    expect(root.foo.value).to.equal(3)
  })

  it('multiple injects', async () => {
    const foo = mock.fn()
    const bar = mock.fn()
    const qux = mock.fn()

    class Foo extends Service.define({ provide: 'foo', inject: ['qux'] }) {
      [Component.setup] = foo
    }

    class Bar extends Service.define({ provide: 'bar', inject: ['foo', 'qux'] }) {
      [Component.setup] = bar
    }

    class Qux extends Service.define({ provide: 'qux' }) {
      [Component.setup] = qux
    }

    const root = new Context()
    const first = root.use(Foo)
    const second = root.use(Bar)
    await root.use(Qux)
    await first
    await second
    expect(foo.mock.calls).to.have.length(1)
    expect(bar.mock.calls).to.have.length(1)
    expect(qux.mock.calls).to.have.length(1)
  })

  class Foo extends Service {
    active = false

    constructor(ctx: Context, public seq: string[]) {
      super(ctx, 'foo')
    }

    * [Component.setup]() {
      this.active = true
      yield () => {
        this.active = false
        this.seq.push('foo')
      }
    }
  }

  function dependent(seq: string[]) {
    return (ctx: Context.Inject<'foo'>) => {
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
    await fiber
    expect(seq).to.deep.equal(['dependent', 'foo'])
    await sleep()
    expect(callback.mock.calls).to.have.length(2)
  })

  it('keeps the service available while its provider is updating', async () => {
    const root = new Context()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const provider = root.use({
      provide: ['foo'],
      apply(ctx) {
        ctx.foo = { value: 1 }
        ctx.fiber.on('update', async () => {
          started.resolve()
          await release.promise
        })
      },
    })
    await provider
    const consumer = mock.fn((_ctx: Context) => {})
    const updating = provider.update({})
    await started.promise
    expect(provider.state).to.equal(FiberState.UPDATING)

    // a lookup and a new consumer both see the provider
    expect(root.get('foo')).to.deep.equal({ value: 1 })
    const child = root.inject(['foo'], consumer)
    await child
    expect(consumer.mock.calls).to.have.length(1)

    release.resolve()
    await updating
    await provider
    expect(provider.state).to.equal(FiberState.ACTIVE)
    expect(child.ctx.get('foo')!.value).to.equal(1)
    await root.fiber.dispose()
  })

  it('exposes a loading provider to its own fiber and descendants through ctx.get()', async () => {
    const root = new Context()
    const release = Promise.withResolvers<void>()
    const seen: unknown[] = []
    const provider = root.use({
      provide: ['foo'],
      async apply(ctx) {
        ctx.foo = { value: 1 }
        seen.push(ctx.get('foo'))
        ctx.use((ctx: Context) => {
          seen.push(ctx.get('foo'))
        })
        await release.promise
      },
    })
    await sleep()
    expect(provider.state).to.equal(FiberState.LOADING)
    expect(seen).to.deep.equal([{ value: 1 }, { value: 1 }])

    // other fibers do not see the provider before it is ready
    expect(root.get('foo')).to.be.undefined
    release.resolve()
    await root.fiber.dispose()
  })

  it('exposes an unloading provider to its dependents through ctx.get()', async () => {
    const root = new Context()
    const seen: unknown[] = []
    const provider = root.provide(['foo'], (ctx) => {
      ctx.foo = { value: 1 }
    })
    await provider
    const dependent = root.inject(['foo'], (ctx) => {
      ctx.effect(() => () => {
        seen.push(provider.isReady, ctx.foo, ctx.get('foo'))
      })
    })
    await dependent
    await provider.dispose()
    expect(seen).to.deep.equal([false, { value: 1 }, { value: 1 }])
  })

  it('resolves the exemption of ctx.get() at the def site of a service method', async () => {
    const root = new Context()
    await root.use(Reader)
    const seen: unknown[] = []
    const release = Promise.withResolvers<void>()
    const provider = root.use({
      inject: ['reader'],
      provide: ['foo'],
      async apply(ctx) {
        ctx.foo = { value: 1 }
        // the reader is neither the provider nor its descendant
        seen.push(ctx.reader.read())
        await release.promise
      },
    })
    await sleep()
    expect(provider.state).to.equal(FiberState.LOADING)
    expect(seen).to.deep.equal([undefined])
    release.resolve()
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
    const fiber = root.isolate('foo', label).provide(['foo'], (ctx) => {
      ctx.foo = {}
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

describe('Service.define', () => {
  const schema = <I, O>(parse: (input: I) => O): StandardSchemaV1<I, O> => ({
    '~standard': {
      version: 1 as const,
      vendor: 'test',
      validate: (value: unknown) => ({ value: parse(value as I) }),
    },
  })

  it('registers the service with validated config, inject and intercept metadata', async () => {
    const Config = schema((input: { base?: number } | undefined) => ({
      base: input?.base ?? 10,
    }))
    const Intercept = schema((input: { delta?: number } | undefined) => ({
      delta: input?.delta,
    }))

    class Calc extends Service.define({
      provide: 'foo',
      inject: ['counter'],
      schema: Config,
      interceptSchema: Intercept,
    }) {
      compute() {
        const { delta = 0 } = this[Service.resolveIntercept]()
        return this.config.base + this.ctx.counter.value + delta
      }
    }

    const root = new Context() as Context.Inject<'foo'>
    await root.provide(['counter'], (ctx) => {
      ctx.counter = new Counter(ctx)
    })
    root.get('counter')!.increase()

    const instance = await root.use(Calc, {})
    expect(instance).to.be.instanceOf(Service)
    expect(root.foo).to.be.instanceOf(Calc)
    expect(instance.compute()).to.equal(11)

    const scoped = root.intercept('foo', { delta: 5 } as any) as Context.Inject<'foo'>
    expect(scoped.foo.compute()).to.equal(16)
    await root.fiber.dispose()
  })

  it('preserves config on callable services with [Service.invoke]', async () => {
    const Config = schema((input: { prefix?: string } | undefined) => ({
      prefix: input?.prefix ?? 'hi',
    }))

    class Greeter extends Service.define({
      provide: 'foo',
      schema: Config,
    }) {
      [Service.invoke](name: string) {
        return `${this.config.prefix}, ${name}`
      }
    }

    const root = new Context() as Context.Inject<'foo'>
    const instance = await root.use(Greeter, { prefix: 'hello' })
    expect(instance).to.be.instanceOf(Service)
    expect((root.foo as any)('cordis')).to.equal('hello, cordis')
    await root.fiber.dispose()
  })
})
