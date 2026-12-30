import { expect, describe, it } from 'vitest'
import { Context, Service } from '../src/index.ts'

describe('Functional Service', () => {
  it('functional service', async () => {
    interface Config {}

    interface Foo {
      (init?: Config): Config
    }

    class Foo extends Service {
      constructor(ctx: Context, public config: Config) {
        super(ctx, 'foo')
      }

      protected [Service.invoke](init?: Config) {
        expect(this.ctx).to.be.instanceof(Context)
        let result = { ...this.config }
        let intercept = this.ctx[Context.intercept]
        while (intercept) {
          Object.assign(result, intercept.foo)
          intercept = Object.getPrototypeOf(intercept)
        }
        Object.assign(result, init)
        return result
      }

      invoke() {
        return this()
      }
    }

    const root = new Context() as Context.Inject<'foo'>
    await root.use(Foo, { a: 1 })

    // access from context
    expect(root.foo()).to.deep.equal({ a: 1 })
    const ctx1 = root.intercept('foo', { b: 2 })
    expect(ctx1.foo()).to.deep.equal({ a: 1, b: 2 })
    const foo1 = ctx1.foo
    expect(foo1).to.be.instanceof(Foo)

    // context traceability
    expect(foo1.invoke()).to.deep.equal({ a: 1, b: 2 })
  })

  it('uses the service shadow when invoking a callable service', async () => {
    class Dependency extends Service {
      constructor(ctx: Context) {
        super(ctx, 'dependency')
      }
    }

    interface Callable {
      (): Dependency
    }

    class Callable extends Service {
      static inject = ['dependency']

      constructor(ctx: Context) {
        super(ctx, 'callable')
      }

      protected [Service.invoke]() {
        return this.ctx['dependency'] as Dependency
      }
    }

    class Outer extends Service {
      static inject = ['callable']

      constructor(ctx: Context) {
        super(ctx, 'outer')
      }

      call() {
        const callable = this.ctx['callable'] as Callable
        return callable()
      }
    }

    const root = new Context()
    await root.use(Dependency)
    await root.use(Callable)
    await root.use(Outer)

    let result!: ReturnType<Outer['call']>
    await root.inject(['outer'], (ctx) => {
      result = ctx['outer'].call()
    })

    expect(result).toBeInstanceOf(Dependency)
  })
})
