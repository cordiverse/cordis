import { Context, Events } from '../src/index.ts'
import { expect, describe, it } from 'vitest'
import { mock } from 'node:test'
import { event, Filter, Session } from './utils.ts'

export function createArray<T>(length: number, create: (index: number) => T) {
  return [...new Array(length).keys()].map(create)
}

function setup() {
  const root = new Context()
  const warn = mock.fn()
  ;(root.logger as any).warn = warn
  return { root, warn }
}

describe('Events', () => {
  it('deprecated dispatch returns bound callbacks that respect later removal', () => {
    const { root } = setup()
    const name = Symbol('legacy')
    const target = {}
    const callback = mock.fn(function (this: object, value: string) {
      expect(this).to.equal(target)
      return value
    })
    const dispose = root.on(name, callback)
    const [invoke] = root.events.dispatch('bail', [target, name])

    expect(invoke('value')).to.equal('value')
    dispose()
    expect(invoke('removed')).to.be.undefined
    expect(callback.mock.calls).to.have.length(1)
  })

  it('deprecated waterfall dispatch continues past a removed callback', () => {
    const { root } = setup()
    const name = Symbol('legacy waterfall')
    const callback = mock.fn()
    const dispose = root.on(name, callback)
    const [invoke] = root.events.dispatch('waterfall', [name])
    const next = mock.fn(() => 'continued')

    dispose()
    expect(invoke('value', next)).to.equal('continued')
    expect(callback.mock.calls).to.have.length(0)
    expect(next.mock.calls).to.have.length(1)
  })

  it('supports symbol event names across dispatch modes', async () => {
    const { root } = setup()
    const event = Symbol('event')
    const callback = mock.fn((value: number) => value)
    const dispose = root.on(event, callback)

    root.emit(event, 1)
    expect(root.bail(event, 2)).to.equal(2)
    expect(await root.serial(event, 3)).to.equal(3)
    await root.parallel(event, 4)
    expect(callback.mock.calls.map(call => call.arguments[0])).to.deep.equal([1, 2, 3, 4])

    dispose()
    root.emit(event, 5)
    expect(callback.mock.calls).to.have.length(4)
  })

  it('supports symbol event names with ctx.once()', () => {
    const { root } = setup()
    const event = Symbol('once')
    const callback = mock.fn()
    root.once(event, callback)

    root.emit(event)
    root.emit(event)
    expect(callback.mock.calls).to.have.length(1)
  })

  it('treats prototype property names as ordinary events', () => {
    const { root } = setup()

    // dispatching an unregistered name must not reach `Object.prototype`
    expect(() => root.emit('toString')).to.not.throw()

    for (const name of ['__proto__', 'toString', 'constructor'] as const) {
      const callback = mock.fn()
      const dispose = root.on(name, callback)

      root.emit(name)
      expect(callback.mock.calls, name).to.have.length(1)
      dispose()
      root.emit(name)
      expect(callback.mock.calls, name).to.have.length(1)
      expect(Reflect.has(root.events['_hooks'], name), name).to.be.false
    }
  })

  it('removes empty event buckets after disposal', () => {
    const { root } = setup()
    const event = Symbol('temporary')
    const first = root.on(event, () => {})
    const second = root.on(event, () => {})

    first()
    expect(Reflect.has(root.events['_hooks'], event)).to.be.true
    second()
    expect(Reflect.has(root.events['_hooks'], event)).to.be.false
  })

  it('ctx.on()', async () => {
    const { root } = setup()
    const callback = mock.fn()
    const dispose = root.on(event, callback)
    root.emit(event)
    expect(callback.mock.calls).to.have.length(1)
    root.emit(event)
    expect(callback.mock.calls).to.have.length(2)
    dispose()
    root.emit(event)
    expect(callback.mock.calls).to.have.length(2)
  })

  it('ctx.once()', async () => {
    const { root } = setup()
    const callback = mock.fn()
    const dispose = root.once(event, callback)
    root.emit(event)
    expect(callback.mock.calls).to.have.length(1)
    root.emit(event)
    expect(callback.mock.calls).to.have.length(1)
    dispose()
    root.emit(event)
    expect(callback.mock.calls).to.have.length(1)
  })

  it('ctx.once() runs once when an earlier listener emits recursively', () => {
    const { root } = setup()
    let nested = false
    root.on(event, () => {
      if (nested) return
      nested = true
      root.emit(event)
    })
    const callback = mock.fn()
    root.once(event, callback)

    root.emit(event)
    expect(callback.mock.calls).to.have.length(1)
  })

  it('ctx.once() runs once across concurrent serial dispatches', async () => {
    const { root } = setup()
    const barrier = Promise.withResolvers<void>()
    root.on(event, () => barrier.promise)
    const callback = mock.fn()
    root.once(event, callback)

    const first = root.serial(event)
    const second = root.serial(event)
    barrier.resolve()
    await Promise.all([first, second])
    expect(callback.mock.calls).to.have.length(1)
  })

  it.each(['emit', 'parallel', 'serial', 'bail'] as const)('%s skips listeners removed during dispatch', async (mode) => {
    const { root } = setup()
    let dispose!: () => void
    root.on(event, () => { dispose() })
    const removed = mock.fn()
    dispose = root.on(event, removed)
    const remaining = mock.fn()
    root.on(event, remaining)

    await (root[mode] as (name: typeof event) => unknown)(event)
    expect(removed.mock.calls).to.have.length(0)
    expect(remaining.mock.calls).to.have.length(1)
  })

  it.each(['emit', 'parallel', 'serial', 'bail'] as const)('%s defers added listeners until the next dispatch', async (mode) => {
    const { root } = setup()
    const added = mock.fn()
    root.on(event, () => { root.on(event, added) })

    await (root[mode] as (name: typeof event) => unknown)(event)
    expect(added.mock.calls).to.have.length(0)
    await (root[mode] as (name: typeof event) => unknown)(event)
    expect(added.mock.calls).to.have.length(1)
  })

  it('skips a listener disposed by an earlier component during dispatch', async () => {
    const { root } = setup()
    let child!: ReturnType<Context['use']>
    root.on(event, async () => { await child.dispose() })
    const removed = mock.fn()
    child = root.use((ctx: Context) => { ctx.on(event, removed) })
    await child

    await root.serial(event)
    expect(removed.mock.calls).to.have.length(0)
  })

  it('waterfall continues past a removed listener', () => {
    const { root } = setup()
    let dispose!: () => void
    root.on('test/waterfall', (value, next) => {
      dispose()
      return value + next()
    })
    const removed = mock.fn<Events['test/waterfall']>((value, next) => value + next())
    dispose = root.on('test/waterfall', removed)
    const remaining = mock.fn<Events['test/waterfall']>((value, next) => value + next())
    root.on('test/waterfall', remaining)
    const terminal = mock.fn(() => 2)

    expect(root.waterfall('test/waterfall', 1, terminal)).to.equal(4)
    expect(removed.mock.calls).to.have.length(0)
    expect(remaining.mock.calls).to.have.length(1)
    expect(terminal.mock.calls).to.have.length(1)
  })

  it('waterfall defers added listeners until the next dispatch', () => {
    const { root } = setup()
    const added = mock.fn<Events['test/waterfall']>((value, next) => value + next())
    root.on('test/waterfall', (value, next) => {
      root.on('test/waterfall', added)
      return next()
    })

    expect(root.waterfall('test/waterfall', 1, () => 2)).to.equal(2)
    expect(added.mock.calls).to.have.length(0)
    expect(root.waterfall('test/waterfall', 1, () => 2)).to.equal(3)
    expect(added.mock.calls).to.have.length(1)
  })

  it('waterfall continues after a recursive dispatch has consumed a once listener', () => {
    const { root } = setup()
    let nested = false
    root.on('test/waterfall', (value, next) => {
      if (!nested) {
        nested = true
        root.waterfall('test/waterfall', value, () => 2)
      }
      return next()
    })
    const once = mock.fn<Events['test/waterfall']>((value, next) => value + next())
    root.once('test/waterfall', once)
    root.on('test/waterfall', (value, next) => value + next())

    expect(root.waterfall('test/waterfall', 1, () => 2)).to.equal(3)
    expect(once.mock.calls).to.have.length(1)
  })

  it('internal/update continues past a removed fiber listener', async () => {
    const { root } = setup()
    const removed = mock.fn()
    const remaining = mock.fn()
    const loaded: number[] = []
    const child = root.use((ctx: Context, config: { n: number }) => {
      loaded.push(config.n)
      let dispose!: () => void
      ctx.on('internal/update', (config, next) => {
        dispose()
        return next()
      })
      dispose = ctx.on('internal/update', (config, next) => {
        removed()
        return next()
      })
      ctx.on('internal/update', (config, next) => {
        remaining()
        return next()
      })
    }, { n: 0 })
    await child

    await child.update({ n: 1 })
    await child.settle()
    expect(removed.mock.calls).to.have.length(0)
    expect(remaining.mock.calls).to.have.length(1)
    expect(loaded).to.deep.equal([0, 1])
  })

  it('ctx.parallel()', async () => {
    const { root } = setup()
    await root.parallel(event)
    const callback = mock.fn()
    root.extend(new Filter(true)).on(event, callback)

    await root.parallel(event)
    expect(callback.mock.calls).to.have.length(1)
    await root.parallel(new Session(false), event)
    expect(callback.mock.calls).to.have.length(1)
    await root.parallel(new Session(true), event)
    expect(callback.mock.calls).to.have.length(2)

    // a rejecting listener must not short-circuit the others
    let settled = false
    const dispose = root.on(event, async () => {
      await new Promise(resolve => setTimeout(resolve, 0))
      settled = true
      throw new Error('async')
    })
    callback.mock.mockImplementation(() => {
      throw new Error('test')
    })
    const error = await root.parallel(event).catch(e => e)
    expect(error).to.be.instanceof(AggregateError)
    expect(error.message).to.equal('one or more listeners of event "custom-event" failed')
    expect(error.errors.map((e: Error) => e.message)).to.have.members(['test', 'async'])
    expect(settled).to.be.true
    dispose()
  })

  it('ctx.parallel() labels symbol events', async () => {
    const { root } = setup()
    const event = Symbol('parallel')
    root.on(event, () => {
      throw new Error('test')
    })
    const error = await root.parallel(event).catch(e => e)
    expect(error).to.be.instanceof(AggregateError)
    expect(error.message).to.equal('one or more listeners of event Symbol(parallel) failed')
  })

  it('ctx.emit()', async () => {
    const { root } = setup()
    root.emit(event)
    const callback = mock.fn()
    root.extend(new Filter(true)).on(event, callback)

    root.emit(event)
    expect(callback.mock.calls).to.have.length(1)
    root.emit(new Session(false), event)
    expect(callback.mock.calls).to.have.length(1)
    root.emit(new Session(true), event)
    expect(callback.mock.calls).to.have.length(2)

    callback.mock.mockImplementation(() => {
      throw new Error('test')
    })
    expect(() => root.emit(event)).to.throw(AggregateError)
  })

  it('ctx.emit() runs every listener and throws synchronous errors together', () => {
    const { root } = setup()
    const callback = mock.fn()
    root.on(event, () => {
      throw new Error('foo')
    })
    root.on(event, callback)
    root.on(event, () => {
      throw new Error('bar')
    })
    let error: any
    try {
      root.emit(event)
    } catch (e) {
      error = e
    }
    expect(error).to.be.instanceof(AggregateError)
    expect(error.message).to.equal('one or more listeners of event "custom-event" failed')
    expect(error.errors.map((e: Error) => e.message)).to.deep.equal(['foo', 'bar'])
    expect(callback.mock.calls).to.have.length(1)
  })

  it('ctx.emit() logs asynchronous errors of listeners', async () => {
    const { root } = setup()
    const reason = new Error('async')
    const fiber = await root.plugin((ctx) => {
      ctx.on(event, async () => {
        throw reason
      })
    })
    const unhandled = mock.fn()
    process.on('unhandledRejection', unhandled)
    try {
      expect(() => root.emit(event)).to.not.throw()
      await new Promise(resolve => setTimeout(resolve, 0))
      const messages = root.logger.buffer.filter(message => message.type === 'error')
      expect(messages.map(message => message.args[0])).to.deep.equal([reason])
      expect(messages[0].fiber?.deref()).to.equal(fiber)
      expect(unhandled.mock.calls).to.have.length(0)
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  it('ctx.serial()', async () => {
    const { root } = setup()
    root.serial(event)
    const callback = mock.fn<(...args: any[]) => any>()
    root.extend(new Filter(true)).on(event, callback)

    root.serial(event)
    expect(callback.mock.calls).to.have.length(1)
    root.serial(new Session(false), event)
    expect(callback.mock.calls).to.have.length(1)
    root.serial(new Session(true), event)
    expect(callback.mock.calls).to.have.length(2)

    const last = mock.fn(() => 'last')
    root.on(event, last)
    callback.mock.mockImplementation(() => null)
    expect(await root.serial(event)).to.equal('last')
    callback.mock.mockImplementation(() => false)
    expect(await root.serial(event)).to.equal(false)
    expect(last.mock.calls).to.have.length(1)

    callback.mock.mockImplementation(() => {
      throw new Error('message')
    })
    await expect(root.serial(event)).rejects.toThrow('message')
  })

  it('ctx.bail()', async () => {
    const { root } = setup()
    root.bail(event)
    const callback = mock.fn<(...args: any[]) => any>()
    root.extend(new Filter(true)).on(event, callback)

    root.bail(event)
    expect(callback.mock.calls).to.have.length(1)
    root.bail(new Session(false), event)
    expect(callback.mock.calls).to.have.length(1)
    root.bail(new Session(true), event)
    expect(callback.mock.calls).to.have.length(2)

    const last = mock.fn(() => 'last')
    root.on(event, last)
    callback.mock.mockImplementation(() => null)
    expect(root.bail(event)).to.equal('last')
    callback.mock.mockImplementation(() => false)
    expect(root.bail(event)).to.equal(false)
    expect(last.mock.calls).to.have.length(1)

    callback.mock.mockImplementation(() => {
      throw new Error('message')
    })
    expect(() => root.bail(event)).to.throw('message')
  })

  it('ctx.waterfall()', async () => {
    const { root } = setup()
    const cb1 = mock.fn<Events['test/waterfall']>((value, next) => value + next())
    root.on('test/waterfall', cb1)
    const cb2 = mock.fn<Events['test/waterfall']>((value, next) => value + next())
    root.on('test/waterfall', cb2)

    expect(root.waterfall('test/waterfall', 1, () => 2)).to.equal(4)
    expect(cb1.mock.calls).to.have.length(1)
    expect(cb2.mock.calls).to.have.length(1)
    cb1.mock.resetCalls()
    cb2.mock.resetCalls()

    const cb3 = mock.fn<Events['test/waterfall']>((value, next) => value)
    root.on('test/waterfall', cb3)
    const cb4 = mock.fn<Events['test/waterfall']>((value, next) => value + next())
    root.on('test/waterfall', cb4)
    expect(root.waterfall('test/waterfall', 1, () => 2)).to.equal(3)
    expect(cb1.mock.calls).to.have.length(1)
    expect(cb2.mock.calls).to.have.length(1)
    expect(cb3.mock.calls).to.have.length(1)
    expect(cb4.mock.calls).to.have.length(0)
    cb1.mock.resetCalls()
    cb2.mock.resetCalls()
    cb3.mock.resetCalls()
    cb4.mock.resetCalls()
  })

  it('ctx.waterfall() rejects duplicate next()', () => {
    const { root } = setup()
    const terminal = mock.fn(() => 2)
    const callback = mock.fn<Events['test/waterfall']>((value, next) => {
      next()
      return next()
    })
    root.on('test/waterfall', callback)

    expect(() => root.waterfall('test/waterfall', 1, terminal)).to.throw('next() called multiple times')
    expect(callback.mock.calls).to.have.length(1)
    expect(terminal.mock.calls).to.have.length(1)
  })

  it('ctx.waterfall() rejects continuations from outer frames', () => {
    const { root } = setup()
    const calls: string[] = []
    let outerNext!: () => number
    root.on('test/waterfall', (value, next) => {
      outerNext = next
      calls.push('first')
      return next()
    })
    root.on('test/waterfall', (value, next) => {
      calls.push('second')
      return next()
    })

    expect(() => root.waterfall('test/waterfall', 1, () => {
      calls.push('terminal')
      return outerNext()
    })).to.throw('next() called multiple times')
    expect(calls).to.deep.equal(['first', 'second', 'terminal'])
  })

  it('ctx.waterfall() rejects duplicate next() after awaiting', async () => {
    const { root } = setup()
    const terminal = mock.fn(() => 2)
    root.on('test/async-waterfall', async (value, next) => {
      const result = await next()
      expect(() => next()).to.throw('next() called multiple times')
      return value + result
    })

    expect(await root.waterfall('test/async-waterfall', 1, terminal)).to.equal(3)
    expect(terminal.mock.calls).to.have.length(1)
  })

  it('ctx.waterfall() supports nested async calls', async () => {
    const { root } = setup()
    const terminal = mock.fn(() => 2)
    const callback = mock.fn<Events['test/async-waterfall']>(async (value, next) => {
      const result = await next()
      if (value === 1) {
        return result + await root.waterfall('test/async-waterfall', 2, terminal)
      }
      return result
    })
    root.on('test/async-waterfall', callback)

    expect(await root.waterfall('test/async-waterfall', 1, terminal)).to.equal(4)
    expect(callback.mock.calls).to.have.length(2)
    expect(terminal.mock.calls).to.have.length(2)
  })

  describe('internal/update', () => {
    it('does not accumulate across reloads', async () => {
      const { root } = setup()
      const calls: number[] = []
      const fiber = root.use((ctx: Context, _: { n: number }) => {
        ctx.on('internal/update', (config, next) => {
          calls.push(config.n)
          return next()
        })
      }, { n: 0 })

      await fiber
      await fiber.update({ n: 1 })
      await fiber.settle()
      await fiber.update({ n: 2 })
      await fiber.settle()
      await fiber.update({ n: 3 })
      await fiber.settle()
      expect(calls).to.deep.equal([1, 2, 3])
    })

    it('can be disposed explicitly', async () => {
      const { root } = setup()
      const calls: number[] = []
      let dispose!: () => void
      const fiber = root.use((ctx: Context, _: { n: number }) => {
        dispose = ctx.on('internal/update', (config, next) => {
          calls.push(config.n)
          return next()
        })
      }, { n: 0 })

      await fiber
      dispose()
      await fiber.update({ n: 1 })
      expect(calls).to.deep.equal([])
    })

    it('runs prepended listeners first', async () => {
      const { root } = setup()
      const order: string[] = []
      let dispose!: () => void
      const fiber = root.use((ctx: Context, _: { n: number }) => {
        const listen = (name: string, prepend?: boolean) => {
          return ctx.on('internal/update', (config, next) => {
            order.push(name)
            return next()
          }, { prepend })
        }
        listen('a')
        dispose = listen('b', true)
        listen('c')
        listen('d', true)
      }, { n: 0 })

      await fiber
      await fiber.update({ n: 1 })
      await fiber.settle()
      expect(order).to.deep.equal(['d', 'b', 'a', 'c'])

      order.length = 0
      dispose()
      await fiber.update({ n: 2 })
      await fiber.settle()
      expect(order).to.deep.equal(['d', 'a', 'c'])
    })

    it('global listeners are not tied to a child fiber reload', async () => {
      const { root } = setup()
      const globalCalls: number[] = []
      const localCalls: number[] = []
      root.on('internal/update', (config, next) => {
        globalCalls.push(config.n)
        return next()
      }, { global: true })

      const fiber = root.use((ctx: Context, _: { n: number }) => {
        ctx.on('internal/update', (config, next) => {
          localCalls.push(config.n)
          return next()
        })
      }, { n: 0 })

      await fiber
      await fiber.update({ n: 1 })
      await fiber.settle()
      await fiber.update({ n: 2 })
      await fiber.settle()
      expect(globalCalls).to.deep.equal([1, 2])
      expect(localCalls).to.deep.equal([1, 2])
    })
  })
})
