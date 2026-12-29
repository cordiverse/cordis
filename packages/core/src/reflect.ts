import { defineProperty, Dict } from 'cosmokit'
import { Context } from './context.ts'
import { EventEmitter } from './events.ts'
import { getTraceable, isSpecialProperty, symbols } from './utils.ts'
import type { Fiber } from './fiber.ts'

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

// symbol-keyed properties whose values are traced like string-keyed ones
const INTERNAL_SERVICES: (string | symbol)[] = [symbols.events, symbols.services, symbols.components]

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
      if (typeof prop === 'symbol' || isSpecialProperty(prop)) {
        return Reflect.get(target, prop, ctx)
      }
      if (Reflect.has(target, prop)) {
        return getTraceable(ctx, Reflect.get(target, prop, ctx))
      }

      const error = createAccessError(`cannot get property "${prop}" without inject`)

      try {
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
      if (typeof prop === 'symbol' || isSpecialProperty(prop) || Reflect.has(target, prop)) {
        return Reflect.set(target, prop, value, ctx)
      }

      const error = createAccessError(`cannot set property "${prop}" without provide`)
      if (!(prop in target[symbols.isolate])) {
        if (!ctx.fiber.runtime) return Reflect.set(target, prop, value, ctx)
        throw enhanceAccessError(error)
      }

      try {
        return target[symbols.services]['_events'].cascade('set', ctx, prop, value, error, () => {
          return ctx.set(prop, value)
        })
      } catch (e: any) {
        throw e === error ? enhanceAccessError(e) : e
      }
    },

    has: (target, prop) => {
      if (typeof prop === 'symbol' || isSpecialProperty(prop)) {
        return Reflect.has(target, prop)
      }
      if (Reflect.has(target, prop)) return true
      return prop in target[symbols.isolate]
    },
  }

  /**
   * Map from isolation realm symbols to owned service slots, including those not yet ready.
   * @experimental
   * @hidden
   */
  store: Dict<Impl, symbol> = Object.create(null)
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
  }

  /** @internal */
  _getImpl(name: string, strict = true) {
    const key = this.ctx[symbols.isolate][name]
    const impl = key && this.store[key]
    if (!impl || (strict && !impl.ctx.fiber.isReady)) return
    return impl
  }

  /** @internal */
  _set(name: string, value: any, check?: () => boolean) {
    this.ctx.set(name, value)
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
    const { store } = this
    // Check every name before installing any slot, even if one is already occupied.
    let occupied = false
    for (const name of names) {
      if (name === 'std') throw new Error('property "std" is reserved')
      ctx[symbols.root][symbols.isolate][name] ??= Symbol(name)
      const impl = store[ctx[symbols.isolate][name]]
      if (impl && impl !== existing?.[name]) occupied = true
    }
    if (occupied) return
    const next: Dict<Impl> = Object.create(null)
    for (const name of names) {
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
