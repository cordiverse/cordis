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

  it('property injection', async () => {
    const root = new Context() as Context.Inject<'foo' | 'bar' | 'baz' | 'qux'>

    class Foo extends Service {
      constructor(ctx: Context) {
        super(ctx, 'foo')
      }
    }

    await root.use(Foo)
    await root.use({
      inject: ['foo'],
      provide: ['foo:bar', 'foo:baz'],
      apply(ctx) {
        expect(ctx.foo).to.be.instanceof(Foo)
        ctx.foo.qux = 2
        ctx.foo.bar = 3
        ctx.foo.baz = function () {
          return this
        }
      },
    })

    await root.inject(['foo', 'foo:bar', 'foo:baz'], (ctx) => {
      expect(ctx.foo.qux).to.equal(2)
      expect(ctx.foo.bar).to.equal(3)
      expect(() => ctx[`foo:qux`]).to.throw('cannot get property "foo:qux" without inject')
      expect(ctx[`foo:bar`]).to.equal(3)
      expect(ctx.foo.baz()).to.be.instanceof(Foo)
    })
  })

  it('associated type - service injection', async () => {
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

    interface Session {
      bar(): this
    }

    class Bar extends Service {
      inject = ['foo']

      constructor(ctx: Context) {
        super(ctx, 'bar')
        ctx[Context.services].mixin('bar', {
          answer: 'session:answer',
        })
      }

      answer() {
        return 42
      }
    }

    const root = new Context()
    await root.use(Foo)

    await root.inject(['foo'], async (ctx) => {
      const session = ctx.foo.createSession()
      expect(session).to.be.instanceof(Session)
      expect(session.bar).to.be.undefined

      await ctx.use(Bar)
      await ctx.inject(['bar'], (ctx) => {
        const session = ctx.foo.createSession()
        expect(session).to.be.instanceof(Session)
        expect(session.answer()).to.equal(42)
      })
    })
  })

  it('associated type - accessor injection', async () => {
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

      session() {
        return new Session(this.ctx)
      }
    }

    interface Session {
      bar: number
    }

    interface Bar extends Session {
      secret: number
    }

    class Bar {
      static provide = ['bar']

      constructor(ctx: Context.Inject<never, 'bar'>) {
        ctx.bar = this
        ctx[Context.services].mixin('bar', {
          bar: 'session:bar',
        })
      }

      get bar() {
        return this.secret
      }

      set bar(value: number) {
        this.secret = value + 1
      }
    }

    const root = new Context()
    await root.use(Foo)
    await root.use(Bar)

    await root.inject(['foo'], async (ctx) => {
      const session = ctx.foo.session()
      expect(session).to.be.instanceof(Session)
      expect(() => session.bar).to.throw()

      await ctx.inject(['bar'], (ctx) => {
        const session = ctx.foo.session()
        expect(session.bar).to.be.undefined
        session.bar = 100
        expect(session.bar).to.equal(101)
      })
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
