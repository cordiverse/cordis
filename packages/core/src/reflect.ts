import { Dict } from 'cosmokit'
import { Context } from './context.ts'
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

/**
 * A fiber's ownership of a service name in a realm, retained across executions.
 * @experimental
 */
export interface Provision {
  readonly name: string
  readonly ctx: Context
  // Actual isolation symbol; may differ from the provider context after a blocked transfer.
  isolate: symbol
  /**
   * The dependency provided by the current execution, retained through teardown.
   * @internal
   */
  _dependency?: Dependency
}

/**
 * A service dependency owned by one execution of a fiber. Created by {@link Fiber.dependency}.
 * @experimental
 */
export interface Dependency {
  /** Fiber whose execution owns the dependency. */
  readonly fiber: Fiber
  /** @internal */
  readonly _provision: Provision
  /** @internal */
  readonly _dependents: Set<Fiber>
  /** @internal */
  _value?: any
}

/**
 * Resolve an access to service `name` from the def site `ctx` by walking up its fibers.
 * `injector` is the fiber that declares the injection, and `dependency` holds the service value.
 * A fiber with an execution declares the names in its committed view; otherwise, the names in its `inject`.
 *
 * - `{ dependency }`: a fiber provides the service in the same realm, possibly without an execution.
 * - `{ injector, dependency }`: the dependency comes from the committed view of `injector`.
 * - `{ injector }`: `injector` declares the service but has no execution.
 * - `undefined`: no fiber declares the service, or the walk reaches a context that isolates `name` again.
 * @internal
 */
export function locate(ctx: Context, name: string): { injector?: Fiber; dependency?: Dependency } | undefined {
  const key = ctx[symbols.isolate][name]
  let table = ctx[symbols.isolate]
  let fiber = ctx.fiber
  while (true) {
    const provision = fiber['_provisions']?.[name]
    if (provision && provision.ctx[symbols.isolate][name] === key) return { dependency: provision._dependency }
    while (table !== fiber.ctx[symbols.isolate]) {
      if (!table || Object.hasOwn(table, name)) return
      table = Object.getPrototypeOf(table)
    }
    // the committed view holds exactly the names granted to the execution,
    // which may differ from the current `inject`
    const committed = fiber['_committed']
    if (name in (committed ?? fiber.inject)) return { injector: fiber, dependency: committed?.[name][0] }
    if (fiber.id === 0) return
    fiber = fiber.parent.fiber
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

  forEach(names: readonly string[], callback: (fiber: Fiber, name: string) => void) {
    for (const name of names) {
      for (const fiber of this._fibers[name] ?? []) callback(fiber, name)
    }
  }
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
      if (prop === symbols.events && ctx !== target[symbols.root]) {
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
        if (defSite.fiber.id === 0) return getTraceable(ctx, target[symbols.services]._lookup(ctx, prop)?._dependency?._value)
        return target[symbols.events].cascade('internal/get', ctx, prop, error, () => {
          const result = locate(defSite, prop)
          if (!result) throw error
          if (result.dependency || !result.injector) return getTraceable(ctx, result.dependency?._value)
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
        if (ctx.fiber.id === 0) return Reflect.set(target, prop, value, ctx)
        throw enhanceAccessError(error)
      }

      try {
        return target[symbols.events].cascade('internal/set', ctx, prop, value, error, () => {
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
   * Map from realm symbols to service provisions, including those not yet ready.
   * @experimental
   * @hidden
   */
  provisions: Dict<Provision, symbol> = Object.create(null)
  /** @internal */
  readonly _injectors = new ServiceIndex()
  /** @internal */
  readonly _providers = new ServiceIndex()
  private _queue?: Set<Fiber>

  /** @internal */
  _lookup(ctx: Context, name: string): Provision | undefined {
    const key = ctx[symbols.isolate][name]
    return key && this.provisions[key]
  }

  /** @internal */
  _acquire(ctx: Context, names: readonly string[], existing?: Dict<Provision>): Dict<Provision> | undefined {
    // Declare all names even when the fiber must wait for a slot.
    let occupied = false
    for (const name of names) {
      ctx[symbols.root][symbols.isolate][name] ??= Symbol(name)
      const provision = this._lookup(ctx, name)
      if (provision && provision !== existing?.[name]) occupied = true
    }
    if (occupied) return
    const next: Dict<Provision> = Object.create(null)
    for (const name of names) {
      const isolate = ctx[symbols.isolate][name]
      next[name] = this.provisions[isolate] ??= { name, ctx, isolate }
    }
    return next
  }

  /** @internal */
  _release(provision: Provision) {
    if (this.provisions[provision.isolate] !== provision) return false
    delete this.provisions[provision.isolate]
    return true
  }

  /**
   * Re-evaluate service declarations selected by `provide` and `inject` after a
   * change to the registry or isolation realms.
   *
   * - All selected declarations are checked before any affected fiber advances;
   *   pass both `provide` and `inject` in one call when they depend on the same change.
   * - Predicates must not throw, change the registry or fiber states, or call `notify()`.
   * - Affected fibers advance synchronously; service publication is queued and
   *   flushed by the outermost batch in FIFO order.
   * @experimental
   */
  notify(names: readonly string[], { provide, inject }: {
    provide?: (ctx: Context, name: string) => boolean
    inject?: (ctx: Context, name: string) => boolean
  }) {
    const affected = new Set<Fiber>()
    if (provide) {
      this._providers.forEach(names, (fiber, name) => {
        if (provide(fiber.ctx, name) && fiber._stageProvide(name)) affected.add(fiber)
      })
    }
    if (inject) {
      this._injectors.forEach(names, (fiber, name) => {
        if (inject(fiber.ctx, name) && fiber._stageInject(name)) affected.add(fiber)
      })
    }
    if (!affected.size) return
    this._batch(() => {
      for (const fiber of affected) fiber._reconcile()
    })
  }

  /** @internal */
  _enqueue(fiber: Fiber) {
    this._batch(queue => queue.add(fiber))
  }

  private _batch(callback: (queue: Set<Fiber>) => void) {
    if (this._queue) return callback(this._queue)
    const queue = this._queue = new Set<Fiber>()
    try {
      callback(queue)
      // Set iteration visits additions. Remove each fiber before publishing
      // so a change during notification can enqueue it again.
      for (const fiber of queue) {
        queue.delete(fiber)
        fiber._publish()
      }
    } finally {
      this._queue = undefined
    }
  }
}
