import { Context } from 'cordis'
import { LoggerService, Message } from '@cordisjs/logger'
import { ConsoleExporter } from '@cordisjs/logger-console'
import { expect, describe, it, beforeAll, afterAll, beforeEach, vi } from 'vitest'

describe('logger-console', () => {
  let ctx: Context.Inject<'std:logger'>
  let exporter: ConsoleExporter
  let data: string

  beforeAll(async () => {
    vi.useFakeTimers({ now: Date.now() })
    ctx = new Context() as Context.Inject<'std:logger'>
    await ctx.use(LoggerService)
    exporter = new ConsoleExporter(ctx, { colors: 0, showDiff: true, showTime: '' })
    exporter.export = (msg: Message) => {
      data += exporter.render(msg) + '\n'
    }
  })

  afterAll(() => {
    vi.useRealTimers()
  })

  beforeEach(() => {
    data = ''
  })

  it('format error', () => {
    const inner = new Error('message')
    inner.stack = undefined
    const outer = new AggregateError([inner], 'outer')
    ctx['std:logger']('test').error(outer)
    expect(data).toBe('[E] test message +0ms\n')
  })

  it('format object', () => {
    vi.advanceTimersByTime(2)
    ctx['std:logger']('test').info({ foo: 'bar' })
    expect(data).toBe("[I] test { foo: 'bar' } +2ms\n")
  })

  it('custom formatter', () => {
    vi.advanceTimersByTime(1)
    exporter.formatters.x = () => 'custom'
    ctx['std:logger']('test').info('%x%%x')
    expect(data).toBe('[I] test custom%x +1ms\n')
  })

  it('log levels', () => {
    const logger = ctx['std:logger']('test')
    logger.debug('%C', 'foo bar')
    expect(data).toBe('')

    logger.level = 3
    logger.debug('%C', 'foo bar')
    expect(data).toBeTruthy()
  })

  it('label style', () => {
    exporter.label = { align: 'right', width: 10, margin: 2 }
    ctx['std:logger']('test').info('message\nmessage')
    expect(data).toBe([
      '      test  [I]  message\n',
      '                 message +0ms\n',
    ].join(''))
  })
})
