import { defineProperty, Dict, isNullable } from 'cosmokit'
import { Context } from './context.ts'
import { EventEmitter } from './events.ts'
import { getTraceable, symbols, withProps } from './utils.ts'
import type { Disposable, Fiber } from './fiber.ts'

declare module './context.ts' {
  interface Context extends Pick<ServiceRegistry, 'get' | 'set'> {}
}

/**
 * Ambient map from service names to their runtime implementations.
 * Service packages augment this interface through `declare module 'cordis'`.
 * @instance ctx
 */
export interface Services {}

export type ServiceKeys = keyof Services & string

// Construct the native error thrown by a failed access from its placeholder.
// This function must be called directly in a proxy trap,
// so that the second and third lines of the stack are this function and the trap.
function enhanceAccessError(placeholder: Error) {
  const error = new Error(placeholder.message)
  const lines = error.stack!.split('\n')
  lines.splice(0, 3, `Error: ${error.message}`)
  error.stack = lines.join('\n')
  return error
}

// An access creates this placeholder before its outcome is known, since capturing a stack is costly.
function createAccessError(message: string): Error {
  const error = Object.create(Error.prototype)
  error.message = message
  return error
}

const RESERVED_WORDS = ['prototype', 'then']

// symbol-keyed properties whose values are traced like string-keyed ones
const INTERNAL_SERVICES: (string | symbol)[] = [symbols.events, symbols.services, symbols.components]

// - is a symbol
// - is a reserved word (prototype, then)
// - round-trips through `parseInt` (0, 1, 2, ... and `NaN`)
// - starts with `_`
function isSpecialProperty(prop: string | symbol): prop is symbol {
  return typeof prop === 'symbol'
    || RESERVED_WORDS.includes(prop)
    || parseInt(prop).toString() === prop
    || prop.startsWith('_')
}

class NamespaceHandler implements ProxyHandler<object> {
  constructor(private ctx: Context, private prefix: string) {}

  get(target: object, prop: string | symbol) {
    if (prop === symbols.original) return target
    if (isSpecialProperty(prop)) return Reflect.get(target, prop)
    return Reflect.get(this.ctx, this.prefix + prop)
  }

  set(target: object, prop: string | symbol, value: any) {
    if (isSpecialProperty(prop)) return false
    return Reflect.set(this.ctx, this.prefix + prop, value)
  }

  has(target: object, prop: string | symbol) {
    if (isSpecialProperty(prop)) return Reflect.has(target, prop)
    return Reflect.has(this.ctx, this.prefix + prop)
  }
}

/**
 * Context property descriptor registered on `ServiceRegistry`.
 * @experimental
 */
export type Property = Property.Service | Property.Accessor

/** @experimental */
export namespace Property {
  export interface Service {
    type: 'service'
  }

  export interface Accessor {
    type: 'accessor'
    /**
     * Compute the property value. Throwing the provided stack-less `error`
     * placeholder raises a native `Error` carrying its message and caller stack.
     */
    get: (this: Context, receiver: any, error: Error) => any
    /**
     * Assign the property value; return `false` to reject the write.
     * Throwing `error` raises a native `Error` carrying its message and caller stack.
     */
    set?: (this: Context, value: any, receiver: any, error: Error) => boolean
  }
}

/**
 * Service slot owned by a fiber across executions.
 * @experimental
 */
export interface Impl {
  name: string
  ctx: Context
  // Fibers whose current execution holds this implementation.
  dependents: Set<Fiber>
  value?: any
  check?: () => boolean
  // Actual isolation symbol; may differ from the provider context after a blocked transfer.
  isolate: symbol
}

/**
 * Resolve an access to service `name` from the def site `ctx` by walking up its fibers.
 * `fiber` is the fiber that declares the service, and `impl` is the impl the access reaches.
 * A fiber with an execution declares the names in its committed view; otherwise, the names in its `inject`.
 *
 * - `{ impl }`: a fiber provides the impl itself in the same isolation realm.
 * - `{ fiber, impl }`: the impl comes from the committed view of `fiber`.
 * - `{ fiber }`: `fiber` declares the service but has no execution.
 * - `undefined`: no fiber declares the service, or the walk reaches a context that isolates `name` again.
 * @internal
 */
export function locate(ctx: Context, name: string): { fiber?: Fiber; impl?: Impl } | undefined {
  const key = ctx[symbols.isolate][name]
  let table = ctx[symbols.isolate]
  let fiber = ctx.fiber
  while (true) {
    const impl = fiber['_provisions']?.[name]
    if (impl && impl.ctx[symbols.isolate][name] === key) return { impl }
    while (table !== fiber.ctx[symbols.isolate]) {
      if (!table || Object.hasOwn(table, name)) return
      table = Object.getPrototypeOf(table)
    }
    // the committed view holds exactly the names granted to the execution,
    // which may differ from the current `inject`
    const committed = fiber['_committed']
    if (name in (committed ?? fiber.inject)) return { fiber, impl: committed?.[name] }
    if (!fiber.runtime) return
    fiber = fiber.parent.fiber
  }
}

export namespace ServiceRegistry {
  export interface Events {
    /**
     * A service binding was refreshed in the matching isolation realm.
     * @experimental
     * @dispatch emit
     */
    service(this: Context, name: string, value: any): void
    /**
     * Intercept a service property read on a component context.
     * Throwing `error` produces an `Error` with the caller's stack trace.
     * @experimental
     * @dispatch cascade
     */
    get(ctx: Context, name: string, error: Error, next: () => any): any
    /**
     * Intercept a service property assignment on a context.
     * Throwing `error` produces an `Error` with the caller's stack trace.
     * @experimental
     * @dispatch cascade
     */
    set(ctx: Context, name: string, value: any, error: Error, next: () => boolean): boolean
  }
}

class ServiceIndex {
  private _fibers: Dict<Set<Fiber>> = Object.create(null)

  track(fiber: Fiber, name: string) {
    (this._fibers[name] ??= new Set()).add(fiber)
  }

  untrack(fiber: Fiber, name: string) {
    const fibers = this._fibers[name]
    if (fibers?.delete(fiber) && !fibers.size) delete this._fibers[name]
  }

  // Snapshot all candidates before a notification can change the index.
  collect(names: readonly string[]) {
    const fibers = new Set<Fiber>()
    for (const name of names) {
      for (const fiber of this._fibers[name] ?? []) fibers.add(fiber)
    }
    return fibers
  }
}

export interface ServiceRegistry extends Pick<EventEmitter<ServiceRegistry.Events>, 'on'> {}

function resolveService(ctx: Context, defSite: Context, prop: string, error: Error) {
  const result = locate(defSite, prop)
  if (!result) throw error
  if (result.impl) return getTraceable(ctx, result.impl.value)
  error.message = `cannot get required service "${prop}" in inactive context`
  throw error
}

/**
 * Service registry installed as `ctx[Context.services]`, managing service registration, resolution and notifications.
 * @instance services
 */
export class ServiceRegistry {
  /**
   * Proxy traps implementing property resolution on `Context`.
   * @internal
   */
  static _handler: ProxyHandler<Context> = {
    get: (target, prop, ctx: Context) => {
      if (INTERNAL_SERVICES.includes(prop)) {
        return getTraceable(ctx, Reflect.get(target, prop, ctx))
      }
      if (isSpecialProperty(prop)) {
        return Reflect.get(target, prop, ctx)
      }
      if (Reflect.has(target, prop)) {
        return getTraceable(ctx, Reflect.get(target, prop, ctx))
      }

      const error = createAccessError(`cannot get property "${prop}" without inject`)

      try {
        const def = target[symbols.services].props[prop]
        if (def?.type === 'accessor') {
          return def.get.call(ctx, ctx[symbols.receiver], error)
        }

        // a fiber-less def site cannot declare `inject` at all, so it keeps the unchecked root access.
        const defSite = (ctx[symbols.shadow] as Context | undefined) ?? ctx
        if (!defSite.fiber.runtime) return getTraceable(ctx, ctx[symbols.services]._getImpl(prop, false)?.value)
        const events = target[symbols.services]['_events']
        if (!events['_hooks']['get']?.length) return resolveService(ctx, defSite, prop, error)
        return events.cascade('get', ctx, prop, error, () => resolveService(ctx, defSite, prop, error))
      } catch (e: any) {
        throw e === error ? enhanceAccessError(e) : e
      }
    },

    set: (target, prop, value, ctx: Context) => {
      if (isSpecialProperty(prop)) {
        return Reflect.set(target, prop, value, ctx)
      }

      const error = createAccessError(`cannot set property "${prop}" without provide`)
      const def = target[symbols.services].props[prop]
      if (!def) {
        if (!ctx.fiber.runtime) return Reflect.set(target, prop, value, ctx)
        throw enhanceAccessError(error)
      }

      try {
        if (def.type === 'accessor') {
          if (!def.set) return false
          return def.set.call(ctx, value, ctx[symbols.receiver], error)
        }

        return target[symbols.services]['_events'].cascade('set', ctx, prop, value, error, () => {
          return ctx[symbols.services].set(prop, value)
        })
      } catch (e: any) {
        throw e === error ? enhanceAccessError(e) : e
      }
    },

    has: (target, prop) => {
      if (isSpecialProperty(prop)) {
        return Reflect.has(target, prop)
      }
      if (Reflect.has(target, prop)) return true
      return !!target[symbols.services].props[prop]
    },
  }

  /**
   * Map from isolation realm symbols to owned service slots, including those not yet ready.
   * @experimental
   * @hidden
   */
  store: Dict<Impl, symbol> = Object.create(null)
  private props: Dict<Property> = Object.create(null)
  /** @internal */
  readonly _injectors = new ServiceIndex()
  /** @internal */
  readonly _providers = new ServiceIndex()
  private _events: EventEmitter<ServiceRegistry.Events>

  static {
    EventEmitter.mixin(this.prototype, '_events', ['on'])
  }

  /** @internal */
  constructor(private ctx: Context) {
    defineProperty(this, symbols.tracker, {
      property: 'ctx',
      noShadow: true,
    })

    this._events = new EventEmitter(ctx, { label: 'ctx[Context.services]' })

    this.mixin(symbols.services, ['get', 'set'])
    this.mixin('fiber', ['runtime', 'effect'])
    this.mixin(symbols.components, ['inject', 'provide', 'use', 'plugin'])
    this.mixin(symbols.events, ['on', 'once', 'emit', 'parallel', 'bail', 'serial', 'waterfall'])
  }

  /**
   * Get a service value without requiring `inject`.
   * - If no fiber provides the service in the current isolation realm, returns `undefined`.
   * - If the providing fiber is {@link Fiber.isReady | ready}, returns the service.
   * - If the calling fiber or one of its ancestors provides the service, or the calling code has the service injected,
   *   returns the service.
   * - Otherwise, returns `undefined`.
   */
  get<K extends string & keyof Services>(name: K): undefined | Services[K]
  /** @hidden */
  get(name: string): any
  get(name: string) {
    const impl = this._getImpl(name, false)
    if (!impl) return
    const defSite: Context = this[symbols.caller] ?? this.ctx
    if (!impl.ctx.fiber.isReady) {
      if (locate(defSite, name)?.impl !== impl) return
    }
    // trace the value with the same def site as a property read, which a service method reaches through a shadow
    const ctx = defSite === this.ctx ? this.ctx : this.ctx.extend({ [symbols.shadow]: defSite })
    return getTraceable(ctx, impl.value)
  }

  /** Look up the `Impl` record for `name` in the current isolation realm. */
  private _getImpl(name: string, strict = true) {
    const key = this.ctx[symbols.isolate][name]
    const impl = key && this.store[key]
    if (!impl) return
    if (strict && !impl.ctx.fiber.isReady) return
    return impl
  }

  /**
   * Replace the value of a service provided by the current fiber.
   * Throws if `name` is not provided in the current realm or is provided by another fiber.
   * @experimental
   */
  set<K extends string & keyof Services>(name: K, value: undefined | Services[K]): boolean
  /** @hidden */
  set(name: string, value: any): boolean
  set(name: string, value: any) {
    const key = this.ctx[symbols.isolate][name]
    const impl = this.store[key]
    if (!impl) {
      throw new Error(`cannot set property "${name}" without provide`)
    }
    if (impl.ctx.fiber !== this.ctx.fiber) {
      throw new Error(`cannot set property "${name}" in multiple fibers`)
    }
    impl.value = value
    return true
  }

  /** @internal */
  _set(name: string, value: any, check?: () => boolean) {
    this.set(name, value)
    this.store[this.ctx[symbols.isolate][name]].check = check
  }

  /**
   * Re-evaluate injections and emit `service` for each name. By default, `filter`
   * selects contexts in the caller's realm for that service.
   * @experimental
   */
  notifyInjectors(names: readonly string[], filter = (ctx: Context, name: string) => ctx[symbols.isolate][name] === this.ctx[symbols.isolate][name]) {
    for (const fiber of this._injectors.collect(names)) fiber._notifyInject(names, filter)
    for (const name of names) {
      const self: Context = Object.create(this.ctx)
      self[symbols.filter] = (target: Context) => filter(target, name)
      try {
        this._events.emit(self, 'service', name, this._getImpl(name)?.value)
      } catch (error) {
        this.ctx[symbols.components]._reportError(this.ctx.fiber, error)
      }
    }
  }

  /**
   * Re-evaluate pending provision requests. By default, `filter` selects
   * contexts in the caller's realm for each service.
   * @experimental
   */
  notifyProviders(names: readonly string[], filter = (ctx: Context, name: string) => ctx[symbols.isolate][name] === this.ctx[symbols.isolate][name]) {
    for (const fiber of this._providers.collect(names)) fiber._notifyProvide(names, filter)
  }

  /** @internal */
  _acquire(names: readonly string[], existing?: Dict<Impl>): Dict<Impl> | undefined {
    const ctx = this.ctx
    const { props, store } = this
    // Check every name before installing any slot, even if one is already occupied.
    let occupied = false
    for (const name of names) {
      if (props[name]?.type === 'accessor') throw new Error(`property "${name}" is already declared as accessor`)
      ctx[symbols.root][symbols.isolate][name] ??= Symbol(name)
      const impl = store[ctx[symbols.isolate][name]]
      if (impl && impl !== existing?.[name]) occupied = true
    }
    if (occupied) return
    const next: Dict<Impl> = Object.create(null)
    for (const name of names) {
      props[name] ??= { type: 'service' }
      const isolate = ctx[symbols.isolate][name]
      next[name] = store[isolate] ??= { name, ctx, isolate, dependents: new Set<Fiber>() }
    }
    return next
  }

  /** @internal */
  _release(impl: Impl) {
    const { store } = this
    if (store[impl.isolate] !== impl) return false
    delete store[impl.isolate]
    return true
  }

  /**
   * Define a computed context property backed by `get` and optional `set` hooks.
   * Throws if `name` is already declared.
   * @experimental
   * @hidden
   */
  accessor(name: string, options: Omit<Property.Accessor, 'type'>) {
    return this.ctx.fiber.effect(() => {
      if (name in this.props) {
        throw new Error(`property "${name}" is already declared as ${this.props[name].type}`)
      }
      this.props[name] = { type: 'accessor', ...options }
      return () => delete this.props[name]
    }, `ctx.accessor(${JSON.stringify(name)})`)
  }

  /**
   * Expose `name:key` as `ctx[name][key]` in the accessing context.
   * @experimental
   * @hidden
   */
  namespace(name: string) {
    const target = Object.freeze(Object.create(null))
    const prefix = name + ':'
    return this.accessor(name, {
      get() { return new Proxy(target, new NamespaceHandler(this, prefix)) },
    })
  }

  /**
   * Forward selected members of service `name` onto `ctx` as accessors.
   * @param mixins - property names to forward as-is, or a map from source keys to context keys.
   * @experimental
   * @hidden
   */
  mixin<K extends keyof (Context & Services)>(name: K, mixins: readonly (string & keyof Context & keyof (Context & Services)[K])[] | Dict<string>): Disposable<Promise<void>>
  /** @hidden */
  mixin<T extends {}>(source: T, mixins: readonly (string & keyof Context & keyof T)[] | Dict<string>): Disposable<Promise<void>>
  /** @hidden */
  mixin(source: any, mixins: readonly string[] | Dict<string>): Disposable<Promise<void>>
  mixin(source: any, mixins: readonly string[] | Dict<string>) {
    const self = this
    return this.ctx.fiber.effect(function* () {
      const entries = Array.isArray(mixins) ? mixins.map(key => [key, key]) : Object.entries(mixins)
      const getTarget = (ctx: Context, error: Error) => {
        // TODO enhance error message
        return ctx[source]
      }
      for (const [key, value] of entries) {
        yield self.accessor(value, {
          get(receiver, error) {
            const service = getTarget(this, error)
            if (isNullable(service)) return service
            const mixin = receiver ? withProps(receiver, service) : service
            const value = Reflect.get(service, key, mixin)
            if (typeof value !== 'function') return value
            return value.bind(mixin ?? service)
          },
          set(value, receiver, error) {
            const service = getTarget(this, error)
            const mixin = receiver ? withProps(receiver, service) : service
            return Reflect.set(service, key, value, mixin)
          },
        })
      }
    }, `ctx.mixin(${typeof source === 'symbol' ? source.toString() : JSON.stringify(source)})`)
  }

  private trace<T>(value: T) {
    return getTraceable(this.ctx, value)
  }

  /** @internal */
  _bind<T extends Function>(callback: T) {
    return new Proxy(callback, {
      apply: (target, thisArg, args) => {
        return Reflect.apply(target, this.trace(thisArg), args.map(arg => this.trace(arg)))
      },
      construct: (target, args, newTarget) => {
        return Reflect.construct(target, args.map(arg => this.trace(arg)), newTarget)
      },
    })
  }
}
