import { Context, EventEmitter, FiberError, mixin, Service } from '../src/index.ts'
import { expect, describe, it } from 'vitest'
import { mock } from 'node:test'
import { captureErrors, event, Events, EventService, Filter, Session } from './utils.ts'

export function createArray<T>(length: number, create: (index: number) => T) {
  return [...new Array(length).keys()].map(create)
}

async function setup() {
  const root = new Context() as Context.Inject<'events'>
  await root.use(EventService)
  return { root }
}

interface TickEvents {
  tick(value: number): void
  each(value: number): void
}

class Ticker extends Service {
  items: number[] = []
  events: EventEmitter<TickEvents>

  static {
    mixin<EventEmitter>(this.prototype, 'events', ['on'])
  }

  constructor(ctx: Context, options?: EventEmitter.Options) {
    super(ctx, 'ticker')
    this.events = new EventEmitter(ctx, options)
  }

  tick(value: number) {
    this.events.emit('tick', value)
  }

  create() {
    return new Plain(this.ctx)
  }
}

interface Ticker extends Pick<EventEmitter<TickEvents>, 'on'> {}

declare module '../src/index.ts' {
  interface Services {
    ticker: Ticker
  }
}

class Plain {
  events: EventEmitter<TickEvents>

  static {
    mixin<EventEmitter>(this.prototype, 'events', ['on', 'once'])
  }

  constructor(ctx: Context, options?: EventEmitter.Options) {
    this.events = new EventEmitter(ctx, options)
  }

  tick(value: number) {
    this.events.emit('tick', value)
  }
}

// the contexts of the listeners of `name`, as passed to `[Context.filter]`
function getContexts(events: Pick<EventEmitter<any>, 'emit'>, name: string) {
  const contexts: Context[] = []
  events.emit({
    [Context.filter]: (ctx: Context) => {
      contexts.push(ctx)
      return false
    },
  }, name)
  return contexts
}

// the listener of `name` belongs to `caller`, and is removed when the fiber of `caller` unloads
async function expectOwner(events: Pick<EventEmitter<any>, 'emit'>, name: string, caller: Context) {
  const contexts = getContexts(events, name)
  expect(contexts).to.have.length(1)
  expect(contexts[0]).to.equal(caller)
  await caller.fiber.dispose()
  expect(getContexts(events, name)).to.have.length(0)
}

interface Plain extends Pick<EventEmitter<TickEvents>, 'on' | 'once'> {}

describe('Events', () => {
  it('supports symbol event names across dispatch modes', async () => {
    const { root } = await setup()
    const sym = Symbol('event')
    const emitter = new EventEmitter<{ [sym](value: number): number }>(root)
    const callback = mock.fn((value: number) => value)
    const dispose = emitter.on(sym, callback)

    emitter.emit(sym, 1)
    expect(emitter.bail(sym, 2)).to.equal(2)
    expect(await emitter.bailAsync(sym, 3)).to.equal(3)
    await emitter.emitAsync(sym, 4)
    expect(callback.mock.calls.map(call => call.arguments[0])).to.deep.equal([1, 2, 3, 4])

    dispose()
    emitter.emit(sym, 5)
    expect(callback.mock.calls).to.have.length(4)
  })

  it('forwards deprecated dispatch methods to their replacements', async () => {
    const { root } = await setup()
    const events = new EventEmitter<Events>(root)
    const callback = mock.fn((value: number) => value)
    events.on('test/value', callback)
    events.on('test/cascade', (value, next) => value + next())

    await events.parallel('test/value', 1)
    expect(await events.serial('test/value', 2)).to.equal(2)
    expect(events.waterfall('test/cascade', 1, () => 2)).to.equal(3)
    expect(callback.mock.calls.map(call => call.arguments[0])).to.deep.equal([1, 2])
  })

  it('forwards deprecated event methods of the context to the global events', async () => {
    const root = new Context()
    const callback = mock.fn()
    const once = mock.fn()
    const fiber = root.plugin((ctx) => {
      ctx.on(event, callback)
      ctx.once(event, once)
      ctx.on('test/value', value => value)
      ctx.on('test/cascade', (value, next) => value + next())
    })
    await fiber

    root.emit(event)
    await root.parallel(event)
    expect(callback.mock.calls).to.have.length(2)
    expect(once.mock.calls).to.have.length(1)
    expect(root.bail('test/value', 3)).to.equal(3)
    expect(await root.serial('test/value', 4)).to.equal(4)
    expect(root.waterfall('test/cascade', 1, () => 2)).to.equal(3)

    // the listeners belong to the component that registers them
    await fiber.dispose()
    root.emit(event)
    expect(callback.mock.calls).to.have.length(2)
  })

  it('supports symbol event names with once()', async () => {
    const { root } = await setup()
    const sym = Symbol('once')
    const emitter = new EventEmitter<{ [sym](): void }>(root)
    const callback = mock.fn()
    emitter.once(sym, callback)

    emitter.emit(sym)
    emitter.emit(sym)
    expect(callback.mock.calls).to.have.length(1)
  })

  it('treats prototype property names as ordinary events', async () => {
    const { root } = await setup()

    // dispatching an unregistered name must not reach `Object.prototype`
    expect(() => root.events.emit('toString')).to.not.throw()

    for (const name of ['__proto__', 'toString', 'constructor'] as const) {
      const callback = mock.fn()
      const dispose = root.events.on(name, callback)

      root.events.emit(name)
      expect(callback.mock.calls, name).to.have.length(1)
      dispose()
      root.events.emit(name)
      expect(callback.mock.calls, name).to.have.length(1)
      expect(Reflect.has(root.events['_events']['_hooks'], name), name).to.be.false
    }
  })

  it('registers a listener as an effect labeled with the event name', async () => {
    const { root } = await setup()
    root.events.on(event, () => {})
    expect(root.fiber.getEffects()).to.deep.include({ label: 'ctx.on("custom-event")', children: [] })
  })

  it('rejects listeners of a fiber that is not live', async () => {
    const { root } = await setup()
    // the service as accessed by the component
    let events!: EventService
    const fiber = root.inject(['events'], (ctx) => { events = ctx.events })
    await fiber
    await fiber.dispose()
    expect(() => events.on(event, () => {})).to.throw(FiberError).with.property('code', 'NOT_LIVE')
    expect(getContexts(root.events, event)).to.have.length(0)
  })

  it('removes empty event buckets after disposal', async () => {
    const { root } = await setup()
    const first = root.events.on(event, () => {})
    const second = root.events.on(event, () => {})

    first()
    expect(Reflect.has(root.events['_events']['_hooks'], event)).to.be.true
    second()
    expect(Reflect.has(root.events['_events']['_hooks'], event)).to.be.false
  })

  it('on()', async () => {
    const { root } = await setup()
    const callback = mock.fn()
    const dispose = root.events.on(event, callback)
    root.events.emit(event)
    expect(callback.mock.calls).to.have.length(1)
    root.events.emit(event)
    expect(callback.mock.calls).to.have.length(2)
    dispose()
    root.events.emit(event)
    expect(callback.mock.calls).to.have.length(2)
  })

  it('on() inserts prepended listeners first', async () => {
    const { root } = await setup()
    const order: string[] = []
    const listen = (name: string, prepend?: boolean) => {
      return root.events.on(event, () => { order.push(name) }, { prepend })
    }
    listen('a')
    const dispose = listen('b', true)
    listen('c')
    listen('d', true)

    root.events.emit(event)
    expect(order).to.deep.equal(['d', 'b', 'a', 'c'])
    order.length = 0
    dispose()
    root.events.emit(event)
    expect(order).to.deep.equal(['d', 'a', 'c'])
  })

  it('once()', async () => {
    const { root } = await setup()
    const callback = mock.fn()
    const dispose = root.events.once(event, callback)
    root.events.emit(event)
    expect(callback.mock.calls).to.have.length(1)
    root.events.emit(event)
    expect(callback.mock.calls).to.have.length(1)
    dispose()
    root.events.emit(event)
    expect(callback.mock.calls).to.have.length(1)
  })

  it('once() runs once when an earlier listener emits recursively', async () => {
    const { root } = await setup()
    let nested = false
    root.events.on(event, () => {
      if (nested) return
      nested = true
      root.events.emit(event)
    })
    const callback = mock.fn()
    root.events.once(event, callback)

    root.events.emit(event)
    expect(callback.mock.calls).to.have.length(1)
  })

  it('once() runs once across concurrent bailAsync dispatches', async () => {
    const { root } = await setup()
    const barrier = Promise.withResolvers<void>()
    root.events.on(event, () => barrier.promise)
    const callback = mock.fn()
    root.events.once(event, callback)

    const first = root.events.bailAsync(event)
    const second = root.events.bailAsync(event)
    barrier.resolve()
    await Promise.all([first, second])
    expect(callback.mock.calls).to.have.length(1)
  })

  it.each(['emit', 'emitAsync', 'bail', 'bailAsync'] as const)('%s skips listeners removed during dispatch', async (mode) => {
    const { root } = await setup()
    let dispose!: () => void
    root.events.on(event, () => { dispose() })
    const removed = mock.fn()
    dispose = root.events.on(event, removed)
    const remaining = mock.fn()
    root.events.on(event, remaining)

    await (root.events[mode] as (name: typeof event) => unknown)(event)
    expect(removed.mock.calls).to.have.length(0)
    expect(remaining.mock.calls).to.have.length(1)
  })

  it.each(['emit', 'emitAsync', 'bail', 'bailAsync'] as const)('%s defers added listeners until the next dispatch', async (mode) => {
    const { root } = await setup()
    const added = mock.fn()
    root.events.on(event, () => { root.events.on(event, added) })

    await (root.events[mode] as (name: typeof event) => unknown)(event)
    expect(added.mock.calls).to.have.length(0)
    await (root.events[mode] as (name: typeof event) => unknown)(event)
    expect(added.mock.calls).to.have.length(1)
  })

  it('skips a listener disposed by an earlier component during dispatch', async () => {
    const { root } = await setup()
    let child!: ReturnType<Context['inject']>
    root.events.on(event, async () => { await child.dispose() })
    const removed = mock.fn()
    child = root.inject(['events'], (ctx) => { ctx.events.on(event, removed) })
    await child

    await root.events.bailAsync(event)
    expect(removed.mock.calls).to.have.length(0)
  })

  it('cascade continues past a removed listener', async () => {
    const { root } = await setup()
    let dispose!: () => void
    root.events.on('test/cascade', (value, next) => {
      dispose()
      return value + next()
    })
    const removed = mock.fn<Events['test/cascade']>((value, next) => value + next())
    dispose = root.events.on('test/cascade', removed)
    const remaining = mock.fn<Events['test/cascade']>((value, next) => value + next())
    root.events.on('test/cascade', remaining)
    const terminal = mock.fn(() => 2)

    expect(root.events.cascade('test/cascade', 1, terminal)).to.equal(4)
    expect(removed.mock.calls).to.have.length(0)
    expect(remaining.mock.calls).to.have.length(1)
    expect(terminal.mock.calls).to.have.length(1)
  })

  it('cascade defers added listeners until the next dispatch', async () => {
    const { root } = await setup()
    const added = mock.fn<Events['test/cascade']>((value, next) => value + next())
    root.events.on('test/cascade', (value, next) => {
      root.events.on('test/cascade', added)
      return next()
    })

    expect(root.events.cascade('test/cascade', 1, () => 2)).to.equal(2)
    expect(added.mock.calls).to.have.length(0)
    expect(root.events.cascade('test/cascade', 1, () => 2)).to.equal(3)
    expect(added.mock.calls).to.have.length(1)
  })

  it('cascade continues after a recursive dispatch has consumed a once listener', async () => {
    const { root } = await setup()
    let nested = false
    root.events.on('test/cascade', (value, next) => {
      if (!nested) {
        nested = true
        root.events.cascade('test/cascade', value, () => 2)
      }
      return next()
    })
    const once = mock.fn<Events['test/cascade']>((value, next) => value + next())
    root.events.once('test/cascade', once)
    root.events.on('test/cascade', (value, next) => value + next())

    expect(root.events.cascade('test/cascade', 1, () => 2)).to.equal(3)
    expect(once.mock.calls).to.have.length(1)
  })

  it('emitAsync()', async () => {
    const { root } = await setup()
    await root.events.emitAsync(event)
    const callback = mock.fn()
    Context.extend(root, new Filter(true)).events.on(event, callback)

    await root.events.emitAsync(event)
    expect(callback.mock.calls).to.have.length(1)
    await root.events.emitAsync(new Session(false), event)
    expect(callback.mock.calls).to.have.length(1)
    await root.events.emitAsync(new Session(true), event)
    expect(callback.mock.calls).to.have.length(2)

    // a rejecting listener must not short-circuit the others
    let settled = false
    const dispose = root.events.on(event, async () => {
      await new Promise(resolve => setTimeout(resolve, 0))
      settled = true
      throw new Error('async')
    })
    callback.mock.mockImplementation(() => {
      throw new Error('test')
    })
    const error = await root.events.emitAsync(event).catch(e => e)
    expect(error).to.be.instanceof(AggregateError)
    expect(error.message).to.equal('one or more listeners of event "custom-event" failed')
    expect(error.errors.map((e: Error) => e.message)).to.have.members(['test', 'async'])
    expect(settled).to.be.true
    dispose()
  })

  it('emitAsync() labels symbol events', async () => {
    const { root } = await setup()
    const sym = Symbol('emitAsync')
    const emitter = new EventEmitter<{ [sym](): void }>(root)
    emitter.on(sym, () => {
      throw new Error('test')
    })
    const error = await emitter.emitAsync(sym).catch(e => e)
    expect(error).to.be.instanceof(AggregateError)
    expect(error.message).to.equal('one or more listeners of event Symbol(emitAsync) failed')
  })

  it('emit()', async () => {
    const { root } = await setup()
    root.events.emit(event)
    const callback = mock.fn()
    Context.extend(root, new Filter(true)).events.on(event, callback)

    root.events.emit(event)
    expect(callback.mock.calls).to.have.length(1)
    root.events.emit(new Session(false), event)
    expect(callback.mock.calls).to.have.length(1)
    root.events.emit(new Session(true), event)
    expect(callback.mock.calls).to.have.length(2)

    callback.mock.mockImplementation(() => {
      throw new Error('test')
    })
    expect(() => root.events.emit(event)).to.throw(AggregateError)
  })

  it('emit() runs every listener and throws synchronous errors together', async () => {
    const { root } = await setup()
    const callback = mock.fn()
    root.events.on(event, () => {
      throw new Error('foo')
    })
    root.events.on(event, callback)
    root.events.on(event, () => {
      throw new Error('bar')
    })
    let error: any
    try {
      root.events.emit(event)
    } catch (e) {
      error = e
    }
    expect(error).to.be.instanceof(AggregateError)
    expect(error.message).to.equal('one or more listeners of event "custom-event" failed')
    expect(error.errors.map((e: Error) => e.message)).to.deep.equal(['foo', 'bar'])
    expect(callback.mock.calls).to.have.length(1)
  })

  it('emit() reports asynchronous errors of listeners', async () => {
    const { root } = await setup()
    const errors = captureErrors(root)
    const reason = new Error('async')
    const fiber = root.inject(['events'], (ctx) => {
      ctx.events.on(event, async () => {
        throw reason
      })
    })
    await fiber
    const unhandled = mock.fn()
    process.on('unhandledRejection', unhandled)
    try {
      expect(() => root.events.emit(event)).to.not.throw()
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(errors.map(e => e.error)).to.deep.equal([reason])
      expect(errors[0].fiber).to.equal(fiber)
      expect(unhandled.mock.calls).to.have.length(0)
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  it('drops errors of the listeners of the error event', async () => {
    const { root } = await setup()
    root[Context.components].on('error', () => {
      throw new Error('sync')
    })
    root[Context.components].on('error', async () => {
      throw new Error('async')
    })
    const errors = captureErrors(root)
    const reason = new Error('listener')
    root.events.on(event, async () => {
      throw reason
    })
    const unhandled = mock.fn()
    process.on('unhandledRejection', unhandled)
    try {
      root.events.emit(event)
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(errors.map(e => e.error)).to.deep.equal([reason])
      expect(unhandled.mock.calls).to.have.length(0)
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  it('bailAsync()', async () => {
    const { root } = await setup()
    root.events.bailAsync(event)
    const callback = mock.fn<(...args: any[]) => any>()
    Context.extend(root, new Filter(true)).events.on(event, callback)

    root.events.bailAsync(event)
    expect(callback.mock.calls).to.have.length(1)
    root.events.bailAsync(new Session(false), event)
    expect(callback.mock.calls).to.have.length(1)
    root.events.bailAsync(new Session(true), event)
    expect(callback.mock.calls).to.have.length(2)

    const last = mock.fn(() => 'last')
    root.events.on(event, last)
    callback.mock.mockImplementation(() => null)
    expect(await root.events.bailAsync(event)).to.equal('last')
    callback.mock.mockImplementation(() => false)
    expect(await root.events.bailAsync(event)).to.equal(false)
    expect(last.mock.calls).to.have.length(1)

    callback.mock.mockImplementation(() => {
      throw new Error('message')
    })
    await expect(root.events.bailAsync(event)).rejects.toThrow('message')
  })

  it('bail()', async () => {
    const { root } = await setup()
    root.events.bail(event)
    const callback = mock.fn<(...args: any[]) => any>()
    Context.extend(root, new Filter(true)).events.on(event, callback)

    root.events.bail(event)
    expect(callback.mock.calls).to.have.length(1)
    root.events.bail(new Session(false), event)
    expect(callback.mock.calls).to.have.length(1)
    root.events.bail(new Session(true), event)
    expect(callback.mock.calls).to.have.length(2)

    const last = mock.fn(() => 'last')
    root.events.on(event, last)
    callback.mock.mockImplementation(() => null)
    expect(root.events.bail(event)).to.equal('last')
    callback.mock.mockImplementation(() => false)
    expect(root.events.bail(event)).to.equal(false)
    expect(last.mock.calls).to.have.length(1)

    callback.mock.mockImplementation(() => {
      throw new Error('message')
    })
    expect(() => root.events.bail(event)).to.throw('message')
  })

  it('cascade()', async () => {
    const { root } = await setup()
    const cb1 = mock.fn<Events['test/cascade']>((value, next) => value + next())
    root.events.on('test/cascade', cb1)
    const cb2 = mock.fn<Events['test/cascade']>((value, next) => value + next())
    root.events.on('test/cascade', cb2)

    expect(root.events.cascade('test/cascade', 1, () => 2)).to.equal(4)
    expect(cb1.mock.calls).to.have.length(1)
    expect(cb2.mock.calls).to.have.length(1)
    cb1.mock.resetCalls()
    cb2.mock.resetCalls()

    const cb3 = mock.fn<Events['test/cascade']>((value, next) => value)
    root.events.on('test/cascade', cb3)
    const cb4 = mock.fn<Events['test/cascade']>((value, next) => value + next())
    root.events.on('test/cascade', cb4)
    expect(root.events.cascade('test/cascade', 1, () => 2)).to.equal(3)
    expect(cb1.mock.calls).to.have.length(1)
    expect(cb2.mock.calls).to.have.length(1)
    expect(cb3.mock.calls).to.have.length(1)
    expect(cb4.mock.calls).to.have.length(0)
    cb1.mock.resetCalls()
    cb2.mock.resetCalls()
    cb3.mock.resetCalls()
    cb4.mock.resetCalls()
  })

  it('cascade() rejects duplicate next()', async () => {
    const { root } = await setup()
    const terminal = mock.fn(() => 2)
    const callback = mock.fn<Events['test/cascade']>((value, next) => {
      next()
      return next()
    })
    root.events.on('test/cascade', callback)

    expect(() => root.events.cascade('test/cascade', 1, terminal)).to.throw('next() called multiple times')
    expect(callback.mock.calls).to.have.length(1)
    expect(terminal.mock.calls).to.have.length(1)
  })

  it('cascade() rejects continuations from outer frames', async () => {
    const { root } = await setup()
    const calls: string[] = []
    let outerNext!: () => number
    root.events.on('test/cascade', (value, next) => {
      outerNext = next
      calls.push('first')
      return next()
    })
    root.events.on('test/cascade', (value, next) => {
      calls.push('second')
      return next()
    })

    expect(() => root.events.cascade('test/cascade', 1, () => {
      calls.push('terminal')
      return outerNext()
    })).to.throw('next() called multiple times')
    expect(calls).to.deep.equal(['first', 'second', 'terminal'])
  })

  it('cascade() rejects duplicate next() after awaiting', async () => {
    const { root } = await setup()
    const terminal = mock.fn(() => 2)
    root.events.on('test/async-cascade', async (value, next) => {
      const result = await next()
      expect(() => next()).to.throw('next() called multiple times')
      return value + result
    })

    expect(await root.events.cascade('test/async-cascade', 1, terminal)).to.equal(3)
    expect(terminal.mock.calls).to.have.length(1)
  })

  it('cascade() supports nested async calls', async () => {
    const { root } = await setup()
    const terminal = mock.fn(() => 2)
    const callback = mock.fn<Events['test/async-cascade']>(async (value, next) => {
      const result = await next()
      if (value === 1) {
        return result + await root.events.cascade('test/async-cascade', 2, terminal)
      }
      return result
    })
    root.events.on('test/async-cascade', callback)

    expect(await root.events.cascade('test/async-cascade', 1, terminal)).to.equal(4)
    expect(callback.mock.calls).to.have.length(2)
    expect(terminal.mock.calls).to.have.length(2)
  })
})

describe('EventEmitter', () => {
  describe('mixin', () => {
    it('defines only the given methods on the prototype', async () => {
      const root = new Context()
      const ticker = await root.use(Ticker)
      expect(typeof ticker.on).to.equal('function')
      expect('once' in ticker).to.be.false
      expect('emit' in ticker).to.be.false
    })

    it('rejects a method that the prototype already defines', () => {
      expect(() => mixin<EventEmitter>(Ticker.prototype, 'events', ['on'])).to.throw()
    })

    it('keeps the static EventEmitter entry point for existing hosts', () => {
      const proto = {}
      EventEmitter.mixin(proto, '_events', ['on'])
      const host = Object.create(proto)
      host._events = new EventEmitter<TickEvents>(new Context())
      const listener = mock.fn()
      const off = host.on('tick', listener)
      host._events.emit('tick', 1)
      off()
      expect(listener.mock.callCount()).to.equal(1)
    })
  })

  describe('owner context', () => {
    it('is the accessing context through a mixin method of a service host', async () => {
      const root = new Context()
      const ticker = await root.use(Ticker)
      let caller!: Context
      await root.inject(['ticker'], (ctx) => {
        caller = ctx
        ctx.ticker.on('tick', () => {})
      })
      await expectOwner(ticker.events, 'tick', caller)
    })

    it('is the accessing context through a mixin method of a host without shadow', async () => {
      const root = new Context()
      let caller!: Context
      await root.use((ctx) => {
        caller = ctx
        ctx[Context.components].on('status', () => {})
      })
      await expectOwner(root[Context.components]['_events'], 'status', caller)
    })

    it('is the accessing context through the emitter held as a field of a service host', async () => {
      const root = new Context()
      const ticker = await root.use(Ticker)
      let caller!: Context
      await root.inject(['ticker'], (ctx) => {
        caller = ctx
        ctx.ticker.events.on('tick', () => {})
      })
      await expectOwner(ticker.events, 'tick', caller)
    })

    it('is the constructing context for a host without tracker', async () => {
      const root = new Context()
      let caller!: Context
      let plain!: Plain
      await root.use((ctx) => {
        caller = ctx
        plain = new Plain(ctx)
      })
      plain.on('tick', () => {})
      await expectOwner(plain.events, 'tick', caller)
    })

    it('is the calling context for a host without tracker created by a service method', async () => {
      const root = new Context()
      await root.use(Ticker)
      let caller!: Context
      let plain!: Plain
      await root.inject(['ticker'], (ctx) => {
        caller = ctx
        plain = ctx.ticker.create()
      })
      plain.on('tick', () => {})
      await expectOwner(plain.events, 'tick', caller)
    })

    it('is passed to register as this', async () => {
      const root = new Context()
      const owners: Context[] = []
      await root.use(Ticker, {
        register(name, listener, options, next) {
          owners.push(this)
          return next()
        },
      })
      let caller!: Context
      await root.inject(['ticker'], (ctx) => {
        caller = ctx
        ctx.ticker.on('tick', () => {})
      })
      expect(owners).to.have.length(1)
      expect(owners[0]).to.equal(caller)
    })
  })

  describe('register', () => {
    it('replaces the listener passed to the default registration', async () => {
      const root = new Context()
      const ticker = await root.use(Ticker, {
        register(name, listener, options, next) {
          return next((value: number) => listener(value * 10), options)
        },
      })
      const calls: number[] = []
      ticker.on('tick', value => calls.push(value))
      ticker.tick(1)
      expect(calls).to.deep.equal([10])
    })

    it('runs after the default registration', async () => {
      const root = new Context()
      const ticker = await root.use(class extends Ticker {
        constructor(ctx: Context) {
          super(ctx, {
            register: (name, listener, options, next) => {
              const dispose = next()
              if (name !== 'each') return dispose
              try {
                for (const item of this.items) listener(item)
                return dispose
              } catch (error) {
                dispose()
                throw error
              }
            },
          })
          this.items.push(1, 2)
        }
      })
      const calls: number[] = []
      ticker.on('each', value => calls.push(value))
      ticker.events.emit('each', 3)
      expect(calls).to.deep.equal([1, 2, 3])
    })

    it('calls a once() listener only for the first replay during registration', async () => {
      const root = new Context()
      let plain!: Plain
      await root.use((ctx) => {
        plain = new Plain(ctx, {
          register: (name, listener, options, next) => {
            const dispose = next()
            listener(1)
            listener(2)
            return dispose
          },
        })
      })
      const calls: number[] = []
      plain.once('tick', value => calls.push(value))
      plain.tick(3)
      expect(calls).to.deep.equal([1])
    })

    it('replaces the default registration without calling next()', async () => {
      const root = new Context()
      const disposer = () => {}
      const ticker = await root.use(Ticker, {
        register: () => disposer,
      })
      const calls: number[] = []
      expect(ticker.on('tick', value => calls.push(value))).to.equal(disposer)
      ticker.tick(1)
      expect(calls).to.deep.equal([])
    })
  })

  describe('deprecated internal events', () => {
    const hosts = {
      fiber: (root: Context) => root.fiber['_events'],
      components: (root: Context) => root[Context.components]['_events'],
      services: (root: Context) => root[Context.services]['_events'],
    }

    it.each([
      ['internal/update', 'fiber', 'update'],
      ['internal/fiber', 'components', 'fiber'],
      ['internal/replace', 'components', 'replace'],
      ['internal/status', 'components', 'status'],
      ['internal/get', 'services', 'get'],
      ['internal/set', 'services', 'set'],
      ['internal/service', 'services', 'service'],
    ] as const)('forwards %s to the %s event %s', (name, host, event) => {
      const root = new Context()
      const count = getContexts(hosts[host](root), event).length
      root.on(name, () => {})
      expect(getContexts(hosts[host](root), event)).to.have.length(count + 1)
    })

    it('keeps the global option of a forwarded listener', async () => {
      const root = new Context()
      const names: string[] = []
      root.on('internal/service', (name) => { names.push(name) }, { global: true })
      await root.isolate('foo').provide(['foo'], (ctx) => {
        ctx.foo = {}
      })
      expect(names).to.include('foo')
    })
  })
})
