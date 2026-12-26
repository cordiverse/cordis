import { defineProperty } from 'cosmokit'
import type { StandardSchemaV1 } from '@standard-schema/spec'
import type { Context } from './context.ts'
import type { Service } from './service.ts'

const kValidationError = Symbol.for('ValidationError')

function formatPath(path: StandardSchemaV1.Issue['path']) {
  return ValidationError.normalizePath(path).map(String).join('.')
}

/**
 * Error thrown when a value fails {@link https://standardschema.dev/ | Standard Schema} validation.
 * @experimental
 * @instance error
 */
export class ValidationError extends TypeError {
  /**
   * Create a `ValidationError` from {@link https://standardschema.dev/ | Standard Schema} validation issues.
   * @param message - summary prefix prepended to the formatted issue list (defaults to `'invalid config'`).
   */
  constructor(
    /** {@link https://standardschema.dev/ | Standard Schema} validation issues reported for the value. */
    public issues: readonly StandardSchemaV1.Issue[],
    message = 'invalid config',
  ) {
    super(`${message}:\n` + issues.map(issue => {
      if (issue.path?.length) {
        return `  - ${issue.message} (at ${formatPath(issue.path)})`
      } else {
        return `  - ${issue.message}`
      }
    }).join('\n'))
  }

  /** Test whether `error` is a `ValidationError`. */
  static is(error: unknown): error is ValidationError {
    return !!error?.[kValidationError]
  }

  /**
   * Extract plain property keys from a Standard Schema issue path.
   * @hidden
   */
  static normalizePath(path: StandardSchemaV1.Issue['path'] = []) {
    return path.map(segment => typeof segment === 'object' ? segment.key : segment)
  }
}

Object.defineProperties(ValidationError.prototype, {
  name: { value: 'ValidationError', writable: true, configurable: true },
  [kValidationError]: { value: true },
})

export interface Tracker {
  associate?: string
  property?: string
  noShadow?: boolean
}

/**
 * Shared global symbols used internally and re-exposed as static constants on `Context` and `Service`.
 * @experimental
 */
export const symbols = {
  // internal symbols
  shadow: Symbol.for('cordis.shadow'),
  caller: Symbol.for('cordis.caller'),
  receiver: Symbol.for('cordis.receiver'),
  original: Symbol.for('cordis.original'),
  decorator: Symbol.for('cordis.decorator'),
  initHooks: Symbol.for('cordis.initHooks'),
  checkProto: Symbol.for('cordis.checkProto'),

  // context symbols
  root: Symbol.for('cordis.root') as typeof Context.root,
  filter: Symbol.for('cordis.filter') as typeof Context.filter,
  isolate: Symbol.for('cordis.isolate') as typeof Context.isolate,
  intercept: Symbol.for('cordis.intercept') as typeof Context.intercept,
  events: Symbol.for('cordis.events') as typeof Context.events,
  services: Symbol.for('cordis.services') as typeof Context.services,
  components: Symbol.for('cordis.components') as typeof Context.components,

  // service symbols
  init: Symbol.for('cordis.init') as typeof Service.init,
  check: Symbol.for('cordis.check') as typeof Service.check,
  invoke: Symbol.for('cordis.invoke') as typeof Service.invoke,
  metadata: Symbol.for('cordis.metadata') as typeof Service.metadata,
  extend: Symbol.for('cordis.extend') as typeof Service.extend,
  tracker: Symbol.for('cordis.tracker') as typeof Service.tracker,
  mergeIntercept: Symbol.for('cordis.mergeIntercept') as typeof Service.mergeIntercept,
  resolveIntercept: Symbol.for('cordis.resolveIntercept') as typeof Service.resolveIntercept,
}

const GeneratorFunction = function* () {}.constructor
const AsyncGeneratorFunction = async function* () {}.constructor

/** @internal */
export function isConstructor(func: any): func is new (...args: any) => any {
  // async function or arrow function
  if (!func.prototype) return false
  // generator function (a malformed definition is not rejected: `mock.fn()` is proxied)
  // we cannot use below check because `mock.fn()` is proxied
  // if (func.prototype.constructor !== func) return false
  if (func instanceof GeneratorFunction) return false
  // polyfilled AsyncGeneratorFunction === Function
  if (AsyncGeneratorFunction !== Function && func instanceof AsyncGeneratorFunction) return false
  return true
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return isObject(value) && typeof (value as PromiseLike<unknown>).then === 'function'
}

/** @internal */
export function tryAwaitable<T, U>(
  callback: () => T | PromiseLike<T>,
  resolve: (value: T) => U,
  reject?: (reason: unknown) => U,
): U | Promise<U> {
  let value: T | PromiseLike<T>
  try {
    value = callback()
    if (isThenable(value)) {
      return Promise.resolve(value).then(resolve, reject)
    }
  } catch (error) {
    if (!reject) throw error
    return reject(error)
  }
  return resolve(value)
}

/** @internal */
export function joinPrototype(proto1: {}, proto2: {}) {
  if (proto1 === Object.prototype) return proto2
  const result = Object.create(joinPrototype(Object.getPrototypeOf(proto1), proto2))
  for (const key of Reflect.ownKeys(proto1)) {
    Object.defineProperty(result, key, Object.getOwnPropertyDescriptor(proto1, key)!)
  }
  return result
}

/** @internal */
export function isObject(value: any): value is {} {
  return value && (typeof value === 'object' || typeof value === 'function')
}

/** @internal */
export function getPropertyDescriptor(target: any, prop: string | symbol) {
  let proto = target
  while (proto) {
    const desc = Reflect.getOwnPropertyDescriptor(proto, prop)
    if (desc) return desc
    proto = Object.getPrototypeOf(proto)
  }
}

/** @internal */
export function getTraceable<T>(ctx: Context, value: T): T {
  if (!isObject(value)) return value
  if (Object.hasOwn(value, symbols.shadow)) {
    return Object.getPrototypeOf(value)
  }
  const tracker = value[symbols.tracker]
  if (!tracker) return value
  return createTraceable(ctx, value, tracker)
}

/** @internal */
export function withProps(target: any, props?: {}) {
  if (!props) return target
  return new Proxy(target, {
    get: (target, prop, receiver) => {
      if (prop in props && prop !== 'constructor') return Reflect.get(props, prop, receiver)
      return Reflect.get(target, prop, receiver)
    },
    set: (target, prop, value, receiver) => {
      if (prop in props && prop !== 'constructor') return Reflect.set(props, prop, value, receiver)
      return Reflect.set(target, prop, value, receiver)
    },
  })
}

function withProp(target: any, prop: string | symbol, value: any) {
  return withProps(target, Object.defineProperty(Object.create(null), prop, {
    value,
    writable: false,
  }))
}

/**
 * Resolve the use site of `ctx`, which is the prototype of `ctx` if `ctx` is a shadow.
 * @internal
 */
export function getUseSite(ctx: Context): Context {
  return ctx[symbols.shadow] ? Object.getPrototypeOf(ctx) : ctx
}

function createShadow(useSite: Context, target: any, property: string | undefined, receiver: any) {
  if (!property) return receiver
  const value = getPropertyDescriptor(target, property)?.value
  if (!value) return receiver
  const defSite = (value[symbols.shadow] as Context | undefined) ?? value
  return withProp(receiver, property, useSite.extend({ [symbols.shadow]: defSite }))
}

const methodCache = new WeakMap<object, WeakMap<Function, Function>>()

function createShadowMethod(ctx: Context, value: any, outer: any, shadow: {}) {
  let byFn = methodCache.get(shadow)
  const cached = byFn?.get(value)
  if (cached) return cached
  const wrapped = new Proxy(value, {
    apply: (target, thisArg, args) => {
      if (thisArg === outer) thisArg = shadow
      return getTraceable(ctx, Reflect.apply(target, thisArg, args))
    },
  })
  if (!byFn) methodCache.set(shadow, byFn = new WeakMap())
  byFn.set(value, wrapped)
  return wrapped
}

const traceableCache = new WeakMap<Context, WeakMap<object, { tracker: Tracker; proxy: any }>>()

// `ctx` may be a shadow, i.e. a pair of:
// - def site: where the accessing code was defined, governs service resolution
// - use site: where the service is consumed, governs intercept, isolate and effects
function createTraceable(ctx: Context, value: any, tracker: Tracker) {
  let byTarget = traceableCache.get(ctx)
  const cached = byTarget?.get(value)
  if (cached && cached.tracker === tracker) return cached.proxy

  const defSite = (ctx[symbols.shadow] as Context | undefined) ?? ctx
  const useSite = getUseSite(ctx)
  const serviceProps = tracker.associate ? useSite[symbols.services]?.['props'] : undefined
  let shadowCache: any, shadowDefProp: any
  const getShadow = (receiver: any) => {
    if (receiver !== proxy && (!shadowCache || receiver !== shadowCache)) {
      return createShadow(useSite, value, tracker.property, receiver)
    }
    const defProp = tracker.property && getPropertyDescriptor(value, tracker.property)?.value
    if (!defProp) {
      shadowCache = shadowDefProp = undefined
      return proxy
    }
    if (shadowCache && defProp === shadowDefProp) return shadowCache
    shadowDefProp = defProp
    return shadowCache = createShadow(useSite, value, tracker.property, proxy)
  }

  const proxy: any = new Proxy(value, {
    get: (target, prop, receiver) => {
      if (prop === symbols.original) return target
      if (prop === symbols.caller) return defSite
      if (prop === tracker.property) return useSite
      if (typeof prop === 'symbol') {
        return Reflect.get(target, prop, receiver)
      }
      // `ctx` rather than `useSite`, so that `ctx.foo.bar` and `ctx['foo:bar']` are
      // governed by the same def site
      if (serviceProps?.[`${tracker.associate}:${prop}`]) {
        return Reflect.get(ctx, `${tracker.associate}:${prop}`, withProp(ctx, symbols.receiver, receiver))
      }
      let shadow: any, innerValue: any
      const desc = getPropertyDescriptor(target, prop)
      if (desc && 'value' in desc) {
        innerValue = desc.value
      } else {
        shadow = getShadow(receiver)
        innerValue = Reflect.get(target, prop, shadow)
      }
      const innerTracker = innerValue?.[symbols.tracker]
      if (innerTracker) {
        return createTraceable(useSite, innerValue, innerTracker)
      } else if (!tracker.noShadow && typeof innerValue === 'function') {
        shadow ??= getShadow(receiver)
        const outer = receiver === shadowCache ? proxy : receiver
        return createShadowMethod(useSite, innerValue, outer, shadow)
      } else {
        return innerValue
      }
    },
    set: (target, prop, value, receiver) => {
      if (prop === symbols.original) return false
      if (prop === symbols.caller) return false
      if (prop === tracker.property) return false
      if (typeof prop === 'symbol') {
        return Reflect.set(target, prop, value, receiver)
      }
      if (serviceProps?.[`${tracker.associate}:${prop}`]) {
        return Reflect.set(ctx, `${tracker.associate}:${prop}`, value, withProp(ctx, symbols.receiver, receiver))
      }
      const shadow = getShadow(receiver)
      return Reflect.set(target, prop, value, shadow)
    },
    apply: (target, thisArg, args) => {
      const receiver = tracker.noShadow
        ? proxy
        : getShadow(proxy)
      return applyTraceable(receiver, target, thisArg, args)
    },
  })
  if (!byTarget) traceableCache.set(ctx, byTarget = new WeakMap())
  byTarget.set(value, { tracker, proxy })
  return proxy
}

function applyTraceable(proxy: any, value: any, thisArg: any, args: any[]) {
  if (!value[symbols.invoke]) return Reflect.apply(value, thisArg, args)
  return value[symbols.invoke].apply(proxy, args)
}

/** @internal */
export function createCallable(name: string, proto: {}, tracker: Tracker) {
  const self = function (this: any, ...args: any[]) {
    const proxy = createTraceable(self['ctx'], self, tracker)
    return Reflect.apply(proxy, this, args)
  }
  defineProperty(self, 'name', name)
  return Object.setPrototypeOf(self, proto)
}

/** @experimental */
export interface StackInfo {
  offset: number
  error: Error
}

function handleError(info: StackInfo, reason: any, getStack: () => string[]): never {
  // a value without a stack is thrown as it is, and wrapped by `formatError()` when reported
  if (typeof reason?.stack !== 'string') throw reason

  // long stack trace
  const innerLines = info.error.stack!.split('\n')
  const lines: string[] = reason.stack.split('\n')
  let index = lines.indexOf(innerLines[2])
  if (index === -1) throw reason

  index -= info.offset
  while (index > 0) {
    if (!lines[index - 1].endsWith(' (<anonymous>)')) break
    index -= 1
  }
  lines.splice(index, Infinity, ...getStack())
  reason.stack = lines.join('\n')
  throw reason
}

/**
 * Run `callback` and splice outer stack frames from `getStack` into any
 * synchronous or asynchronous error carrying a `stack` property.
 * @experimental
 */
export function composeError<T>(callback: (info: StackInfo) => T, getStack = buildStack()): T {
  const info: StackInfo = { offset: 1, error: new Error() }

  try {
    const result: any = callback(info)
    if (isObject(result) && 'then' in result) {
      return (result as any).then(undefined, (reason) => handleError(info, reason, getStack)) as T
    } else {
      return result
    }
  } catch (reason: any) {
    handleError(info, reason, getStack)
  }
}

/** @internal */
export function formatError(reason: unknown, getStack: () => string[]) {
  if (typeof (reason as any)?.stack === 'string') return reason
  // `new Error()` cannot convert a symbol
  const error = new Error(typeof reason === 'symbol' ? reason.toString() : reason as any)
  const lines = error.stack!.split('\n')
  lines.splice(1, Infinity, ...getStack())
  error.stack = lines.join('\n')
  return error
}

/** @internal */
export interface SuppressedError extends Error {
  error: any
  suppressed: any
}

/** @internal */
export interface SuppressedErrorConstructor {
  new (error: any, suppressed: any, message?: string): SuppressedError
  (error: any, suppressed: any, message?: string): SuppressedError
  readonly prototype: SuppressedError
}

function createSuppressedError(): SuppressedErrorConstructor {
  const data = (value: unknown) => ({
    value, writable: true, configurable: true, enumerable: false,
  })

  function SuppressedError(error: unknown, suppressed: unknown, message?: string) {
    const result = Reflect.construct(Error, [message], new.target ?? SuppressedError)
    return Object.defineProperties(result, {
      error: data(error),
      suppressed: data(suppressed),
    })
  }

  Object.setPrototypeOf(SuppressedError, Error)
  Object.setPrototypeOf(SuppressedError.prototype, Error.prototype)
  Object.defineProperties(SuppressedError.prototype, {
    name: data('SuppressedError'),
    message: data(''),
  })
  Object.defineProperty(SuppressedError, 'prototype', { writable: false })

  return SuppressedError as unknown as SuppressedErrorConstructor
}

/** @internal */
export const SuppressedError: SuppressedErrorConstructor = (globalThis as any).SuppressedError ?? createSuppressedError()

/** @internal */
export function buildStack(offset = 0) {
  // Read the stack eagerly so V8 can release the captured frame receivers.
  const stack = new Error().stack!
  return () => stack.split('\n').slice(3 + offset)
}
