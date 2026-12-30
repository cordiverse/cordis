import { expect, describe, it } from 'vitest'
import { mock } from 'node:test'
import { types } from 'node:util'
import { Context, FiberState } from '../src/index.ts'

describe('Reflect', () => {
  it('Context.is()', () => {
    class SubContext extends Context {}

    expect(Context.is(new SubContext())).to.equal(true)
  })

  it('shares registries across contexts while resolving services in the caller realm', async () => {
    const root = new Context()
    const scoped = root.isolate('foo')
    expect(scoped[Context.components]).toBe(root[Context.components])
    expect(scoped[Context.services]).toBe(root[Context.services])
    await root.provide(['foo'], ctx => { ctx.set('foo', 1) })
    await scoped.provide(['foo'], ctx => { ctx.set('foo', 2) })
    expect(root.get('foo')).toBe(1)
    expect(scoped.get('foo')).toBe(2)
    await root.fiber.dispose()
  })

  it('intercepts service access through the context event bus', async () => {
    const root = new Context()
    const listener = root.use(ctx => {
      ctx[Context.events].on('internal/set', (caller, name, value, error, next) => {
        if (name === 'foo') return caller.set(name, value + 1)
        return next()
      })
      ctx[Context.events].on('internal/get', (caller, name, error, next) => {
        return name === 'foo' ? next() * 2 : next()
      })
    })
    await listener
    await root.provide(['foo'], ctx => { ctx.foo = 2 })
    await root.inject(['foo'], async ctx => {
      expect(ctx.foo).toBe(6)
      await listener.dispose()
      expect(ctx.foo).toBe(3)
    })
    await root.fiber.dispose()
  })

  it('access check', async () => {
    const root = new Context()

    await root.use((ctx) => {
      expect(() => ctx['prototype']).to.not.throw()
      expect(() => ctx.constructor).to.not.throw()
      expect(() => (ctx as Context.Inject<'bar'>).bar).to.throw('cannot get property "bar" without inject')
      expect(() => (ctx as Context.Inject<never, 'bar'>).bar = 0).to.throw('cannot set property "bar" without provide')
    })

    await root.provide(['foo'], (ctx) => {
      expect(() => ctx.foo = 0).to.not.throw()
      expect(ctx.foo).to.equal(0)
    })
  })

  it('distinguishes services from context properties', async () => {
    const root = new Context()
    await root.provide(['foo'], (ctx) => { ctx.set('foo', { bar: 1 }) })

    expect(root.get('foo')).to.be.ok
    await Context.extend(root, { baz: 2 }).use((ctx) => {
      const child = ctx as Context & { baz: number }
      expect(child.baz).to.equal(2)
      child.baz = 3
      expect(child.baz).to.equal(3)
      expect(ctx.get('baz')).to.be.undefined
    })
  })

  it('access error', async () => {
    const root = new Context()
    await root.provide(['foo'], (ctx) => { ctx.set('foo', { bar: 1 }) })

    function capture(callback: () => void) {
      try {
        callback()
      } catch (error) {
        return error as Error
      }
      throw new Error('expected an access error')
    }

    function getBar(ctx: Context) {
      return (ctx as Context.Inject<'bar'>).bar
    }

    function setBar(ctx: Context) {
      ;(ctx as Context.Inject<never, 'bar'>).bar = 0
    }

    const fiber = root.inject(['foo'], (ctx) => {
      for (const [name, callback] of [['getBar', getBar], ['setBar', setBar]] as const) {
        const error = capture(() => callback(ctx))
        expect(types.isNativeError(error)).to.equal(true)
        expect(error.stack!.split('\n')[1]).to.match(new RegExp(`^\\s+at ${name} `))
      }
    })
    await fiber
    await fiber.dispose()

    function getFoo() {
      return (fiber.ctx as Context.Inject<'foo'>).foo
    }

    const error = capture(getFoo)
    expect(types.isNativeError(error)).to.equal(true)
    expect(error.message).to.equal('cannot get required service "foo" in inactive context')
    expect(error.stack!.split('\n')[1]).to.match(/^\s+at getFoo /)
  })

  it('service inject leak', async () => {
    const root = new Context()
    await root.provide(['foo'], (ctx) => { ctx.set('foo', { bar: 1 }) })
    const fiber = root.inject(['foo'], () => {})
    await fiber
    expect((fiber.ctx as Context.Inject<'foo'>).foo).to.be.ok
    await fiber.dispose()
    expect(() => (fiber.ctx as Context.Inject<'foo'>).foo).to.throw('cannot get required service "foo" in inactive context')
  })

  it('does not load a fiber disposed during service notification', async () => {
    const root = new Context()
    const apply = mock.fn((ctx: Context, config: { id: number }) => {})
    const component = { inject: ['foo'], apply }
    const fiber1 = root.use(component, { id: 1 })
    const fiber2 = root.use(component, { id: 2 })
    root[Context.events].on('internal/status', (fiber) => {
      if (fiber === fiber1 && fiber.state === FiberState.LOADING) {
        fiber2.dispose()
      }
    })

    await root.provide(['foo'], (ctx) => { ctx.foo = {} })
    await fiber1
    expect(apply.mock.calls.map(call => call.arguments[1].id)).to.deep.equal([1])
    expect(fiber2.state).to.equal(FiberState.DISPOSED)
    await root.fiber.dispose()
  })
})
