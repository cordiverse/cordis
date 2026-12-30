import { Component, Context, FiberState, Service } from '../src/index.ts'
import { expect, describe, it } from 'vitest'
import { mock } from 'node:test'
import { inspect } from 'util'
import { schema } from './utils.ts'

describe('Component', () => {
  it('keeps the root fiber outside the registry even when its component is reused', async () => {
    const root = new Context()
    const { component } = root.fiber
    expect(component.name).toBe('root')
    const child = root.use(component)
    await child
    expect([...root[Context.components].get(component)!]).toEqual([child])
    await child.dispose()
    expect(root[Context.components].has(component)).toBe(false)
  })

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
    expect(fiber.component).to.equal(callback)
  })

  it('apply invalid component', async () => {
    const root = new Context()
    expect(() => root.use(undefined as any)).to.throw()
    expect(() => root.use({} as any)).to.throw()
    expect(() => root.use({ apply: {} } as any)).to.throw()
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

  it('registers definitions sharing an apply function independently', async () => {
    const root = new Context()
    const registry = root[Context.components]
    const calls: unknown[] = []
    const apply = (ctx: Context, config: unknown) => {
      calls.push([ctx.fiber.name, config])
    }
    const a = { name: 'a', apply, schema: schema(() => ({ value: 1 })) }
    const b = { name: 'b', apply, schema: schema(() => ({ value: 2 })) }
    const first = root.use(a, {})
    await first
    const second = root.use(b, {})
    await second
    expect(calls).toEqual([['a', 1], ['b', 2]])
    expect(registry.has(apply)).toBe(false)
    expect([...registry.get(a)!]).to.have.members([first])
    expect([...registry.get(b)!]).to.have.members([second])
  })

  it('tracks membership from a snapshot and subsequent fiber events', async () => {
    const root = new Context()
    const registry = root[Context.components]
    const component = () => {}
    const first = root.use(component)
    const second = root.use(component)
    const snapshot = registry.fibers()
    const members = new Set(snapshot)
    const changes: [boolean, boolean][] = []
    root[Context.events].on('internal/fiber', (fiber) => {
      changes.push([fiber.isDisposed, registry.fibers().includes(fiber)])
      if (fiber.isDisposed) members.delete(fiber)
      else members.add(fiber)
    })
    const third = root.use(() => {})
    registry.replace(component, third.component)
    await first.dispose()
    expect(snapshot).to.have.members([first, second])
    expect(changes).to.deep.equal([[false, true], [true, false]])
    expect([...members]).to.have.members([second, third])
    expect(registry.fibers()).to.have.members([second, third])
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
    expect(root[Context.components].fibers()).to.have.length(3)

    // the effects of the component and its descendants are reverted
    await fiber.dispose()
    expect(root[Context.components].fibers()).to.have.length(0)
    expect(dispose.mock.calls).to.have.length(3)

    // subsequent calls should be noop
    await fiber.dispose()
    expect(root[Context.components].fibers()).to.have.length(0)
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
