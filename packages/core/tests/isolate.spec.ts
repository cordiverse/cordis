import { Context, Service } from '../src/index.ts'
import { expect, describe, it } from 'vitest'
import { mock } from 'node:test'
import { captureErrors, event, EventService, sleep } from './utils.ts'

describe('Isolation', () => {
  it('does not expose own provisions across isolation boundaries', async () => {
    const root = new Context()
    await root.provide(['foo'], async (ctx) => {
      ctx.foo = {}
      expect(ctx.foo).to.be.ok
      const isolated = ctx.isolate('foo')
      expect(() => (isolated as Context.Inject<'foo'>).foo).to.throw('cannot get property "foo" without inject')
      await ctx.use((ctx) => {
        expect(ctx.foo).to.be.ok
      })
      await isolated.use((ctx) => {
        expect(() => (ctx as Context.Inject<'foo'>).foo).to.throw('cannot get property "foo" without inject')
      })
    })
    await root.fiber.dispose()
  })

  it('does not inherit the injected view across isolation boundaries', async () => {
    const root = new Context()
    await root.provide(['foo'], (ctx) => { ctx.foo = { value: 'outer' } })
    const access = (ctx: Context) => {
      try {
        return (ctx as Context.Inject<'foo'>).foo.value
      } catch (error: any) {
        return error.message
      }
    }
    const results: string[] = []
    await root.inject(['foo'], async (ctx) => {
      await ctx.use((ctx) => {
        results.push(access(ctx))
      })
      await ctx.isolate('foo').use((ctx) => {
        results.push(access(ctx))
      })
      // pinning the same realm still derives an isolation of its own
      await ctx.isolate('foo', ctx[Context.isolate].foo).use((ctx) => {
        results.push(access(ctx))
      })
    })
    expect(results).to.deep.equal([
      'outer',
      'cannot get property "foo" without inject',
      'cannot get property "foo" without inject',
    ])
    await root.fiber.dispose()
  })

  it('isolated context', async () => {
    const root = new Context() as Context.Inject<'foo'>
    const callback = mock.fn(() => {})
    const dispose = mock.fn(() => {})
    const component = {
      inject: ['foo'],
      apply: (ctx: Context) => {
        callback()
        return dispose
      },
    }

    await root.use(component).settle()
    const ctx1 = root.isolate('foo') as Context.Inject<'foo'>
    await ctx1.use(component).settle()
    const ctx2 = root.isolate('foo') as Context.Inject<'foo'>
    await ctx2.use(component).settle()

    const provider = root.provide(['foo'], (ctx) => { ctx.foo = { bar: 100 } })
    await provider
    expect(root.foo).to.have.property('bar', 100)
    expect(ctx1.foo).to.be.undefined
    expect(ctx2.foo).to.be.undefined
    await sleep()
    expect(callback.mock.calls).to.have.length(1)
    expect(dispose.mock.calls).to.have.length(0)

    await ctx1.provide(['foo'], (ctx) => { ctx.foo = { bar: 200 } })
    expect(root.foo).to.have.property('bar', 100)
    expect(ctx1.foo).to.have.property('bar', 200)
    expect(ctx2.foo).to.be.undefined
    await sleep()
    expect(callback.mock.calls).to.have.length(2)
    expect(dispose.mock.calls).to.have.length(0)

    await provider.dispose()
    expect(root.foo).to.be.undefined
    expect(ctx1.foo).to.have.property('bar', 200)
    expect(ctx2.foo).to.be.undefined
    await sleep()
    expect(callback.mock.calls).to.have.length(2)
    expect(dispose.mock.calls).to.have.length(1)

    await ctx2.provide(['foo'], (ctx) => { ctx.foo = { bar: 300 } })
    expect(root.foo).to.be.undefined
    expect(ctx1.foo).to.have.property('bar', 200)
    expect(ctx2.foo).to.have.property('bar', 300)
    await sleep()
    expect(callback.mock.calls).to.have.length(3)
    expect(dispose.mock.calls).to.have.length(1)
  })

  it('shared label', async () => {
    const root = new Context() as Context.Inject<'foo'>
    const callback = mock.fn(() => {})
    const dispose = mock.fn(() => {})
    const component = {
      inject: ['foo'],
      apply: (ctx: Context) => {
        callback()
        return dispose
      },
    }

    const label = Symbol('test')
    await root.use(component).settle()
    const ctx1 = root.isolate('foo', label) as Context.Inject<'foo'>
    await ctx1.use(component).settle()
    const ctx2 = root.isolate('foo', label) as Context.Inject<'foo'>
    await ctx2.use(component).settle()
    await sleep()
    expect(callback.mock.calls).to.have.length(0)

    await root.provide(['foo'], (ctx) => { ctx.foo = { bar: 100 } })
    expect(root.foo).to.have.property('bar', 100)
    expect(ctx1.foo).to.be.undefined
    expect(ctx2.foo).to.be.undefined
    await sleep()
    expect(callback.mock.calls).to.have.length(1)
    expect(dispose.mock.calls).to.have.length(0)

    const shared = ctx1.provide(['foo'], (ctx) => { ctx.foo = { bar: 200 } })
    await shared
    expect(root.foo).to.have.property('bar', 100)
    expect(ctx1.foo).to.have.property('bar', 200)
    expect(ctx2.foo).to.have.property('bar', 200)
    await sleep()
    expect(callback.mock.calls).to.have.length(3)
    expect(dispose.mock.calls).to.have.length(0)
    
    await shared.dispose()
    expect(root.foo).to.have.property('bar', 100)
    expect(ctx1.foo).to.be.undefined
    expect(ctx2.foo).to.be.undefined
    await sleep()
    expect(callback.mock.calls).to.have.length(3)
    expect(dispose.mock.calls).to.have.length(2)
  })

  it('isolated event', async () => {
    class Foo extends Service<Context.Inject<'events'>> {
      static inject = ['events']

      constructor(ctx: Context.Inject<'events'>) {
        super(ctx, 'foo')
        this.ctx.events.emit(this, event)
      }
    }

    const root = new Context() as Context.Inject<'events'>
    await root.use(EventService)
    const ctx = root.isolate('foo')
    const outer = mock.fn()
    const inner = mock.fn()
    root.events.on(event, outer)
    ctx.events.on(event, inner)
    await ctx.use(Foo)

    expect(outer.mock.calls).to.have.length(0)
    expect(inner.mock.calls).to.have.length(1)
  })

  it('keeps own provisions separate from the injected view', async () => {
    const root = new Context()
    const errors = captureErrors(root)
    await root.provide(['foo'], (ctx) => { ctx.foo = { value: 'outer' } })
    const fiber = root.inject(['foo'], async (ctx) => {
      const first = ctx.isolate('foo')
      const second = ctx.isolate('foo')
      const provider = first.provide(['foo'], (child) => { child.foo = { value: 'first' } })
      await provider
      await second.provide(['foo'], (child) => { child.foo = { value: 'second' } })

      expect(ctx.foo.value).to.equal('outer')
      expect(first.get('foo').value).to.equal('first')
      expect(second.get('foo').value).to.equal('second')
      await first.inject(['foo'], (ctx) => {
        expect(ctx.foo.value).to.equal('first')
      })
      await second.inject(['foo'], (ctx) => {
        expect(ctx.foo.value).to.equal('second')
      })

      await provider.dispose()
      expect(ctx.foo.value).to.equal('outer')
      expect(first.get('foo')).to.be.undefined
      expect(second.get('foo').value).to.equal('second')
      return () => {
        expect(ctx.foo.value).to.equal('outer')
      }
    })
    await fiber
    await fiber.dispose()
    expect(errors).toHaveLength(0)
    await root.fiber.dispose()
  })
})
