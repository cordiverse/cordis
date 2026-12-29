import { Context, Service, symbols } from '../src/index.ts'
import { describe, expect, it } from 'vitest'
import { captureErrors } from './utils.ts'

describe('Traceable caller', () => {
  it('keeps caller metadata separate from the service shadow', async () => {
    let innerOrigin: Context
    let outerOrigin: Context

    class Inner extends Service {
      constructor(ctx: Context) {
        super(ctx, 'inner')
        innerOrigin = ctx
      }

      inspect() {
        return {
          caller: (this as any)[symbols.caller] as Context,
          shadow: this.ctx[symbols.shadow] as Context,
        }
      }
    }

    class Outer extends Service {
      static inject = ['inner']

      constructor(ctx: Context) {
        super(ctx, 'outer')
        outerOrigin = ctx
      }

      inspect() {
        const result = (this.ctx['inner'] as Inner).inspect()
        return {
          ...result,
          outerShadow: this.ctx[symbols.shadow] as Context,
        }
      }
    }

    const root = new Context()
    await root.use(Inner)
    await root.use(Outer)

    let result!: ReturnType<Outer['inspect']>
    await root.inject(['outer'], (ctx) => {
      result = ctx['outer'].inspect()
    })

    expect(result.caller).toBe(outerOrigin!)
    expect(result.shadow).toBe(innerOrigin!)
    expect(result.outerShadow).toBe(outerOrigin!)

    // accessing the service from root must not collapse the shadow
    const direct = root['outer'].inspect()
    expect(direct.caller).toBe(outerOrigin!)
    expect(direct.shadow).toBe(innerOrigin!)
    expect(direct.outerShadow).toBe(outerOrigin!)
  })

  it('keeps the def site of a service read through ctx.get()', async () => {
    let outerOrigin: Context

    class Inner extends Service {
      constructor(ctx: Context) {
        super(ctx, 'inner')
      }

      inspect() {
        return (this as any)[symbols.caller] as Context
      }
    }

    class Outer extends Service {
      constructor(ctx: Context) {
        super(ctx, 'outer')
        outerOrigin = ctx
      }

      inspect() {
        return (this.ctx.get('inner') as Inner).inspect()
      }
    }

    const root = new Context()
    await root.use(Inner)
    await root.use(Outer)

    let caller!: Context
    await root.inject(['outer'], (ctx) => {
      caller = ctx['outer'].inspect()
    })
    expect(caller).toBe(outerOrigin!)
  })

  it('applies the service inject when entered from root', async () => {
    class Inner extends Service {
      constructor(ctx: Context) {
        super(ctx, 'inner')
      }

      hello() {
        return 'hello'
      }
    }

    class Outer extends Service {
      // deliberately does not inject `inner`
      constructor(ctx: Context) {
        super(ctx, 'outer')
      }

      probe() {
        return (this.ctx['inner'] as Inner).hello()
      }
    }

    const root = new Context()
    await root.use(Inner)
    await root.use(Outer)

    const message = 'cannot get property "inner" without inject'
    expect(() => root['outer'].probe()).toThrow(message)
    await root.inject(['outer'], (ctx) => {
      expect(() => ctx['outer'].probe()).toThrow(message)
    })
  })

  it('resolves dependencies through a captured shadow', async () => {
    class Inner extends Service {
      constructor(ctx: Context) {
        super(ctx, 'inner')
      }

      hello() {
        return 'hello'
      }
    }

    // a plain object handed out by a service, capturing its `this.ctx`
    class Holder {
      [Service.tracker] = {
        property: 'ctx',
      }

      constructor(public ctx: Context) {}

      probe() {
        return [(this.ctx['outer'] as Outer).tag(), (this.ctx['inner'] as Inner).hello()]
      }

      depth() {
        let depth = 0
        let cursor: any = this.ctx
        while (cursor?.[symbols.shadow]) {
          depth += 1
          cursor = cursor[symbols.shadow]
        }
        return depth
      }
    }

    class Outer extends Service {
      static inject = ['inner']

      constructor(ctx: Context) {
        super(ctx, 'outer')
      }

      tag() {
        return 'outer'
      }

      create() {
        return new Holder(this.ctx)
      }
    }

    const root = new Context()
    await root.use(Inner)
    await root.use(Outer)

    // the holder's own ctx is a shadow, but the shadow it is accessed through
    // must stay exactly one level deep
    expect((root['outer'] as Outer).create().probe()).toEqual(['outer', 'hello'])
    expect((root['outer'] as Outer).create().depth()).toBe(1)
    await root.inject(['outer'], (ctx) => {
      expect((ctx['outer'] as Outer).create().probe()).toEqual(['outer', 'hello'])
      expect((ctx['outer'] as Outer).create().depth()).toBe(1)
    })
  })

  it('resolves same-name own provisions at their definition sites', async () => {
    const first = Symbol('first')
    const second = Symbol('second')
    class Probe extends Service<Context.Inject<'foo'>> {
      constructor(ctx: Context, public tag: string) {
        super(ctx as Context.Inject<'foo'>, 'foo')
      }

      inspect() {
        return [this.ctx.foo.tag, this.ctx[Context.isolate].foo]
      }
    }

    class Relay extends Service<Context.Inject<'foo'>> {
      static inject = ['foo']

      constructor(ctx: Context.Inject<'foo'>) {
        super(ctx, 'relay')
      }

      inspect() {
        return this.ctx.foo.inspect()
      }
    }

    const root = new Context()
    await root.isolate('foo', first).use(Probe, 'first')
    await root.isolate('foo', second).use(Probe, 'second')
    await root.isolate('foo', first).use(Relay)
    // The use site changes, while the definition sites of the relay and the
    // probe it injects stay in the first realm.
    expect((root.isolate('foo', second)['relay'] as Relay).inspect()).toEqual(['first', second])
    expect(root.isolate('foo', second).get('foo')!.inspect()).toEqual(['second', second])
    await root.fiber.dispose()
  })

  it('keeps unchecked access for objects created with the root ctx', async () => {
    class Inner extends Service {
      constructor(ctx: Context) {
        super(ctx, 'inner')
      }

      hello() {
        return 'hello'
      }
    }

    // The definition site is the root, which cannot declare `inject`.
    class Rooted {
      [Service.tracker] = {
        property: 'ctx',
      }

      constructor(public ctx: Context) {}

      probe() {
        return (this.ctx['inner'] as Inner).hello()
      }
    }

    const root = new Context()
    await root.use(Inner)
    await root.provide(['rooted'], (ctx) => { ctx.rooted = new Rooted(root) })

    expect((root['rooted'] as Rooted).probe()).toBe('hello')
  })

  it('exposes the caller without preserving shadow for noShadow services', async () => {
    let outerOrigin: Context

    class Probe {
      [Service.tracker] = {
        property: 'ctx',
        noShadow: true,
      }

      constructor(public ctx: Context) {}

      inspect() {
        return {
          caller: (this as any)[symbols.caller] as Context,
          shadow: this.ctx[symbols.shadow] as Context | undefined,
        }
      }
    }

    class Outer extends Service {
      static inject = ['probe']

      constructor(ctx: Context) {
        super(ctx, 'outer')
        outerOrigin = ctx
      }

      inspect() {
        return (this.ctx['probe'] as Probe).inspect()
      }
    }

    const root = new Context()
    await root.provide(['probe'], (ctx) => { ctx.probe = new Probe(root) })
    await root.use(Outer)

    let result!: ReturnType<Outer['inspect']>
    await root.inject(['outer'], (ctx) => {
      result = ctx['outer'].inspect()
    })

    expect(result.caller).toBe(outerOrigin!)
    expect(result.shadow).toBeUndefined()
  })

  it('exposes the caller to callable services', async () => {
    let outerOrigin: Context

    interface Callable {
      (): Context
    }

    class Callable extends Service {
      constructor(ctx: Context) {
        super(ctx, 'callable')
      }

      protected [Service.invoke]() {
        return (this as any)[symbols.caller] as Context
      }
    }

    class Outer extends Service {
      static inject = ['callable']

      constructor(ctx: Context) {
        super(ctx, 'outer')
        outerOrigin = ctx
      }

      call() {
        return (this.ctx['callable'] as Callable)()
      }
    }

    const root = new Context()
    await root.use(Callable)
    await root.use(Outer)

    let caller!: Context
    await root.inject(['outer'], (ctx) => {
      caller = ctx['outer'].call()
    })

    expect(caller).toBe(outerOrigin!)
  })

  it('strips service shadow before creating components', async () => {
    class Loader extends Service {
      constructor(ctx: Context) {
        super(ctx, 'loader')
      }

      load(component: any) {
        return this.ctx.use(component)
      }
    }

    class Server extends Service {
      constructor(ctx: Context) {
        super(ctx, 'server')
      }
    }

    let injected = false
    function Consumer(ctx: Context) {
      return ctx.inject(['server'], ({ server }: any) => {
        injected = server instanceof Server
      })
    }

    const root = new Context()
    const errors = captureErrors(root)
    await root.use(Loader)
    await root.inject(['loader'], async (ctx) => {
      const loader = ctx['loader'] as any
      await loader.load(Server)
      await loader.load(Consumer)
    })

    expect(injected).toBe(true)
    expect(errors).toHaveLength(0)
  })

  it('keeps the def site when a service derives from its own ctx', async () => {
    let outerOrigin: Context

    class Inner extends Service {
      constructor(ctx: Context) {
        super(ctx, 'inner')
      }

      inspect() {
        return (this as any)[symbols.caller] as Context
      }
    }

    class Outer extends Service {
      static inject = ['inner']

      constructor(ctx: Context) {
        super(ctx, 'outer')
        outerOrigin = ctx
      }

      derive() {
        const derived = this.ctx.extend({ tag: 'derived' })
        return {
          tag: (derived as any).tag,
          caller: (derived['inner'] as Inner).inspect(),
        }
      }
    }

    const root = new Context()
    await root.plugin(Inner)
    await root.plugin(Outer)

    let result!: ReturnType<Outer['derive']>
    await root.inject(['outer'], (ctx) => {
      result = (ctx['outer'] as Outer).derive()
    })

    // `this.ctx` is a shadow inside a service method; deriving from it must keep
    // the def site, or the derived ctx resolves services from the wrong site
    expect(result.tag).toBe('derived')
    expect(result.caller).toBe(outerOrigin!)
  })

  it('preserves the new caller context when re-tracing an existing traceable proxy', async () => {
    const events: string[] = []

    class Resource extends Service<{ tag?: string }> {
      constructor(ctx: Context) {
        super(ctx, 'resource')
      }

      acquire() {
        const tag = this[Service.resolveIntercept]().tag ?? 'none'
        this.ctx.effect(() => () => {
          events.push(`dispose:${tag}`)
        })
        return tag
      }
    }

    const root = new Context()
    await root.use(Resource)

    const fiberA = root.intercept('resource', { tag: 'a' }).inject(['resource'], async (ctxA) => {
      const proxiedA = ctxA['resource'] as Resource
      const fiberB = root.intercept('resource', { tag: 'b' }).use((ctxB) => {
        // Event listeners re-trace arguments through `ServiceRegistry._bind` -> `getTraceable`.
        ;(ctxB as any).on('retrace-test', (svc: Resource) => {
          expect(svc.acquire()).toBe('b')
        })
      })
      await fiberB

      ;(ctxA as any).emit('retrace-test', proxiedA)
      expect(events).toEqual([])

      // Disposing B must run the effect registered during the re-traced call, not wait for A.
      await fiberB.dispose()
      expect(events).toEqual(['dispose:b'])
    })
    await fiberA
    await fiberA.dispose()
    await root.fiber.dispose()
  })

  it('caches traceable proxies and invalidates on method, ctx, and tracker changes', async () => {
    class CacheProbe extends Service<{ step?: number }> {
      value = 10
      constructor(ctx: Context) {
        super(ctx, 'cacheProbe')
      }

      read() {
        return { value: this.value, step: this[Service.resolveIntercept]().step ?? 0 }
      }

      get doubled() {
        return this.value * 2 + (this[Service.resolveIntercept]().step ?? 0)
      }

      write(next: number) {
        this.value = next
      }
    }

    const root = new Context()
    await root.use(CacheProbe)

    await root.inject({ cacheProbe: { step: 1 } } as any, (owner) => {
      expect(owner['cacheProbe']).toBe(owner['cacheProbe'])
      expect(Reflect.get(owner['cacheProbe'], 'read')).toBe(Reflect.get(owner['cacheProbe'], 'read'))

      const a = owner.intercept('cacheProbe', { step: 2 })['cacheProbe'] as CacheProbe
      const b = owner.intercept('cacheProbe', { step: 5 })['cacheProbe'] as CacheProbe
      expect(a).not.toBe(b)
      expect(a.read()).toEqual({ value: 10, step: 2 })
      expect(b.read()).toEqual({ value: 10, step: 5 })
      expect(Reflect.set(a, 'ctx', owner)).toBe(false)

      // Monkey-patching a method invalidates by function identity; detached calls keep `thisArg`.
      const original = Reflect.get(a, symbols.original) as CacheProbe
      original.read = () => ({ value: 999, step: 0 })
      expect(a.read().value).toBe(999)

      const fake = { value: 0 }
      ;(Reflect.get(a, 'write') as (this: { value: number }, next: number) => void).call(fake, 77)
      expect(fake.value).toBe(77)

      // Derived receiver via `Object.create(proxy)` falls back to uncached shadow semantics.
      const derived = Object.create(b) as CacheProbe
      expect(derived.doubled).toBe(25)
      derived.value = 55
      expect(derived.value).toBe(55)
    })

    // Tracker replacement and `ctx` reassignment invalidate cached shadow/proxy.
    const ctxA = root.extend({ tag: 'a' })
    const ctxB = root.extend({ tag: 'b' })
    const holder: Record<string | symbol, any> = {
      ctx: ctxA,
      [Service.tracker]: { property: 'ctx' },
      readDefSite() {
        return Reflect.get(this.ctx, symbols.shadow)
      },
    }
    root.provide('holder', holder)
    const p1 = root['holder'] as typeof holder
    expect(p1.readDefSite()).toBe(ctxA)
    holder.ctx = ctxB
    expect(p1.readDefSite()).toBe(ctxB)
    holder[Service.tracker] = { property: 'ctx' }
    expect(root['holder']).not.toBe(p1)

    await root.fiber.dispose()
  })
})
