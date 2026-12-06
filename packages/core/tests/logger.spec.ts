import * as core from '../src/index.ts'
import { Context, Service } from '../src/index.ts'
import { Exporter, Logger, Message } from '../src/logger.ts'
import { describe, expect, it, vi } from 'vitest'
import { sleep } from './utils.ts'

const SuppressedError = (core as any).SuppressedError

function setup() {
  const ctx = new Context()
  const captured: Message[] = []
  ctx.logger.exporter({
    colors: 0,
    levels: { default: 3 },
    export: (msg) => captured.push(msg),
  })
  return { ctx, captured }
}

describe('Logger', () => {
  it('keeps the bounded buffer in place and chronological', () => {
    const ctx = new Context()
    const buffer = ctx.logger['buffer']
    ctx.logger['bufferSize'] = 2
    ctx.logger.info('one')
    ctx.logger.info('two')
    ctx.logger.info('three')
    expect(ctx.logger['buffer']).toBe(buffer)
    expect(buffer.map(message => message.args[0])).toEqual(['two', 'three'])

    ctx.logger['bufferSize'] = 1
    ctx.logger.info('four')
    expect(buffer.map(message => message.args[0])).toEqual(['four'])

    ctx.logger['bufferSize'] = 0
    ctx.logger.info('five')
    expect(buffer).toEqual([])
  })

  it('disposes the exporter that registered the disposer', () => {
    const ctx = new Context()
    ctx.logger['exporters'].clear()
    const first: Message[] = []
    const second: Message[] = []
    const disposeFirst = ctx.logger.exporter({ export: message => first.push(message) })
    const disposeSecond = ctx.logger.exporter({ export: message => second.push(message) })

    disposeFirst()
    ctx.logger.info('test')
    expect(first).toEqual([])
    expect(second).toHaveLength(1)

    disposeSecond()
    ctx.logger.info('test')
    expect(second).toHaveLength(1)
  })

  it('uses fiber name when called from outside any service', () => {
    const { ctx, captured } = setup()
    ctx.logger.debug('hello')
    expect(captured.map(m => m.name)).toEqual(['root'])
  })

  it('honours explicit name argument', () => {
    const { ctx, captured } = setup()
    ctx.logger('custom').debug('hello')
    expect(captured.map(m => m.name)).toEqual(['custom'])
  })

  it('honours intercept name', () => {
    const { ctx, captured } = setup()
    ctx.intercept('logger', { name: 'intercepted' }).logger.debug('hello')
    expect(captured.map(m => m.name)).toEqual(['intercepted'])
  })

  it('uses service name when called from inside a Service method (regression)', async () => {
    const { ctx, captured } = setup()

    class FooService extends Service {
      static name = 'foo:driver'
      constructor(ctx: Context) { super(ctx, 'foo') }
      action() {
        this.ctx.logger.debug('from action')
      }
    }

    await ctx.use(FooService)
    ctx.foo.action()
    await sleep()
    expect(captured.map(m => m.name)).toContain('foo:driver')
    expect(captured.map(m => m.name)).not.toContain('root')
  })

  it('still lets outer caller intercept override the service-derived name', async () => {
    const { ctx, captured } = setup()

    class FooService extends Service {
      static name = 'foo:driver'
      constructor(ctx: Context) { super(ctx, 'foo') }
      action() {
        this.ctx.logger.debug('from action')
      }
    }

    await ctx.use(FooService)
    ctx.intercept('logger', { name: 'caller-override' }).foo.action()
    await sleep()
    expect(captured.map(m => m.name)).toContain('caller-override')
    expect(captured.map(m => m.name)).not.toContain('foo:driver')
  })

  it('uses the innermost service name and restores the outer service', async () => {
    const { ctx, captured } = setup()

    class BarService extends Service {
      static name = 'bar:driver'
      constructor(ctx: Context) { super(ctx, 'bar') }
      action() {
        this.ctx.logger.debug('from bar')
      }
    }

    class FooService extends Service {
      static name = 'foo:driver'
      static inject = ['bar']
      constructor(ctx: Context) { super(ctx, 'foo') }
      action() {
        this.ctx.bar.action()
        this.ctx.logger.debug('from foo')
      }
    }

    await ctx.use(BarService)
    await ctx.use(FooService)
    await ctx.inject(['foo'], ctx => ctx.foo.action())

    expect(captured.map(m => [m.name, m.args[0]])).toEqual([
      ['bar:driver', 'from bar'],
      ['foo:driver', 'from foo'],
    ])
  })

  it('uses service name when called from inside [Service.init] (unchanged behaviour)', async () => {
    const { ctx, captured } = setup()

    class FooService extends Service {
      static name = 'foo:driver'
      constructor(ctx: Context) { super(ctx, 'foo') }
      async [Service.init]() {
        this.ctx.logger.debug('from init')
      }
    }

    await ctx.use(FooService)
    await sleep()
    expect(captured.map(m => m.name)).toContain('foo:driver')
  })

  it('ignores an aggregate error whose errors array is empty', () => {
    const { ctx, captured } = setup()
    ctx.logger.warn(new AggregateError([], 'empty aggregate'))
    expect(captured).toHaveLength(0)
  })

  it('flattens an aggregate error into its members', () => {
    const { ctx, captured } = setup()
    const inner = new Error('inner')
    const outer = new AggregateError([inner], 'outer')
    ctx.logger.warn(outer)
    expect(captured).toHaveLength(1)
    expect(captured[0].args[0]).toBe(inner)
  })

  it('does not flatten a plain error carrying errors or suppressed fields', () => {
    const { ctx, captured } = setup()
    const withErrors = Object.assign(new Error('plain1'), { errors: [new Error('a')] })
    const withSuppressed = Object.assign(new Error('plain2'), { error: new Error('b'), suppressed: new Error('c') })
    ctx.logger.warn(withErrors)
    ctx.logger.warn(withSuppressed)
    expect(captured.map(m => m.args[0])).toEqual([withErrors, withSuppressed])
  })

  it('flattens a suppressed error chain in occurrence order', () => {
    const { ctx, captured } = setup()
    const e1 = new Error('first')
    const e2 = new Error('second')
    const e3 = new Error('third')
    ctx.logger.warn(new SuppressedError(e3, new SuppressedError(e2, e1)))
    expect(captured.map(m => m.args[0])).toEqual([e1, e2, e3])
  })

  it('logs every error of a cyclic suppressed error once', () => {
    const { ctx, captured } = setup()
    const a = new Error('a')
    const err = new SuppressedError(a, undefined)
    err.suppressed = err
    expect(() => ctx.logger.warn(err)).not.toThrow()
    expect(captured.map(m => m.args[0])).toEqual([a])
  })

  it('logs every error of a cyclic cause chain once', () => {
    const { ctx, captured } = setup()
    const a = new Error('a')
    const b = new Error('b', { cause: a })
    ;(a as any).cause = b
    expect(() => ctx.logger.warn(a)).not.toThrow()
    expect(captured.map(m => m.args[0])).toEqual([b, a])
  })

  it('expands the other errors when one cannot be inspected', () => {
    const { ctx, captured } = setup()
    const broken = new Error('broken')
    Object.defineProperty(broken, 'cause', { get() { throw new Error('broken cause') } })
    const outer = new Error('outer', { cause: broken })
    const sibling = new Error('sibling')
    ctx.logger.warn(new AggregateError([outer, sibling]))
    expect(captured.map(m => m.args[0])).toEqual([broken, outer, sibling])
  })

  it('logs a single value that cannot be inspected as itself', () => {
    const { ctx, captured } = setup()
    const { proxy, revoke } = Proxy.revocable({}, {})
    revoke()
    expect(() => ctx.logger.error(proxy)).not.toThrow()
    // a revoked proxy cannot be compared structurally
    expect(captured.map(m => m.args[0] === proxy)).toEqual([true])
  })

  it('logs a cause shared by aggregated errors once', () => {
    const { ctx, captured } = setup()
    const cause = new Error('cause')
    const x = new Error('x', { cause })
    const y = new Error('y', { cause })
    ctx.logger.warn(new AggregateError([x, y]))
    expect(captured.map(m => m.args[0])).toEqual([cause, x, y])
  })

  describe('exporter failures', () => {
    function failing(ctx: Context, shouldFail: (message: Message) => boolean) {
      const received: Message[] = []
      ctx.logger.exporter({
        levels: { default: 3 },
        export: (message) => {
          if (shouldFail(message)) throw new Error(`cannot export ${message.args[0]}`)
          received.push(message)
        },
      })
      return received
    }

    function capture(ctx: Context) {
      const captured: Message[] = []
      ctx.logger.exporter({ levels: { default: 3 }, export: message => captured.push(message) })
      return captured
    }

    const isReport = (message: Message) => message.name === 'logger'

    it('reports a failure to every exporter after the message', () => {
      const ctx = new Context()
      const received = failing(ctx, message => message.args[0] === 'bad')
      const captured = capture(ctx)

      expect(() => ctx.logger.info('bad')).not.toThrow()
      expect(captured.map(m => [m.name, m.type, String(m.args[0])])).toEqual([
        ['root', 'info', 'bad'],
        ['logger', 'error', 'Error: cannot export bad'],
      ])
      expect(received.map(m => String(m.args[0]))).toEqual(['Error: cannot export bad'])
    })

    it('reports a persistent failure once until the exporter delivers a message', () => {
      const ctx = new Context()
      let broken = true
      // the exporter cannot deliver ordinary messages, but can deliver reports
      failing(ctx, message => broken && !isReport(message))
      const captured = capture(ctx)

      ctx.logger.info('one')
      ctx.logger.info('two')
      expect(captured.filter(isReport)).toHaveLength(1)

      broken = false
      ctx.logger.info('three')
      broken = true
      ctx.logger.info('four')
      expect(captured.filter(isReport)).toHaveLength(2)
    })

    it('orders failures by message rather than by settlement', async () => {
      const ctx = new Context()
      // a delivered export settles asynchronously, while a failed export throws synchronously
      ctx.logger.exporter({
        levels: { default: 3 },
        export(message) {
          if (message.args[0] !== 'good') throw new Error(`cannot export ${message.args[0]}`)
          return Promise.resolve()
        },
      })
      const captured = capture(ctx)

      ctx.logger.info('good')
      ctx.logger.info('bad')
      await sleep()
      ctx.logger.info('worse')
      expect(captured.filter(isReport).map(m => String(m.args[0]))).toEqual(['Error: cannot export bad'])
    })

    it('reports failures that settle after a later delivery once', async () => {
      const ctx = new Context()
      const pending: PromiseWithResolvers<void>[] = []
      ctx.logger.exporter({
        levels: { default: 3 },
        export(message) {
          if (message.args[0] === 'delivered') return
          const task = Promise.withResolvers<void>()
          pending.push(task)
          return task.promise
        },
      })
      const captured = capture(ctx)

      for (let i = 0; i < 10; i++) ctx.logger.info('pending')
      ctx.logger.info('delivered')
      for (const task of pending) task.reject(new Error('late'))
      await sleep()
      expect(captured.filter(isReport)).toHaveLength(1)
    })

    it('reports each run of failures once when they settle out of order', async () => {
      const ctx = new Context()
      const pending: Record<string, PromiseWithResolvers<void>> = {}
      ctx.logger.exporter({
        levels: { default: 3 },
        export(message) {
          const label = message.args[0]
          if (label === 's') return
          pending[label] = Promise.withResolvers<void>()
          return pending[label].promise
        },
      })
      const captured = capture(ctx)

      // two runs of failures, a-b and c-d, separated by a delivery
      for (const label of ['a', 'b', 's', 'c', 'd']) ctx.logger.info(label)
      for (const label of ['a', 'c', 'b', 'd']) pending[label].reject(new Error(label))
      await sleep()
      expect(captured.filter(isReport)).toHaveLength(2)
    })

    it('reports an asynchronous failure', async () => {
      const ctx = new Context()
      ctx.logger.exporter({
        levels: { default: 3 },
        export: async (message) => {
          throw new Error(`cannot export ${message.args[0]}`)
        },
      })
      const captured = capture(ctx)
      const unhandled = vi.fn()
      process.on('unhandledRejection', unhandled)
      try {
        ctx.logger.info('one')
        ctx.logger.info('two')
        await sleep()
        expect(captured.filter(isReport).map(m => String(m.args[0]))).toEqual(['Error: cannot export one'])
        expect(unhandled).not.toHaveBeenCalled()
      } finally {
        process.off('unhandledRejection', unhandled)
      }
    })

    it('isolates an exporter whose levels cannot be read', () => {
      const ctx = new Context()
      ctx.logger.exporter({
        get levels(): Record<string, number> { throw new Error('broken levels') },
        export() {},
      })
      const captured = capture(ctx)

      ctx.logger.info('message')
      expect(captured.map(m => String(m.args[0]))).toEqual(['message', 'Error: broken levels'])
    })
  })

  describe('format', () => {
    const exporter: Exporter = { colors: 0, export() {} }
    const format = (...args: any[]) => Logger.format(exporter, { args } as Message)

    it('serializes circular references and bigints', () => {
      const value: any = { id: 1n, shared: { a: 1 } }
      value.self = value
      value.other = value.shared
      expect(format('%o', value)).toBe('{"id":"1n","shared":{"a":1},"self":"[Circular]","other":{"a":1}}')
    })

    it('does not throw on unformattable values', () => {
      const broken = { toJSON() { throw new Error('broken') } }
      expect(format('%o', broken)).toBe('[object Object]')
      expect(format('value', broken, Symbol('foo'))).toBe('value [object Object] Symbol(foo)')
      // neither the formatter nor `String()` can format an object without a prototype
      const value = Object.create(null, { toJSON: { value() { throw new Error('broken') } } })
      expect(format('%o', value)).toBe('[unformattable]')
    })

    it('does not reveal a value whose custom formatter throws', () => {
      const broken = () => { throw new Error('broken') }
      const exporter: Exporter = { formatters: { x: broken, o: broken }, export() {} }
      const format = (...args: any[]) => Logger.format(exporter, { args } as Message)
      expect(format('secret=%x', 'value')).toBe('secret=[unformattable]')
      expect(format('secret', { value: 1 })).toBe('secret [unformattable]')
    })
  })
})
