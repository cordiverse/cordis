import { defineProperty } from 'cosmokit'
import type { StandardSchemaV1 } from '@standard-schema/spec'
import type { Context } from './context.ts'
import type { Service } from './service.ts'

type MethodKey<T> = {
  [K in keyof T]-?: T[K] extends (...args: any[]) => any ? K : never
}[keyof T]

/**
 * Define methods on `proto` that forward calls to `this[property]` of type `T`.
 * For example, `mixin<EventEmitter>(proto, '_events', ['on'])` forwards `on` to the emitter.
 * Throws if a method already exists on the prototype or its prototype chain.
 * @experimental
 */
export function mixin<T>(proto: object, property: PropertyKey, methods: readonly NoInfer<MethodKey<T>>[]) {
  for (const key of methods) {
    if (key in proto) throw new Error(`property "${String(key)}" is already defined on the prototype`)
    defineProperty(proto, key, function (this: any, ...args: any[]) {
      return this[property][key](...args)
    })
  }
}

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

const RESERVED_WORDS = ['prototype', 'then']

/** @internal */
export function isSpecialProperty(prop: string) {
  return RESERVED_WORDS.includes(prop)
    || prop.startsWith('_')
    || parseInt(prop).toString() === prop
}

export interface Tracker {
  /** Resolve missing ordinary properties as services under this prefix. */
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
export function bindTraceable<T extends Function>(ctx: Context, callback: T): T {
  const trace = (value: any) => getTraceable(ctx, value)
  const bound = function (this: any, ...args: any[]) {
    let traced: any[] | undefined
    for (let i = 0; i < args.length; i++) {
      const value = args[i]
      const next = trace(value)
      if (next !== value) {
        if (!traced) traced = args.slice()
        traced[i] = next
      }
    }
    if (new.target) return Reflect.construct(callback, traced ?? args, new.target)
    return Reflect.apply(callback, trace(this), traced ?? args)
  }
  return bound as unknown as T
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
  const shadow = Object.assign(Object.create(useSite), { [symbols.shadow]: defSite })
  return withProp(receiver, property, shadow)
}

function createShadowMethod(ctx: Context, value: any, outer: any, shadow: {}) {
  return new Proxy(value, {
    apply: (target, thisArg, args) => {
      if (thisArg === outer) thisArg = shadow
      return getTraceable(ctx, Reflect.apply(target, thisArg, args))
    },
  })
}

// `ctx` may be a shadow, i.e. a pair of:
// - def site: where the accessing code was defined, governs service resolution
// - use site: where the service is consumed, governs intercept, isolate and effects
function createTraceable(ctx: Context, value: any, tracker: Tracker) {
  const defSite = (ctx[symbols.shadow] as Context | undefined) ?? ctx
  const useSite = getUseSite(ctx)
  const proxy = new Proxy(value, {
    get: (target, prop, receiver) => {
      if (prop === symbols.original) return target
      if (prop === symbols.caller) return defSite
      if (prop === tracker.property) return useSite
      if (typeof prop === 'symbol') {
        return Reflect.get(target, prop, receiver)
      }
      // `ctx` rather than `useSite`, so that `ctx.foo.bar` and `ctx['foo:bar']` are
      // governed by the same def site
      if (tracker.associate && !Reflect.has(target, prop) && !isSpecialProperty(prop)) {
        return Reflect.get(ctx, `${tracker.associate}:${prop}`)
      }
      let shadow: any, innerValue: any
      const desc = getPropertyDescriptor(target, prop)
      if (desc && 'value' in desc) {
        innerValue = desc.value
      } else {
        shadow = createShadow(useSite, target, tracker.property, receiver)
        innerValue = Reflect.get(target, prop, shadow)
      }
      const innerTracker = innerValue?.[symbols.tracker]
      if (innerTracker) {
        return createTraceable(useSite, innerValue, innerTracker)
      } else if (!tracker.noShadow && typeof innerValue === 'function') {
        shadow ??= createShadow(useSite, target, tracker.property, receiver)
        return createShadowMethod(useSite, innerValue, receiver, shadow)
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
      if (tracker.associate && !Reflect.has(target, prop) && !isSpecialProperty(prop)) {
        return Reflect.set(ctx, `${tracker.associate}:${prop}`, value)
      }
      const shadow = createShadow(useSite, target, tracker.property, receiver)
      return Reflect.set(target, prop, value, shadow)
    },
    has: (target, prop) => {
      if (Reflect.has(target, prop)) return true
      return !!tracker.associate && typeof prop === 'string' && !isSpecialProperty(prop) && `${tracker.associate}:${prop}` in ctx
    },
    apply: (target, thisArg, args) => {
      const receiver = tracker.noShadow
        ? proxy
        : createShadow(useSite, target, tracker.property, proxy)
      return applyTraceable(receiver, target, thisArg, args)
    },
  })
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

// V8 may qualify a method with its receiver and append an alias.
const BOUNDARY = '__cordis_boundary__'
const BOUNDARY_FRAME = new RegExp(`^ +at (?:async )?(?:\\S+\\.)?${BOUNDARY} (?:\\[as .+?\\] )?\\(`)

// Prefer `function` for callbacks with parameters: tsx may label an arrow's frame with a parameter name.
/** @internal */
export function boundary<T extends Function>(fn: T, enabled = true): T {
  if (enabled) Object.defineProperty(fn, 'name', { value: BOUNDARY })
  return fn
}

function trimStack(lines: string[], getStack?: () => string[]) {
  const index = lines.findIndex(line => BOUNDARY_FRAME.test(line))
  if (index < 0) return lines
  return [...lines.slice(0, index), ...getStack?.() ?? []]
}

/** @internal */
export function enhanceStack(reason: any, getStack?: () => string[]): unknown {
  try {
    const stack = reason?.stack
    if (typeof stack === 'string') reason.stack = trimStack(stack.split('\n'), getStack).join('\n')
  } catch {}
  return reason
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
export function buildStack(skipUntil: Function) {
  const target: { stack?: string } = {}
  Error.captureStackTrace(target, skipUntil)
  // Read the stack eagerly so V8 can release the captured frame receivers.
  const stack = target.stack!
  return () => trimStack(stack.split('\n').slice(1))
}
