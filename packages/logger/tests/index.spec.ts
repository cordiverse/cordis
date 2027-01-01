import * as core from 'cordis'
import { Context, Service } from 'cordis'
import { Exporter, Logger, LoggerService, Message } from '../src/index.ts'
import { describe, expect, it, vi } from 'vitest'

declare module 'cordis' {
  interface Services {
    foo: any
    bar: any
  }
}

const SuppressedError = (core as any).SuppressedError

function sleep(ms = 0) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms))
}

async function create() {
  const ctx = new Context()
  await ctx.use(LoggerService)
  return ctx
}

async function setup() {
  const ctx = await create()
  const captured: Message[] = []
  ctx['std:logger'].exporter({
    colors: 0,
    levels: { default: 3 },
    export: (msg) => captured.push(msg),
  })
  return { ctx, captured }
}

describe('Logger', () => {
  it('keeps the bounded buffer in place and chronological', async () => {
    const ctx = await create()
    const buffer = ctx['std:logger']['buffer']
    ctx['std:logger']['bufferSize'] = 2
    ctx['std:logger'].info('one')
    ctx['std:logger'].info('two')
    ctx['std:logger'].info('three')
    expect(ctx['std:logger']['buffer']).toBe(buffer)
    expect(buffer.map(message => message.args[0])).toEqual(['two', 'three'])

    ctx['std:logger']['bufferSize'] = 1
    ctx['std:logger'].info('four')
    expect(buffer.map(message => message.args[0])).toEqual(['four'])

    ctx['std:logger']['bufferSize'] = 0
    ctx['std:logger'].info('five')
    expect(buffer).toEqual([])
  })

  it('disposes the exporter that registered the disposer', async () => {
    const ctx = await create()
    ctx['std:logger']['exporters'].clear()
    const first: Message[] = []
    const second: Message[] = []
    const disposeFirst = ctx['std:logger'].exporter({ export: message => first.push(message) })
    const disposeSecond = ctx['std:logger'].exporter({ export: message => second.push(message) })

    disposeFirst()
    ctx['std:logger'].info('test')
    expect(first).toEqual([])
    expect(second).toHaveLength(1)

    disposeSecond()
    ctx['std:logger'].info('test')
    expect(second).toHaveLength(1)
  })

  it('uses fiber name when called from outside any service', async () => {
    const { ctx, captured } = await setup()
    ctx['std:logger'].debug('hello')
    expect(captured.map(m => m.name)).toEqual(['root'])
  })

  it('honours explicit name argument', async () => {
    const { ctx, captured } = await setup()
    ctx['std:logger']('custom').debug('hello')
    expect(captured.map(m => m.name)).toEqual(['custom'])
  })

  it('honours intercept name', async () => {
    const { ctx, captured } = await setup()
    ctx.intercept('std:logger', { name: 'intercepted' })['std:logger'].debug('hello')
    expect(captured.map(m => m.name)).toEqual(['intercepted'])
  })

  it('uses service name when called from inside a Service method (regression)', async () => {
    const { ctx, captured } = await setup()

    class FooService extends Service.define({ provide: 'foo' }) {
      static name = 'foo:driver'

      action() {
        this.ctx.get('std:logger')!.debug('from action')
      }
    }

    await ctx.use(FooService)
    ctx.get('foo')!.action()
    await sleep()
    expect(captured.map(m => m.name)).toContain('foo:driver')
    expect(captured.map(m => m.name)).not.toContain('root')
  })

  it('still lets outer caller intercept override the service-derived name', async () => {
    const { ctx, captured } = await setup()

    class FooService extends Service.define({ provide: 'foo' }) {
      static name = 'foo:driver'

      action() {
        this.ctx.get('std:logger')!.debug('from action')
      }
    }

    await ctx.use(FooService)
    ctx.intercept('std:logger', { name: 'caller-override' }).get('foo')!.action()
    await sleep()
    expect(captured.map(m => m.name)).toContain('caller-override')
    expect(captured.map(m => m.name)).not.toContain('foo:driver')
  })

  it('uses the innermost service name and restores the outer service', async () => {
    const { ctx, captured } = await setup()

    class BarService extends Service.define({ provide: 'bar' }) {
      static name = 'bar:driver'

      action() {
        this.ctx.get('std:logger')!.debug('from bar')
      }
    }

    class FooService extends Service.define({ provide: 'foo', inject: ['bar'] }) {
      static name = 'foo:driver'

      action() {
        this.ctx.bar.action()
        this.ctx.get('std:logger')!.debug('from foo')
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
    const { ctx, captured } = await setup()

    class FooService extends Service.define({ provide: 'foo' }) {
      static name = 'foo:driver'

      async [Service.init]() {
        this.ctx.get('std:logger')!.debug('from init')
      }
    }

    await ctx.use(FooService)
    await sleep()
    expect(captured.map(m => m.name)).toContain('foo:driver')
  })

  it('logs the errors that the component registry reports in its isolation realm', async () => {
    const { ctx, captured } = await setup()
    const isolated = ctx.isolate('std:logger')
    await isolated.use(LoggerService)
    const others: Message[] = []
    isolated['std:logger'].exporter({ levels: { default: 3 }, export: message => others.push(message) })

    const error = new Error('cleanup')
    const fiber = ctx.use(function fooBar(ctx: Context) {
      ctx.effect(() => () => { throw error })
    })
    await fiber
    await fiber.dispose()
    const messages = captured.filter(message => message.type === 'error')
    expect(messages.map(message => [message.name, message.args[0]])).toEqual([['foo-bar', error]])
    expect(messages[0].fiber?.deref()).toBe(fiber)
    expect(others.filter(message => message.type === 'error')).toEqual([])
  })

  it('ignores an aggregate error whose errors array is empty', async () => {
    const { ctx, captured } = await setup()
    ctx['std:logger'].warn(new AggregateError([], 'empty aggregate'))
    expect(captured).toHaveLength(0)
  })

  it('flattens an aggregate error into its members', async () => {
    const { ctx, captured } = await setup()
    const inner = new Error('inner')
    const outer = new AggregateError([inner], 'outer')
    ctx['std:logger'].warn(outer)
    expect(captured).toHaveLength(1)
    expect(captured[0].args[0]).toBe(inner)
  })

  it('does not flatten a plain error carrying errors or suppressed fields', async () => {
    const { ctx, captured } = await setup()
    const withErrors = Object.assign(new Error('plain1'), { errors: [new Error('a')] })
    const withSuppressed = Object.assign(new Error('plain2'), { error: new Error('b'), suppressed: new Error('c') })
    ctx['std:logger'].warn(withErrors)
    ctx['std:logger'].warn(withSuppressed)
    expect(captured.map(m => m.args[0])).toEqual([withErrors, withSuppressed])
  })

  it('flattens a suppressed error chain in occurrence order', async () => {
    const { ctx, captured } = await setup()
    const e1 = new Error('first')
    const e2 = new Error('second')
    const e3 = new Error('third')
    ctx['std:logger'].warn(new SuppressedError(e3, new SuppressedError(e2, e1)))
    expect(captured.map(m => m.args[0])).toEqual([e1, e2, e3])
  })

  it('logs every error of a cyclic suppressed error once', async () => {
    const { ctx, captured } = await setup()
    const a = new Error('a')
    const err = new SuppressedError(a, undefined)
    err.suppressed = err
    expect(() => ctx['std:logger'].warn(err)).not.toThrow()
    expect(captured.map(m => m.args[0])).toEqual([a])
  })

  it('logs every error of a cyclic cause chain once', async () => {
    const { ctx, captured } = await setup()
    const a = new Error('a')
    const b = new Error('b', { cause: a })
    ;(a as any).cause = b
    expect(() => ctx['std:logger'].warn(a)).not.toThrow()
    expect(captured.map(m => m.args[0])).toEqual([b, a])
  })

  it('expands the other errors when one cannot be inspected', async () => {
    const { ctx, captured } = await setup()
    const broken = new Error('broken')
    Object.defineProperty(broken, 'cause', { get() { throw new Error('broken cause') } })
    const outer = new Error('outer', { cause: broken })
    const sibling = new Error('sibling')
    ctx['std:logger'].warn(new AggregateError([outer, sibling]))
    expect(captured.map(m => m.args[0])).toEqual([broken, outer, sibling])
  })

  it('logs a single value that cannot be inspected as itself', async () => {
    const { ctx, captured } = await setup()
    const { proxy, revoke } = Proxy.revocable({}, {})
    revoke()
    expect(() => ctx['std:logger'].error(proxy)).not.toThrow()
    // a revoked proxy cannot be compared structurally
    expect(captured.map(m => m.args[0] === proxy)).toEqual([true])
    expect(Logger.format({ export() {} }, captured[0])).toBe('[unformattable]')
  })

  it('logs a cause shared by aggregated errors once', async () => {
    const { ctx, captured } = await setup()
    const cause = new Error('cause')
    const x = new Error('x', { cause })
    const y = new Error('y', { cause })
    ctx['std:logger'].warn(new AggregateError([x, y]))
    expect(captured.map(m => m.args[0])).toEqual([cause, x, y])
  })

  describe('exporter failures', () => {
    function failing(ctx: Context, shouldFail: (message: Message) => boolean) {
      const received: Message[] = []
      ctx['std:logger'].exporter({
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
      ctx['std:logger'].exporter({ levels: { default: 3 }, export: message => captured.push(message) })
      return captured
    }

    const isReport = (message: Message) => message.name === 'logger'

    it('reports a failure to every exporter after the message', async () => {
      const ctx = await create()
      const received = failing(ctx, message => message.args[0] === 'bad')
      const captured = capture(ctx)

      expect(() => ctx['std:logger'].info('bad')).not.toThrow()
      expect(captured.map(m => [m.name, m.type, String(m.args[0])])).toEqual([
        ['root', 'info', 'bad'],
        ['logger', 'error', 'Error: cannot export bad'],
      ])
      expect(received.map(m => String(m.args[0]))).toEqual(['Error: cannot export bad'])
    })

    it('reports a persistent failure once until the exporter delivers a message', async () => {
      const ctx = await create()
      let broken = true
      // the exporter cannot deliver ordinary messages, but can deliver reports
      failing(ctx, message => broken && !isReport(message))
      const captured = capture(ctx)

      ctx['std:logger'].info('one')
      ctx['std:logger'].info('two')
      expect(captured.filter(isReport)).toHaveLength(1)

      broken = false
      ctx['std:logger'].info('three')
      broken = true
      ctx['std:logger'].info('four')
      expect(captured.filter(isReport)).toHaveLength(2)
    })

    it('orders failures by message rather than by settlement', async () => {
      const ctx = await create()
      // a delivered export settles asynchronously, while a failed export throws synchronously
      ctx['std:logger'].exporter({
        levels: { default: 3 },
        export(message) {
          if (message.args[0] !== 'good') throw new Error(`cannot export ${message.args[0]}`)
          return Promise.resolve()
        },
      })
      const captured = capture(ctx)

      ctx['std:logger'].info('good')
      ctx['std:logger'].info('bad')
      await sleep()
      ctx['std:logger'].info('worse')
      expect(captured.filter(isReport).map(m => String(m.args[0]))).toEqual(['Error: cannot export bad'])
    })

    it('reports failures that settle after a later delivery once', async () => {
      const ctx = await create()
      const pending: PromiseWithResolvers<void>[] = []
      ctx['std:logger'].exporter({
        levels: { default: 3 },
        export(message) {
          if (message.args[0] === 'delivered') return
          const task = Promise.withResolvers<void>()
          pending.push(task)
          return task.promise
        },
      })
      const captured = capture(ctx)

      for (let i = 0; i < 10; i++) ctx['std:logger'].info('pending')
      ctx['std:logger'].info('delivered')
      for (const task of pending) task.reject(new Error('late'))
      await sleep()
      expect(captured.filter(isReport)).toHaveLength(1)
    })

    it('reports each run of failures once when they settle out of order', async () => {
      const ctx = await create()
      const pending: Record<string, PromiseWithResolvers<void>> = {}
      ctx['std:logger'].exporter({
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
      for (const label of ['a', 'b', 's', 'c', 'd']) ctx['std:logger'].info(label)
      for (const label of ['a', 'c', 'b', 'd']) pending[label].reject(new Error(label))
      await sleep()
      expect(captured.filter(isReport)).toHaveLength(2)
    })

    it('reports an asynchronous failure', async () => {
      const ctx = await create()
      ctx['std:logger'].exporter({
        levels: { default: 3 },
        export: async (message) => {
          throw new Error(`cannot export ${message.args[0]}`)
        },
      })
      const captured = capture(ctx)
      const unhandled = vi.fn()
      process.on('unhandledRejection', unhandled)
      try {
        ctx['std:logger'].info('one')
        ctx['std:logger'].info('two')
        await sleep()
        expect(captured.filter(isReport).map(m => String(m.args[0]))).toEqual(['Error: cannot export one'])
        expect(unhandled).not.toHaveBeenCalled()
      } finally {
        process.off('unhandledRejection', unhandled)
      }
    })

    it('isolates an exporter whose levels cannot be read', async () => {
      const ctx = await create()
      ctx['std:logger'].exporter({
        get levels(): Record<string, number> { throw new Error('broken levels') },
        export() {},
      })
      const captured = capture(ctx)

      ctx['std:logger'].info('message')
      expect(captured.map(m => String(m.args[0]))).toEqual(['message', 'Error: broken levels'])
    })
  })

  describe('format', () => {
    const exporter: Exporter = { colors: 0, export() {} }
    const format = (...args: any[]) => Logger.format(exporter, { args } as Message)

    it('serializes circular references and bigints', async () => {
      const value: any = { id: 1n, shared: { a: 1 } }
      value.self = value
      value.other = value.shared
      expect(format('%o', value)).toBe('{"id":"1n","shared":{"a":1},"self":"[Circular]","other":{"a":1}}')
    })

    it('keeps the message and other arguments when the stack cannot be read', () => {
      const error = new Error('original')
      Object.defineProperty(error, 'stack', { configurable: true, value: Object.create(null) })
      expect(format(error, 'extra')).toBe('original extra')

      Object.defineProperty(error, 'stack', { configurable: true, get() { throw new Error('broken stack') } })
      expect(format(error, 'extra')).toBe('original extra')

      Object.defineProperty(error, 'message', { configurable: true, get() { throw new Error('broken message') } })
      expect(format(error, 'extra')).toBe('[unformattable] extra')

      const customExporter: Exporter = { formatters: { s: value => `[${value}]` }, export() {} }
      expect(Logger.format(customExporter, { args: [error, 'extra'] } as Message)).toBe('[unformattable] extra')

      error.toString = () => 'fallback'
      expect(format(error, 'extra')).toBe('fallback extra')
    })

    it('does not throw on unformattable values', async () => {
      const broken = { toJSON() { throw new Error('broken') } }
      expect(format('%o', broken)).toBe('[object Object]')
      expect(format('value', broken, Symbol('foo'))).toBe('value [object Object] Symbol(foo)')
      // neither the formatter nor `String()` can format an object without a prototype
      const value = Object.create(null, { toJSON: { value() { throw new Error('broken') } } })
      expect(format('%o', value)).toBe('[unformattable]')
    })

    it('does not reveal a value whose custom formatter throws', async () => {
      const broken = () => { throw new Error('broken') }
      const exporter: Exporter = { formatters: { x: broken, o: broken }, export() {} }
      const format = (...args: any[]) => Logger.format(exporter, { args } as Message)
      expect(format('secret=%x', 'value')).toBe('secret=[unformattable]')
      expect(format('secret', { value: 1 })).toBe('secret [unformattable]')
    })
  })

  describe('format truncation', () => {
    it('truncates lines exceeding maxLength and preserves line breaks', () => {
      const exporter: Exporter = { maxLength: 8, export() {} }
      const msg: Message = { sn: 1, ts: 0, name: 'root', type: 'info', level: 2, args: ['1234567890\nabc'] }
      expect(Logger.format(exporter, msg)).toBe('12345678...\nabc')
    })

    it('does not cut a truncated line inside an ANSI sequence', () => {
      const exporter: Exporter = { colors: 1, maxLength: 12, export() {} }
      const msg: Message = { sn: 1, ts: 0, name: 'root', type: 'info', level: 2, args: ['aaaaaaaaa%C', 'tail'] }
      const output = Logger.format(exporter, msg)
      // the cut lands on the twelfth visible character, never inside the escape
      expect(output.replace(/\u001b\[[0-9;]*m/g, '')).toBe('aaaaaaaaatai...')
      expect(output.endsWith('\u001b[0m')).to.equal(true)
      expect(output).to.not.match(/\u001b\[[0-9;]*$/)
    })

    it('counts maxLength in the characters a line shows', () => {
      // eight visible characters, so a limit of twelve leaves the line alone
      const exporter: Exporter = { colors: 1, maxLength: 12, export() {} }
      const msg: Message = { sn: 1, ts: 0, name: 'root', type: 'info', level: 2, args: ['abcdef%C', 'gh'] }
      const output = Logger.format(exporter, msg)
      expect(output).to.not.include('...')
      expect(output.replace(/\u001b\[[0-9;]*m/g, '')).toBe('abcdefgh')
    })

    it('does not cut a truncated line inside a surrogate pair', () => {
      // each emoji takes two UTF-16 units, so a cut at three units would leave
      // a lone surrogate and print a replacement character
      const exporter: Exporter = { maxLength: 3, export() {} }
      const msg: Message = { sn: 1, ts: 0, name: 'root', type: 'info', level: 2, args: ['😀😀😀😀'] }
      const output = Logger.format(exporter, msg)
      expect(output).toBe('😀😀😀...')
      // no unpaired half of a pair survives in the kept part
      expect([...output.replace(/\.\.\.$/, '')].length).to.equal(3)
    })

    it('leaves a coloured line alone when it shows exactly maxLength characters', () => {
      // the escape sits at the cut, so counting the raw string would cut it
      const exporter: Exporter = { colors: 1, maxLength: 8, export() {} }
      const msg: Message = { sn: 1, ts: 0, name: 'root', type: 'info', level: 2, args: ['abcdef%C', 'gh'] }
      const output = Logger.format(exporter, msg)
      expect(output).to.not.include('...')
      expect(output).toBe('abcdef\u001b[36mgh\u001b[0m')
    })

    it('counts a hyperlink by the text it shows, not by its target', () => {
      // OSC 8 carries the URL out of band; a formatter that only knows colour
      // counts it as visible text and shortens the line by its length
      const exporter: Exporter = { maxLength: 6, export() {} }
      const link = '\u001b]8;;https://example.com/very/long/target\u001b\\abcdef\u001b]8;;\u001b\\'
      const msg: Message = { sn: 1, ts: 0, name: 'root', type: 'info', level: 2, args: [link] }
      expect(Logger.format(exporter, msg)).toBe(link)
    })

    it('does not cut a truncated line inside a hyperlink', () => {
      const exporter: Exporter = { maxLength: 3, export() {} }
      const link = '\u001b]8;;https://example.com\u001b\\abcdef\u001b]8;;\u001b\\'
      const msg: Message = { sn: 1, ts: 0, name: 'root', type: 'info', level: 2, args: [link] }
      const output = Logger.format(exporter, msg)
      // the target is gone from what is shown, and no half sequence survives: an
      // OSC 8 that is opened and never closed keeps every later line inside the
      // link, so the closer is part of "no half sequence"
      expect(output).toBe('\u001b]8;;https://example.com\u001b\\abc...\u001b]8;;\u001b\\')
      expect(output).to.not.match(/[\u001b\u0007]$/)
    })

    it('closes a BEL-terminated hyperlink left open at the cut', () => {
      const exporter: Exporter = { maxLength: 3, export() {} }
      const link = '\u001b]8;;https://example.com\u0007abcdef'
      const msg: Message = { sn: 1, ts: 0, name: 'root', type: 'info', level: 2, args: [link] }
      const output = Logger.format(exporter, msg)
      expect(output).toBe('\u001b]8;;https://example.com\u0007abc...\u001b]8;;\u001b\\')
    })

    it('closes a colon-form SGR colour left open at the cut', () => {
      const exporter: Exporter = { maxLength: 3, export() {} }
      const msg: Message = { sn: 1, ts: 0, name: 'root', type: 'info', level: 2, args: ['\u001b[38:2::255:0:0mabcdef'] }
      expect(Logger.format(exporter, msg)).toBe('\u001b[38:2::255:0:0mabc...\u001b[0m')
    })
  })
})
