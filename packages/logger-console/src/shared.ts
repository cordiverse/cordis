import { Context } from 'cordis'
import { Exporter, Formatter, Logger, Message } from '@cordisjs/logger'
import { Time } from 'cosmokit'
import z from 'schemastery'

export type ColorSupportLevel = 0 | 1 | 2 | 3

export interface LabelStyle {
  /** Minimum padded width of logger names. */
  width?: number
  /** Number of spaces separating the type prefix, logger name and message. */
  margin?: number
  /** Horizontal alignment of logger names within `width`. */
  align?: 'left' | 'right'
}

export namespace ConsoleExporter {
  export interface Config {
    /** Color support level (`false` or `0` for none, `1` for 16 colors, `2` or `3` for 256 colors). */
    colors?: false | ColorSupportLevel
    /** Maximum rendered line length before truncation. */
    maxLength?: number
    /** Per-logger maximum log levels; `default` applies to unlisted loggers. */
    levels?: Record<string, number>
    /** Append the elapsed time since the previous rendered message. */
    showDiff?: boolean
    /** Timestamp format template prefixed to each message; empty string omits timestamps. */
    showTime?: string
    /** Layout options for logger name labels. */
    label?: LabelStyle
  }
}

/** Log exporter that formats and prints Cordis log messages to the console. */
export class ConsoleExporter implements Exporter {
  /** Component name. */
  static readonly name = 'logger-console'
  /** Services required by `ConsoleExporter`. */
  static inject = ['std:logger']

  /** Configuration schema for `ConsoleExporter`. */
  static readonly schema: z<ConsoleExporter.Config> = z.object({
    colors: z.union([z.const(false), z.number()]).description('The color support level: `false` or `0` for no colors, `1` for 16 colors, and `2` or `3` for 256 colors with text decorations.'),
    maxLength: z.number().description('The maximum length of a line, beyond which the line is truncated. Defaults to 10240.'),
    levels: z.dict(z.number()).description('The maximum levels of the messages to print, keyed by logger name. The `default` key applies to the loggers that are not listed.'),
    showDiff: z.boolean().default(false).description('Append the time elapsed since the previous message.'),
    showTime: z.string().default('yyyy-MM-dd hh:mm:ss ').description('The template of the timestamp prefixed to each message. An empty string omits the timestamp.'),
    label: z.object({
      width: z.number().description('The width to which logger names are padded.'),
      margin: z.number().description('The number of spaces that separate the type prefix, the logger name and the message. Defaults to 1.'),
      align: z.union(['left', 'right']).description('The alignment of logger names within `width`.'),
    }).description('The layout of logger names.'),
  }) as z<ConsoleExporter.Config>

  colors!: false | ColorSupportLevel
  maxLength?: number
  levels?: Record<string, number>
  /** Whether to append the time elapsed since the previous message. */
  protected showDiff!: boolean
  /** Timestamp format template prefixed to each message. */
  protected showTime!: string
  /** Layout options for logger name labels. */
  label?: LabelStyle
  private timestamp: number

  formatters: Record<string, Formatter> = {}

  constructor(ctx: Context.Inject<'std:logger'>, config: ConsoleExporter.Config = {}) {
    Object.assign(this, this.getDefaults(), config)
    this.timestamp = Date.now()
    ctx['std:logger'].exporter(this)
  }

  /** Return default exporter options merged before applying user `config`. */
  protected getDefaults() {
    return {
      colors: false as false | ColorSupportLevel,
      showTime: 'yyyy-MM-dd hh:mm:ss ',
      showDiff: false,
    }
  }

  export(message: Message) {
    // eslint-disable-next-line no-console
    console.log(this.render(message))
  }

  /** Format a log `message` into a single console output string. */
  render(message: Message) {
    const prefix = `[${message.type[0].toUpperCase()}]`
    const space = ' '.repeat(this.label?.margin ?? 1)
    let indent = 3 + space.length, output = ''
    if (this.showTime) {
      indent += this.showTime.length
      output += Logger.color(this, 8, Time.template(this.showTime))
    }
    const code = Logger.code(message.name, this.colors)
    const label = Logger.color(this, code, message.name, ';1')
    const padLength = (this.label?.width ?? 0) + label.length - message.name.length
    if (this.label?.align === 'right') {
      output += label.padStart(padLength) + space + prefix + space
      indent += (this.label.width ?? 0) + space.length
    } else {
      output += prefix + space + label.padEnd(padLength) + space
    }
    output += Logger.format(this, message).replace(/\n/g, '\n' + ' '.repeat(indent))
    if (this.showDiff && this.timestamp) {
      const diff = message.ts - this.timestamp
      output += Logger.color(this, code, ' +' + Time.format(diff))
    }
    this.timestamp = message.ts
    return output
  }
}

export default ConsoleExporter
