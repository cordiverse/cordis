import { Context, Service } from '../src/index.ts'
import { expect, describe, it } from 'vitest'

describe('Association', () => {
  it('service injection', async () => {
    const root = new Context() as Context.Inject<'foo' | 'bar' | 'baz' | 'qux'>

    class Foo extends Service {
      qux = 1
      constructor(ctx: Context) {
        super(ctx, 'foo')
      }
    }

    class FooBar extends Service {
      constructor(ctx: Context) {
        super(ctx, 'foo:bar')
      }
    }

    await root.use(Foo)
    const fiber = root.use(FooBar)
    await fiber
    expect(root.foo).to.be.instanceof(Foo)
    expect(root.foo.bar).to.be.instanceof(FooBar)
    expect(root.foo.qux).to.equal(1)
    await fiber.dispose()
    expect(root.foo.bar).to.be.undefined
  })

  it('uses an empty service as a namespace', async () => {
    const root = new Context()
    class Foo extends Service.define({ provide: 'foo' }) {}

    await root.use(Foo)
    await root.inject(['foo'], (ctx) => {
      expect('bar' in ctx.foo).to.equal(false)
      expect(() => ctx.foo.bar).to.throw()
      expect(() => ctx.foo.bar = 1).to.throw()
      expect(ctx.foo.then).to.be.undefined
    })
    await root.use({
      inject: ['foo'],
      provide: ['foo:bar', 'foo:baz'],
      apply(ctx) {
        expect(ctx.foo).to.be.instanceof(Foo)
        ctx.foo.bar = 3
        ctx.foo.baz = function () {
          return this
        }
      },
    })

    await root.inject(['foo'], (ctx) => {
      expect('bar' in ctx.foo).to.equal(true)
      expect(() => ctx.foo.bar).to.throw()
    })
    await root.inject(['foo', 'foo:bar', 'foo:baz'], (ctx) => {
      expect(ctx.foo.bar).to.equal(3)
      expect(ctx['foo:bar']).to.equal(3)
      expect(ctx.foo.baz()).to.be.instanceof(Foo)
    })
  })

  it('resolves services on tracked objects returned by a service', async () => {
    class Session {
      [Service.tracker] = {
        property: 'ctx',
        associate: 'session',
      }

      constructor(public ctx: Context) {}
    }

    class Foo extends Service {
      constructor(ctx: Context) {
        super(ctx, 'foo')
      }

      createSession() {
        return new Session(this.ctx)
      }
    }

    const root = new Context()
    await root.use(Foo)
    await root.provide(['session:answer'], (ctx) => { ctx['session:answer'] = 42 })
    await root.inject(['foo'], (ctx) => {
      expect(() => ctx.foo.createSession().answer).to.throw()
    })
    await root.inject(['foo', 'session:answer'], (ctx) => {
      expect(ctx.foo.createSession().answer).to.equal(42)
    })
  })

  it('keeps own and inherited members when associated services are declared', async () => {
    class Foo extends Service.define({ provide: 'foo' }) {
      bar: number | undefined = undefined

      get baz(): number | undefined {
        return this.bar
      }

      set baz(value: number) {
        this.bar = value + 1
      }
    }

    const root = new Context()
    await root.use(Foo)
    await root.inject(['foo'], async (ctx) => {
      const { foo } = ctx
      expect('bar' in foo).to.equal(true)
      expect('baz' in foo).to.equal(true)
      const provider = root.provide(['foo:bar', 'foo:baz'], (ctx) => {
        ctx['foo:bar'] = 10
        ctx['foo:baz'] = 20
      })
      await provider
      expect(foo.bar).to.be.undefined
      foo.bar = 1
      expect(foo.baz).to.equal(1)
      foo.baz = 2
      expect(foo.bar).to.equal(3)
      expect(ctx.get('foo:bar')).to.equal(10)
      expect(ctx.get('foo:baz')).to.equal(20)
      await provider.dispose()
      expect(foo.baz).to.equal(3)
    })
  })

  it('defines extension properties on the derived instance', async () => {
    class Foo extends Service.define({ provide: 'foo' }) {
      extend() {
        return this[Service.extend]({ bar: 1 })
      }
    }

    const root = new Context()
    await root.use(Foo)
    await root.inject(['foo'], ({ foo }) => {
      expect(foo.extend().bar).to.equal(1)
      expect('bar' in foo).to.equal(false)
    })
  })

  it('associated access follows the service fiber', async () => {
    class Foo extends Service {
      constructor(ctx: Context) {
        super(ctx, 'foo')
      }
    }

    class FooBar extends Service {
      constructor(ctx: Context) {
        super(ctx, 'foo:bar')
      }

      hello() {
        return 'bar'
      }
    }

    class Baz extends Service<Context.Inject<'foo' | 'foo:bar'>> {
      static inject = ['foo', 'foo:bar']

      constructor(ctx: Context.Inject<'foo' | 'foo:bar'>) {
        super(ctx, 'baz')
      }

      probe() {
        return this.ctx.foo.bar.hello()
      }
    }

    class Qux extends Service<Context.Inject<'foo'>> {
      // injects `foo` but not `foo:bar`
      static inject = ['foo']

      constructor(ctx: Context.Inject<'foo'>) {
        super(ctx, 'qux')
      }

      probe() {
        return this.ctx.foo.bar.hello()
      }
    }

    const root = new Context()
    await root.use(Foo)
    await root.use(FooBar)
    await root.use(Baz)
    await root.use(Qux)

    // `ctx.foo.bar` must be governed by the same fiber as `ctx['foo:bar']`,
    // i.e. the service that runs the access, not whoever called it
    expect(root.get('baz')!.probe()).to.equal('bar')
    expect(() => root.get('qux')!.probe()).to.throw('cannot get property "foo:bar" without inject')
    await root.inject(['baz', 'qux'], (ctx) => {
      expect(ctx.baz.probe()).to.equal('bar')
      expect(() => ctx.qux.probe()).to.throw('cannot get property "foo:bar" without inject')
    })
  })

  // https://github.com/cordiverse/cordis/issues/14
  it('inspect', async () => {
    class Foo extends Service {
      constructor(ctx: Context) {
        super(ctx, 'foo')
      }

      bar(arg: any) {
        expect(arg.toString()).to.include('class X')
        this.baz(arg)
      }

      baz(arg: any) {
        expect(arg.toString()).to.include('class X')
      }
    }

    const root = new Context()
    await root.use(Foo)
    class X {}
    root.get('foo')!.bar(X)
  })
})
