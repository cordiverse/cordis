import { valueMap } from 'cosmokit'

// frames above the wrapper belong to the expression
const WRAPPER = '<cordis:evaluate>'

// eslint-disable-next-line no-new-func
const wrapper = new Function('ctx', 'expr', `
  with (ctx) {
    return eval(expr)
  }
//# sourceURL=${WRAPPER}`) as ((ctx: object, expr: string) => any)

let counter = 0

/** JavaScript expression wrapper evaluated against the declaration context. */
export interface JsExpr {
  /**
   * Source text of the JavaScript expression.
   * @experimental
   */
  __jsExpr: string
}

/** Wrapper preserving a literal value without expression interpolation. */
export interface RawValue<T = any> {
  /**
   * Uninterpolated literal value.
   * @experimental
   */
  __rawValue: T
}

/** Test whether `value` is a `JsExpr` wrapper. */
export function isJsExpr(value: any): value is JsExpr {
  return value instanceof Object && typeof value.__jsExpr === 'string'
}

/** Test whether `value` is a `RawValue` wrapper. */
export function isRawValue(value: any): value is RawValue {
  return value instanceof Object && '__rawValue' in value
}

/** 1-based, with columns in UTF-16 code units. */
export interface SourceLocation {
  filename: string
  line: number
  column: number
}

/**
 * Where an expression is written, and the frames of the declaration that contains it.
 * @internal
 */
export interface ExprTrace {
  label: string
  locate: (offset: number) => SourceLocation | undefined
  getStack: () => string[]
}

/**
 * Evaluate an expression. With `trace`, frames of a thrown error are relocated to the expression source.
 * @internal
 */
export function evaluate(ctx: object, expr: string, trace?: ExprTrace) {
  if (!trace) return wrapper(ctx, expr)
  // unique, to tell nested evaluations apart
  const marker = `<cordis:expression#${++counter}>`
  try {
    return wrapper(ctx, `${expr}\n//# sourceURL=${marker}`)
  } catch (error) {
    traceEvaluation(error, expr, marker, trace)
    throw error
  }
}

/**
 * Evaluate the expressions in a value, skipping `RawValue` nodes. With `getLocation`, see `evaluate()`.
 * @internal
 */
export function interpolate(
  ctx: object,
  value: any,
  path: PropertyKey[],
  getLocation?: (path: PropertyKey[], offset?: number) => SourceLocation | undefined,
  getStack?: () => string[],
): any {
  if (isRawValue(value)) {
    return value.__rawValue
  } else if (isJsExpr(value)) {
    const trace = getLocation ? {
      label: path.map(String).join('.'),
      locate: (offset: number) => getLocation(path, offset),
      getStack: getStack ?? (() => []),
    } : undefined
    return evaluate(ctx, value.__jsExpr, trace)
  } else if (!value || typeof value !== 'object') {
    return value
  } else if (Array.isArray(value)) {
    return value.map((item, index) => interpolate(ctx, item, [...path, index], getLocation, getStack))
  } else {
    return valueMap(value, (item, key) => interpolate(ctx, item, [...path, key], getLocation, getStack))
  }
}

const framePattern = /^(\s+at )(?:(.+) \((.+):(\d+):(\d+)\)|(.+):(\d+):(\d+))$/

function parseFrame(line: string) {
  const match = line.match(framePattern)
  if (!match) return
  const [, prefix, name, file = match[6], row = match[7], column = match[8]] = match
  return { prefix, name, file, line: +row, column: +column }
}

function toOffset(source: string, line: number, column: number) {
  const pattern = /\r\n?|[\n\u2028\u2029]/g
  let start = 0
  for (let i = 1; i < line; i++) {
    if (!pattern.exec(source)) return
    start = pattern.lastIndex
  }
  return start + column - 1
}

function traceEvaluation(error: any, expr: string, marker: string, trace: ExprTrace) {
  if (typeof error?.stack !== 'string') return
  const outer = trace.getStack()
  const start = trace.locate(0)
  if (!outer.length && !start) return

  const lines: string[] = error.stack.split('\n')
  const head = lines.findIndex(line => parseFrame(line))
  if (head === -1) return
  let last = -1
  for (let i = head; i < lines.length; i++) {
    if (parseFrame(lines[i])?.file === marker) last = i
  }
  const cut = lines.findIndex((line, index) => index >= head && index > last && parseFrame(line)?.file === WRAPPER)
  // the stack may be cut short by `Error.stackTraceLimit`
  if (cut === -1) return

  const frames = lines.slice(head, cut).map((line, index) => {
    const frame = parseFrame(line)
    if (frame?.file !== marker) return line
    const offset = toOffset(expr, frame.line, frame.column)
    const location = offset === undefined ? undefined : trace.locate(offset)
    const where = location ? formatLocation(location) : `${frame.file}:${frame.line}:${frame.column}`
    // V8 names both the expression and its anonymous functions `eval`
    const name = head + index === cut - 1 ? trace.label : frame.name === 'eval' ? undefined : frame.name
    return name ? `${frame.prefix}${name} (${where})` : `${frame.prefix}${where}`
  })
  // a syntax error has no frame of its own
  if (last !== cut - 1) {
    frames.push(start ? `    at ${trace.label} (${formatLocation(start)})` : `    at ${trace.label}`)
  }
  try {
    error.stack = [...lines.slice(0, head), ...frames, ...outer].join('\n')
  } catch {}
}

/** @internal */
export function swap<T extends {}>(target: T, source?: T | null) {
  for (const key of Reflect.ownKeys(target)) {
    Reflect.deleteProperty(target, key)
  }
  for (const key of Reflect.ownKeys(source || {})) {
    Reflect.defineProperty(target, key, Reflect.getOwnPropertyDescriptor(source!, key)!)
  }
}

/** @internal */
export function formatLocation(location: SourceLocation) {
  return `${location.filename}:${location.line}:${location.column}`
}

/** @internal */
export function formatIssue(message: string, location?: SourceLocation, path?: string) {
  const where = [path, location && formatLocation(location)].filter(Boolean).join(', ')
  return where ? `  - ${message} (at ${where})` : `  - ${message}`
}

/** @internal */
export interface Issue {
  message: string
  path: PropertyKey[]
}

/** @internal */
export type Locate = (path: PropertyKey[]) => SourceLocation | undefined

/** @internal */
export function formatIssues(title: string, issues: readonly Issue[], locate?: Locate) {
  const lines = issues.map(({ message, path }) => {
    return formatIssue(message, locate?.(path), path.length ? path.map(String).join('.') : undefined)
  })
  return `${title}:\n${lines.join('\n')}`
}

/** @internal */
export function relocate(error: Error, message: string, frames: string[]) {
  error.message = message
  error.stack = [`${error.name}: ${message}`, ...frames].join('\n')
}
