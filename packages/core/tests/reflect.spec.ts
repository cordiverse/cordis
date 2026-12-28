import { expect, describe, it } from 'vitest'
import { mock } from 'node:test'
import { types } from 'node:util'
import { Context, FiberState } from '../src/index.ts'
import { captureErrors } from './utils.ts'

describe('Reflect', () => {
  it('Context.is()', () => {
    class SubContext extends Context {}

    expect(Context.is(new SubContext())).to.equal(true)
  })

  it('access check', async () => {
    const root = new Context()

    await root.use((ctx) => {
      expect(() => ctx['prototype']).to.not.throw()
      expect(() => ctx.constructor).to.not.throw()
      expect(() => (ctx as Context.Inject<'bar'>).bar).to.throw('cannot get property "bar" without inject')
      expect(() => (ctx as Context.Inject<never, 'bar'>).bar = 0).to.throw('cannot set property "bar" without provide')
    })

    await root.use((ctx) => {
      expect(() => (ctx as Context.Inject<never, 'foo'>).foo = 0).to.throw('cannot set property "foo" without provide')
      expect(() => ctx.provide('foo')).to.not.throw()
      expect(() => ctx.provide('foo')).to.throw('service "foo" has been registered at <root>')
      expect(() => (ctx as Context.Inject<never, 'foo'>).foo = 0).to.not.throw()
    })
  })

  it('service injection', async () => {
    const root = new Context()
    root[Context.services].mixin('foo', ['bar'])
    root.provide('foo')
    root.set('foo', { bar: 1 })

    // foo is a service
    expect(root.get('foo')).to.be.ok
    // bar is a mixin
    expect(root.get('bar')).to.be.undefined
    // baz is a property
    expect(root.extend({ baz: 1 }).get('baz')).to.be.undefined

    root.inject(['foo'], (ctx) => {
      ctx.extend({ baz: 2 }).use((ctx) => {
        expect((ctx as any).baz).to.equal(2)
      })
    })
  })

  it('access error', async () => {
    const root = new Context()
    root.provide('foo')
    root.set('foo', { bar: 1 })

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
    root.provide('foo')
    root.set('foo', { bar: 1 })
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
    root[Context.components].on('status', (fiber) => {
      if (fiber === fiber1 && fiber.state === FiberState.LOADING) {
        fiber2.dispose()
      }
    })

    root.provide('foo', {})
    await fiber1
    expect(apply.mock.calls.map(call => call.arguments[1].id)).to.deep.equal([1])
    expect(fiber2.state).to.equal(FiberState.DISPOSED)
    await root.fiber.dispose()
  })
})
