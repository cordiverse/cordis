import { defineProperty, hyphenate } from 'cosmokit'
import { Context } from './context.ts'
import { Fiber } from './fiber.ts'
import { Service } from './service.ts'
import { createCallable, isObject, joinPrototype, symbols, Tracker } from './utils.ts'

export type LoggerType = 'error' | 'info' | 'warn' | 'debug'

export type LoggerMethod = (format: any, ...param: any[]) => void

export type Formatter = (value: any, exporter: Exporter, message: Message) => any

export const enum LoggerLevel {
  ERROR = 0,
  WARN = 1,
  INFO = 2,
  DEBUG = 3,
}

export interface Message {
  sn: number
  ts: number
  name: string
  type: LoggerType
  level: number
  args: any[]
  fiber?: WeakRef<Fiber>
}

export interface Exporter {
  colors?: number | false
  maxLength?: number
  levels?: Record<string, number>
  formatters?: Record<string, Formatter>
  export(message: Message): void
}

// Serialize circular references and bigints, which `JSON.stringify()` rejects.
function stringify(value: any) {
  const ancestors: any[] = []
  return JSON.stringify(value, function (this: any, key, value) {
    if (typeof value === 'bigint') return `${value}n`
    if (typeof value !== 'object' || value === null) return value
    // `this` is the object that holds `value`, so the ancestors after it are no longer on the path.
    while (ancestors.length && ancestors.at(-1) !== this) ancestors.pop()
    if (ancestors.includes(value)) return '[Circular]'
    ancestors.push(value)
    return value
  })
}

// Format a value without throwing. A failed formatter falls back to `String(value)` only if
// `reveal` is set, since a formatter provided by an exporter may exist to hide the value.
function safeFormat(value: any, format: () => any, reveal: boolean) {
  try {
    return String(format())
  } catch {}
  if (reveal) {
    try {
      return String(value)
    } catch {}
  }
  return '[unformattable]'
}

export const defaultFormatters: Record<string, Formatter> = {
  s: (value) => String(value),
  d: (value) => Math.trunc(Number(value)),
  i: (value) => Math.trunc(Number(value)),
  f: (value) => Number(value),
  o: (value) => stringify(value),
  O: (value) => stringify(value),
  c: () => '',
  C: (value, exporter, message) => {
    return Logger.color(exporter, Logger.code(message.name, exporter.colors), value)
  },
}

export interface LoggerOptions {
  name: string
  meta?: Partial<Message>
  level?: number
}

export interface Logger extends LoggerOptions {}
export interface Logger extends Record<LoggerType, LoggerMethod> {}

function expandError(value: any, visited = new Set<Error>(), result: any[] = []) {
  let cause: any, errors: any[] | undefined
  try {
    if (!(value instanceof Error)) {
      result.push(value)
      return result
    }
    // each error is logged once, which also terminates a cyclic chain
    if (visited.has(value)) return result
    visited.add(value)
    cause = value.cause
    if (!cause) {
      const members = value['errors']
      // copy the members, so that a failed iteration does not leave a partial result
      if (Array.isArray(members) && members.length) errors = [...members]
    }
  } catch {
    result.push(value)
    return result
  }
  if (cause) {
    expandError(cause, visited, result)
    result.push(value)
  } else if (errors) {
    for (const error of errors) expandError(error, visited, result)
  } else {
    result.push(value)
  }
  return result
}

export class Logger {
  static color(exporter: Exporter, code: number, value: any, decoration = '') {
    if (!exporter.colors) return '' + value
    return `\u001b[3${code < 8 ? code : '8;5;' + code}${exporter.colors >= 2 ? decoration : ''}m${value}\u001b[0m`
  }

  static code(name: string, level?: false | number) {
    let hash = 0
    for (let i = 0; i < name.length; i++) {
      hash = ((hash << 3) - hash) + name.charCodeAt(i) + 13
      hash |= 0
    }
    const colors = !level ? [] : level >= 2 ? c256 : c16
    return colors[Math.abs(hash) % colors.length]
  }

  static format(exporter: Exporter, message: Message): string {
    const args = message.args.slice()
    if (args[0] instanceof Error) {
      args[0] = args[0].stack || args[0].message
      args.unshift('%s')
    } else if (typeof args[0] !== 'string') {
      args.unshift('%o')
    }

    let format: string = args.shift()
    format = format.replace(/%([a-zA-Z%])/g, (match, char) => {
      if (match === '%%') return '%'
      const custom = exporter.formatters?.[char]
      const formatter = custom ?? defaultFormatters[char]
      if (typeof formatter === 'function') {
        const value = args.shift()
        return safeFormat(value, () => formatter(value, exporter, message), !custom)
      }
      return match
    })

    const customO = exporter.formatters?.o
    const oFormatter = customO ?? defaultFormatters.o
    for (const arg of args) {
      if (typeof arg === 'object' && arg) {
        format += ' ' + safeFormat(arg, () => oFormatter(arg, exporter, message), !customO)
      } else {
        format += ' ' + safeFormat(arg, () => arg, true)
      }
    }

    const { maxLength = 10240 } = exporter
    return format.split(/\r?\n/g).map(line => {
      return line.slice(0, maxLength) + (line.length > maxLength ? '...' : '')
    }).join('\n')
  }

  constructor(options: LoggerOptions, private service: LoggerService) {
    Object.assign(this, options)
    this.error = this._method('error', LoggerLevel.ERROR)
    this.info = this._method('info', LoggerLevel.INFO)
    this.warn = this._method('warn', LoggerLevel.WARN)
    this.debug = this._method('debug', LoggerLevel.DEBUG)
  }

  private _method(type: LoggerType, level: number): LoggerMethod {
    return (...args: any[]) => {
      // `expandError()` decides whether a single object is an error, since the check itself may throw
      if (args.length === 1 && isObject(args[0])) {
        for (const value of expandError(args[0])) {
          this._dispatch(type, level, [value])
        }
      } else {
        this._dispatch(type, level, args)
      }
    }
  }

  private _dispatch(type: LoggerType, level: number, args: any[]) {
    const sn = ++this.service['_snMessage']
    const ts = Date.now()
    for (const exporter of this.service.exporters.values()) {
      const targetLevel = exporter.levels?.[this.name] ?? exporter.levels?.default ?? this.level ?? LoggerLevel.INFO
      if (targetLevel < level) continue
      const message: Message = { sn, ts, type, level, name: this.name, ...this.meta, args }
      exporter.export(message)
    }
  }
}

export const c16 = [6, 2, 3, 4, 5, 1]
export const c256 = [
  20, 21, 26, 27, 32, 33, 38, 39, 40, 41, 42, 43, 44, 45, 56, 57, 62,
  63, 68, 69, 74, 75, 76, 77, 78, 79, 80, 81, 92, 93, 98, 99, 112, 113,
  129, 134, 135, 148, 149, 160, 161, 162, 163, 164, 165, 166, 167, 168,
  169, 170, 171, 172, 173, 178, 179, 184, 185, 196, 197, 198, 199, 200,
  201, 202, 203, 204, 205, 206, 207, 208, 209, 214, 215, 220, 221,
]

export namespace LoggerService {
  export interface Intercept {
    name?: string
    level?: number
  }
}

export interface LoggerService extends Record<LoggerType, LoggerMethod> {
  (name?: string): Logger
}

export class LoggerService {
  declare [symbols.metadata]: LoggerService.Intercept

  bufferSize = 1000
  buffer: Message[] = []
  ctx!: Context

  private _snMessage = 0
  private _snExporter = 0
  exporters = new Map<number, Exporter>()

  constructor(ctx: Context) {
    const tracker: Tracker = {
      property: 'ctx',
      noShadow: true,
    }
    const self = createCallable('logger', joinPrototype(Object.getPrototypeOf(this), Function.prototype), tracker) as unknown as LoggerService
    Object.assign(self, this)
    self.ctx = ctx
    defineProperty(self, symbols.tracker, tracker)

    self.exporter({
      colors: 3,
      export: (message) => {
        self.buffer.push(message)
        // for better performance
        const overflow = self.buffer.length - self.bufferSize
        if (overflow === 1) {
          self.buffer.shift()
        } else if (overflow > 1) {
          self.buffer.splice(0, overflow)
        }
      },
    })

    return self
  }

  exporter(exporter: Exporter) {
    return this.ctx.effect(() => {
      const id = ++this._snExporter
      this.exporters.set(id, exporter)
      return () => this.exporters.delete(id)
    }, 'ctx.logger.exporter()')
  }

  [symbols.invoke](name?: string): Logger {
    const caller = (this as any)[symbols.caller] as Context | undefined
    const config: LoggerService.Intercept = Service.prototype[Service.resolveIntercept].call(this)
    const fiber = (caller ?? this.ctx).fiber
    name ??= config.name
    name ??= hyphenate(fiber.name)
    return new Logger({
      name,
      level: config.level,
      meta: { fiber: new WeakRef(fiber) },
    }, this)
  }

  static {
    for (const type of ['error', 'info', 'warn', 'debug'] as const) {
      ;(LoggerService.prototype as any)[type] = function (this: LoggerService, ...args: any[]) {
        return (this as any)()[type](...args)
      }
    }
  }
}
