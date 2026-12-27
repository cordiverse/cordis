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

/** Where an expression is written, and the frames of the declaration that contains it. */
export interface ExprTrace {
  label: string
  locate: (offset: number) => SourceLocation | undefined
  getStack: () => string[]
}

/** Evaluate an expression. With `trace`, frames of a thrown error are relocated to the expression source. */
export function evaluate(ctx: object, expr: string, trace?: ExprTrace) {
  if (!trace) return wrapper(ctx, expr)
  // unique, to tell nested evaluations apart
  const marker = `<cordis:expression#${++counter}>`
  try {
    return wrapper(ctx, `${expr}\n//# sourceURL=${marker}`)
  } catch (error) {
    enhanceStack(error, trace.getStack, stack => traceEvaluation(stack, expr, marker, trace))
    throw error
  }
}

/** Evaluate the expressions in a value, skipping `RawValue` nodes. */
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
    return evaluate(ctx, value.__jsExpr, {
      label: path.map(String).join('.'),
      locate: (offset: number) => getLocation?.(path, offset),
      getStack: getStack ?? (() => []),
    })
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

function traceEvaluation(stack: string, expr: string, marker: string, trace: ExprTrace) {
  const start = trace.locate(0)
  const lines = stack.split('\n')
  const parsed = lines.map(parseFrame)
  const last = parsed.findLastIndex(frame => frame?.file === marker)
  const cut = parsed.findIndex((frame, index) => index > last && frame?.file === WRAPPER)
  // A truncated stack can still contain the expression but not its wrapper.
  const end = cut < 0 ? lines.length : cut
  const hasEntry = last === end - 1 && (cut >= 0 || parsed[last]?.name === 'eval')
  const frames = lines.slice(0, end).map((line, index) => {
    const frame = parsed[index]
    if (frame?.file !== marker) return line
    const offset = toOffset(expr, frame.line, frame.column)
    const location = offset ? trace.locate(offset) ?? start : start
    // V8 names both the expression and its anonymous functions `eval`
    const name = hasEntry && index === last ? trace.label : frame.name === 'eval' ? undefined : frame.name
    if (!location) return `${frame.prefix}${name ?? '<anonymous>'}`
    const where = formatLocation(location)
    return name ? `${frame.prefix}${name} (${where})` : `${frame.prefix}${where}`
  })
  // Syntax errors and short stacks can lack an expression entry frame.
  if (!hasEntry) {
    frames.push(start ? `    at ${trace.label} (${formatLocation(start)})` : `    at ${trace.label}`)
  }
  return frames
}

export function swap<T extends {}>(target: T, source?: T | null) {
  for (const key of Reflect.ownKeys(target)) {
    Reflect.deleteProperty(target, key)
  }
  for (const key of Reflect.ownKeys(source || {})) {
    Reflect.defineProperty(target, key, Reflect.getOwnPropertyDescriptor(source!, key)!)
  }
}

export function formatLocation(location: SourceLocation) {
  return `${location.filename}:${location.line}:${location.column}`
}

export function formatIssue(message: string, location?: SourceLocation, path?: string) {
  const where = [path, location && formatLocation(location)].filter(Boolean).join(', ')
  return where ? `  - ${message} (at ${where})` : `  - ${message}`
}

export interface Issue {
  message: string
  path: PropertyKey[]
}

export type Locate = (path: PropertyKey[]) => SourceLocation | undefined

export function formatIssues(title: string, issues: readonly Issue[], locate?: Locate) {
  const lines = issues.map(({ message, path }) => {
    return formatIssue(message, locate?.(path), path.length ? path.map(String).join('.') : undefined)
  })
  return `${title}:\n${lines.join('\n')}`
}

export function enhanceStack(error: any, getStack: () => string[], transform: (stack: string) => string[]) {
  try {
    const stack = error?.stack
    if (typeof stack !== 'string') return
    error.stack = [...transform(stack), ...getStack()].join('\n')
  } catch {}
}
