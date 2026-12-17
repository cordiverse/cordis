import { defineProperty, Dict, isNullable } from 'cosmokit'
import { Context } from './context.ts'
import { EventEmitter } from './events.ts'
import { getTraceable, symbols, withProps } from './utils.ts'
import { type Disposable, type Fiber, FiberState } from './fiber.ts'

declare module './context.ts' {
  interface Context extends Pick<ServiceRegistry, 'get' | 'set' | 'provide'> {}
}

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
 * Active service implementation record stored in `ServiceRegistry.store`.
 * @experimental
 */
export interface Impl {
  uid: number
  name: string
  ctx: Context
  // Fibers whose current execution holds this implementation.
  dependents: Set<Fiber>
  /**
   * Fibers whose own `provide` of the same key failed because this binding was
   * present. They are restarted when the binding is withdrawn, so the outcome
   * no longer depends on load order once the key becomes free.
   */
  contenders?: Set<Fiber>
  release?: () => void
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
    let impl: Impl | undefined
    for (const provision of fiber['_provisions']) {
      if (provision.name === name && provision.ctx[symbols.isolate][name] === key) impl = provision
    }
    if (impl) return { impl }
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

export interface ServiceRegistry extends Pick<EventEmitter<ServiceRegistry.Events>, 'on'> {}

/**
 * Service registry installed as `ctx[Context.services]`, managing service registration, resolution and notifications.
 * @instance services
 */
export class ServiceRegistry {
  /** Proxy traps implementing property resolution on `Context`. */
  private static handler: ProxyHandler<Context> = {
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
        return target[symbols.services]['_events'].cascade('get', ctx, prop, error, () => {
          const result = locate(defSite, prop)
          if (!result) throw error
          if (result.impl) return getTraceable(ctx, result.impl.value)
          error.message = `cannot get required service "${prop}" in inactive context`
          throw error
        })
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
   * Map from isolation realm symbols to active service implementation records.
   * @experimental
   * @hidden
   */
  store: Dict<Impl, symbol> = Object.create(null)
  private props: Dict<Property> = Object.create(null)
  private _implCounter = 0
  /** Registered fibers indexed by their declared service names. */
  private _dependents: Dict<Set<Fiber>> = Object.create(null)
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

    this.mixin(symbols.services, ['get', 'set', 'provide'])
    this.mixin('fiber', ['runtime', 'effect'])
    this.mixin(symbols.components, ['inject', 'use', 'plugin'])
    this.mixin(symbols.events, ['on', 'once', 'emit', 'emitAsync', 'bail', 'bailAsync', 'cascade', 'parallel', 'serial', 'waterfall'])
  }

  /**
   * Get a service value without requiring `inject`.
   * - If no fiber provides the service in the current isolation realm, returns `undefined`.
   * - If the providing fiber is {@link Fiber.isReady | ready}, returns the service.
   * - If the calling fiber or one of its ancestors provides the service, or the calling code has the service injected,
   *   returns the service.
   * - Otherwise, returns `undefined`.
   */
  get<K extends string & keyof Context>(name: K): undefined | Context[K]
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
  set<K extends string & keyof Context>(name: K, value: undefined | Context[K]): boolean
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

  /**
   * Register a service implementation that is removed on unload.
   *
   * - Throws if `name` is already declared on `Context` or already provided in the same isolation realm.
   * - Disposal notifies dependents and waits for all dependent fibers to finish unloading before withdrawing the provision.
   * @param check - optional availability predicate evaluated in a dependent's context.
   * @returns a disposer that unregisters the service.
   * @experimental
   */
  provide<K extends string & keyof Context>(name: K, value?: Context[K], check?: () => boolean): Disposable<Promise<void>>
  /** @hidden */
  provide(name: string, value?: any, check?: () => boolean): Disposable<Promise<void>>
  provide(name: string, value?: any, check?: () => boolean) {
    return this.ctx.fiber.effect(() => {
      if (!this.props[name]) {
        this.props[name] ??= { type: 'service' }
      } else if (this.props[name].type !== 'service') {
        throw new Error(`property "${name}" is already declared as ${this.props[name].type}`)
      }
      this.props[name] = { type: 'service' }

      this.ctx[symbols.root][symbols.isolate][name] ??= Symbol(name)
      const key = this.ctx[symbols.isolate][name]
      const impl: Impl = { uid: ++this._implCounter, name, value, ctx: this.ctx, check, isolate: key, dependents: new Set() }
      const existing = this.store[key]
      if (existing) {
        // Remember the loser so that releasing the key can retry it. In the
        // calculus a second declaration of a provided key is never admitted and
        // may be inserted once the key is free; here the fiber fails instead, so
        // give it the same second chance when the holder withdraws.
        if (existing.ctx.fiber !== this.ctx.fiber) {
          (existing.contenders ??= new Set()).add(this.ctx.fiber)
        }
        throw new Error(`service "${name}" has been registered at <${existing.ctx.fiber.name}>`)
      }
      this.store[key] = impl
      this.ctx.fiber['_provisions'].add(impl)
      if (this.ctx.fiber.isReady) {
        this.notify([name])
      }
      return async () => {
        if (this.store[impl.isolate] === impl) delete this.store[impl.isolate]
        this.ctx.isolate(name, impl.isolate)[symbols.services].notify([name])
        // The key is free again: retry every live contender that is still
        // failed. `restart()` clears the failure and schedules a reload.
        const contenders = impl.contenders
        impl.contenders = undefined
        for (const fiber of contenders ?? []) {
          if (fiber.uid !== null && fiber.state === FiberState.FAILED) fiber.restart()
        }
        // Retired bindings cannot gain new dependents. Wait only for their
        // cleanup, even if a fiber has left the registry or starts a new load.
        await new Promise<void>((resolve) => {
          impl.release = resolve
          if (!impl.dependents.size) resolve()
        })
        impl.release = undefined
        // ensure self access before dependencies cleanup
        this.ctx.fiber['_provisions'].delete(impl)
      }
    }, `ctx.provide(${JSON.stringify(name)})`)
  }

  /**
   * Re-evaluate fibers depending on `names` within isolation realms matching `filter`.
   * @experimental
   */
  notify(names: readonly string[], filter = (ctx: Context, name: string) => ctx[symbols.isolate][name] === this.ctx[symbols.isolate][name]) {
    // collected before any refresh, so that changes of `_dependents` during the loop do not affect it
    const fibers = new Set<Fiber>()
    for (const name of names) {
      for (const fiber of this._dependents[name] ?? []) fibers.add(fiber)
    }
    for (const fiber of fibers) {
      fiber['_notify'](names, filter)
    }
    for (const name of names) {
      const self: Context = Object.create(this.ctx)
      self[symbols.filter] = (target: Context) => filter(target, name)
      try {
        this._events.emit(self, 'service', name, this._getImpl(name, false)?.value)
      } catch (error) {
        this.ctx[symbols.components]['_reportError'](this.ctx.fiber, error)
      }
    }
  }

  private _track(fiber: Fiber, name: string) {
    (this._dependents[name] ??= new Set()).add(fiber)
  }

  private _untrack(fiber: Fiber, name: string) {
    const fibers = this._dependents[name]
    if (fibers?.delete(fiber) && !fibers.size) {
      delete this._dependents[name]
    }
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
  mixin<K extends keyof Context>(name: K, mixins: readonly (string & keyof Context & keyof Context[K])[] | Dict<string>): Disposable<Promise<void>>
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

  private bind<T extends Function>(callback: T) {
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
