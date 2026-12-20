import { Component, Context, FiberState, Service } from '../src/index.ts'
import { expect, describe, it } from 'vitest'
import { mock } from 'node:test'
import { inspect } from 'util'

describe('Component', () => {
  it('apply functional component', async () => {
    const root = new Context()
    const callback = mock.fn()
    const options = { foo: 'bar' }
    await root.use(callback, options)

    expect(callback.mock.calls).to.have.length(1)
    expect(callback.mock.calls[0].arguments[1]).to.deep.equal(options)
  })

  it('apply object component', async () => {
    const root = new Context()
    const callback = mock.fn()
    const options = { bar: 'foo' }
    const component = Component.define({
      name: 'test-object',
      apply(ctx, config: { bar: string }) {
        callback(ctx, config)
      },
    })
    await root.use(component, options)

    expect(callback.mock.calls).to.have.length(1)
    expect(callback.mock.calls[0].arguments[1]).to.deep.equal(options)
    expect(Component.define(component)).to.equal(component)
  })

  it('apply component through deprecated ctx.plugin()', async () => {
    const root = new Context()
    const callback = mock.fn()
    const options = { foo: 'bar' }
    const fiber = root.plugin(callback, options)
    await fiber

    expect(callback.mock.calls).to.have.length(1)
    expect(callback.mock.calls[0].arguments[1]).to.deep.equal(options)
    expect(fiber.runtime).to.equal(root[Context.components].get(callback))
  })

  it('apply invalid component', async () => {
    const root = new Context()
    expect(() => root.use(undefined as any)).to.throw()
    expect(() => root.use({} as any)).to.throw()
    expect(() => root.use({ apply: {} } as any)).to.throw()
  })

  it('not running context', async () => {
    const root = new Context()
    const callback = mock.fn()
    const fiber = root.use((ctx) => {
      return () => {
        expect(() => ctx.use(callback)).to.throw('not running')
        expect(() => ctx.effect(() => () => {})).to.throw('not running')
      }
    })
    await fiber.dispose()
    expect(callback.mock.calls).to.have.length(0)
  })

  it('context inspect', async () => {
    const root = new Context()

    expect(inspect(root)).to.equal('Context <root>')

    await root.use((ctx) => {
      expect(inspect(ctx)).to.equal('Context <root>')
    })

    await root.use(function foo(ctx) {
      expect(inspect(ctx)).to.equal('Context <foo>')
    })

    await root.use({
      name: 'bar',
      apply: (ctx) => {
        expect(inspect(ctx)).to.equal('Context <bar>')
      },
    })

    await root.use(class Qux {
      constructor(ctx: Context) {
        expect(inspect(ctx)).to.equal('Context <Qux>')
      }
    })
  })

  it('ctx[Context.components]', () => {
    // make coverage happy
    const root = new Context()
    root[Context.components].keys()
    root[Context.components].values()
    root[Context.components].entries()
    root[Context.components].forEach(() => {})
  })

  it('nested components', async () => {
    const component = async (ctx: Context) => {
      ctx.effect(() => dispose)
      await ctx.use(async (ctx) => {
        ctx.effect(() => dispose)
        await ctx.use((ctx) => {
          ctx.effect(() => dispose)
        })
      })
    }

    const root = new Context()
    const dispose = mock.fn()
    root.effect(() => dispose)
    const fiber = root.use(component)
    await fiber
    expect(dispose.mock.calls).to.have.length(0)
    expect([...root[Context.components].keys()]).to.have.length(3)

    // the effects of the component and its descendants are reverted
    await fiber.dispose()
    expect([...root[Context.components].keys()]).to.have.length(0)
    expect(dispose.mock.calls).to.have.length(3)

    // subsequent calls should be noop
    await fiber.dispose()
    expect([...root[Context.components].keys()]).to.have.length(0)
    expect(dispose.mock.calls).to.have.length(3)
  })

  it('keeps fiber identities when disposing the root and its children', async () => {
    const root = new Context()
    const dispose = mock.fn()
    const fiber = root.use(() => dispose)
    await fiber
    const { id } = fiber
    expect(root.fiber.id).to.equal(0)
    expect(id).to.not.equal(root.fiber.id)
    expect(dispose.mock.calls).to.have.length(0)
    expect(root.fiber.getEffects().length).to.equal(1)
    for (let i = 0; i < 2; i++) {
      await root.fiber.dispose()
      expect(root.fiber.id).to.equal(0)
      expect(root.fiber.state).to.equal(FiberState.ACTIVE)
      expect(fiber.id).to.equal(id)
      expect(fiber.state).to.equal(FiberState.DISPOSED)
      expect(dispose.mock.calls).to.have.length(1)
      expect(root.fiber.getEffects().length).to.equal(0)
    }
    expect(root.use(() => {}).id).to.not.equal(id)
  })

  it('Service.init', async () => {
    const start = mock.fn()
    const stop = mock.fn()

    class Foo {
      [Service.init]() {
        start()
        return stop
      }
    }

    const root = new Context()
    const fiber = root.use(Foo)
    await fiber
    expect(start.mock.calls).to.have.length(1)
    expect(stop.mock.calls).to.have.length(0)
    await fiber.dispose()
    expect(start.mock.calls).to.have.length(1)
    expect(stop.mock.calls).to.have.length(1)
  })
})
