import { Awaitable, defineProperty, isNullable, Promisify } from 'cosmokit'
import { Context } from './context.ts'
import { type Disposable, Fiber, FiberState } from './fiber.ts'
import { DisposableList, isObject, resolveConfig, symbols } from './utils.ts'

function aggregate(name: string | symbol, errors: any[]) {
  if (!errors.length) return
  const label = typeof name === 'symbol' ? String(name) : `"${name}"`
  throw new AggregateError(errors, `one or more listeners of event ${label} failed`)
}

export type Parameters<F> = F extends (...args: infer P) => any ? P : never
export type ReturnType<F> = F extends (...args: any) => infer R ? R : never
export type ThisType<F> = F extends (this: infer T, ...args: any) => any ? T : never

export type DispatchMode = 'emit' | 'parallel' | 'serial' | 'bail' | 'waterfall'

declare module './context.ts' {
  export interface Context {
    /**
     * Dispatch an event asynchronously to all matching listeners concurrently.
     *
     * - Every matching listener still registered when reached runs even if an earlier listener fails.
     * - Failures are collected and rejected together as an `AggregateError` after all listeners settle.
     */
    parallel<K extends keyof Events>(name: K, ...args: Parameters<Events[K]>): Promise<void>
    /**
     * Dispatch an event asynchronously to all matching listeners concurrently
     * with an explicit `this` receiver (also consulted for `[Context.filter]`).
     *
     * - Every matching listener still registered when reached runs even if an earlier listener fails.
     * - Failures are collected and rejected together as an `AggregateError` after all listeners settle.
     */
    parallel<K extends keyof Events>(thisArg: NoInfer<ThisType<Events[K]>>, name: K, ...args: Parameters<Events[K]>): Promise<void>
    /**
     * Dispatch an event synchronously to all matching listeners.
     *
     * - Every matching listener still registered when reached runs even if an earlier listener throws.
     * - Thrown errors are collected and rethrown together as an `AggregateError`.
     */
    emit<K extends keyof Events>(name: K, ...args: Parameters<Events[K]>): void
    /**
     * Dispatch an event synchronously to all matching listeners with an
     * explicit `this` receiver (also consulted for `[Context.filter]`).
     *
     * - Every matching listener still registered when reached runs even if an earlier listener throws.
     * - Thrown errors are collected and rethrown together as an `AggregateError`.
     */
    emit<K extends keyof Events>(thisArg: NoInfer<ThisType<Events[K]>>, name: K, ...args: Parameters<Events[K]>): void
    /**
     * Dispatch an event asynchronously in order, awaiting each matching
     * listener until one returns a non-nullish value.
     * @returns the first non-nullish return value, or `undefined` if none bails.
     */
    serial<K extends keyof Events>(name: K, ...args: Parameters<Events[K]>): Promisify<ReturnType<Events[K]>>
    /**
     * Dispatch an event asynchronously in order with an explicit `this`
     * receiver (also consulted for `[Context.filter]`), awaiting each matching
     * listener until one returns a non-nullish value.
     * @returns the first non-nullish return value, or `undefined` if none bails.
     */
    serial<K extends keyof Events>(thisArg: NoInfer<ThisType<Events[K]>>, name: K, ...args: Parameters<Events[K]>): Promisify<ReturnType<Events[K]>>
    /**
     * Dispatch an event synchronously in order until a matching listener
     * returns a non-nullish value.
     * @returns the first non-nullish return value, or `undefined` if none bails.
     */
    bail<K extends keyof Events>(name: K, ...args: Parameters<Events[K]>): ReturnType<Events[K]>
    /**
     * Dispatch an event synchronously in order with an explicit `this` receiver
     * (also consulted for `[Context.filter]`) until a matching listener returns
     * a non-nullish value.
     * @returns the first non-nullish return value, or `undefined` if none bails.
     */
    bail<K extends keyof Events>(thisArg: NoInfer<ThisType<Events[K]>>, name: K, ...args: Parameters<Events[K]>): ReturnType<Events[K]>
    /**
     * Dispatch an event whose final argument is a `next` continuation.
     *
     * - Listeners wrap the remaining chain outermost-first; calling `next()` invokes the next listener and finally the supplied callback.
     * - Omitting `next()` short-circuits the remainder of the chain.
     */
    waterfall<K extends keyof Events>(name: K, ...args: Parameters<Events[K]>): ReturnType<Events[K]>
    /**
     * Dispatch an event with an explicit `this` receiver (also consulted for
     * `[Context.filter]`) whose final argument is a `next` continuation.
     *
     * - Listeners wrap the remaining chain outermost-first; calling `next()` invokes the next listener and finally the supplied callback.
     * - Omitting `next()` short-circuits the remainder of the chain.
     */
    waterfall<K extends keyof Events>(thisArg: NoInfer<ThisType<Events[K]>>, name: K, ...args: Parameters<Events[K]>): ReturnType<Events[K]>
    /**
     * Register an event listener that is removed on unload.
     * @param options - listener options; a boolean is shorthand for `{ prepend }`.
     * @returns a disposer that unregisters the listener.
     */
    on<K extends keyof Events>(name: K, listener: Events[K], options?: boolean | EventOptions): Disposable<void>
    /**
     * Register an event listener that unregisters itself upon its first invocation.
     * @param options - listener options; a boolean is shorthand for `{ prepend }`.
     * @returns a disposer that unregisters the listener before it fires.
     */
    once<K extends keyof Events>(name: K, listener: Events[K], options?: boolean | EventOptions): Disposable<void>
  }
}

export interface EventOptions {
  /** Insert the listener before existing listeners for the same event. */
  prepend?: boolean
  /**
   * Receive dispatches regardless of the receiver's `[Context.filter]`.
   * @experimental
   */
  global?: boolean
}

export interface Hook extends EventOptions {
  ctx: Context
  callback: (...args: any[]) => any
  removed?: boolean
}

/**
 * Event bus installed as `ctx.events`, whose dispatch and subscription methods are mixed onto `Context`.
 * @instance events
 */
export class EventsService {
  private _hooks: Record<keyof any, Hook[]> = Object.create(null)

  constructor(private ctx: Context) {
    defineProperty(this, symbols.tracker, {
      property: 'ctx',
      noShadow: true,
    })

    this.on('internal/listener', function (this: Context, name, listener, options: EventOptions) {
      if (name === 'internal/update' && !options.global) {
        const hooks = this.fiber['_hooks']['internal/update'] ??= new DisposableList()
        const method = options.prepend ? 'unshift' : 'push'
        return this.fiber.effect(() => {
          let removed = false
          const dispose = hooks[method](function (this: Fiber, config: any, next: () => any) {
            return removed ? next() : listener.call(this, config, next)
          })
          return () => {
            removed = true
            return dispose()
          }
        }, 'ctx.on("internal/update")')
      }
    })

    this.on('internal/update', function (this: Fiber, config, next) {
      const cbs = [...this['_hooks']['internal/update'] || []]
      const _next = () => {
        const cb = cbs.shift() ?? next
        return cb.call(this, config, _next)
      }
      return _next()
    }, { global: true, prepend: true })

    this.on('internal/config', (fiber, next) => {
      return resolveConfig(fiber.runtime!, next())
    })
  }

  private _resolve(type: string, args: any[]) {
    const thisArg = typeof args[0] === 'object' || typeof args[0] === 'function' ? args.shift() : null
    const name: string | symbol = args.shift()
    if ((typeof name !== 'string' || !name.startsWith('internal/')) && this._hooks['internal/dispatch']?.length) {
      this.emit('internal/dispatch', type, name, args, thisArg)
    }
    const filter = thisArg?.[Context.filter]
    const hooks = (this._hooks[name] || [])
      .filter(hook => hook.global || !filter || filter.call(thisArg, hook.ctx))
    return [thisArg, hooks, name] as const
  }

  /**
   * Resolve bound listener callbacks for an event dispatch.
   * @deprecated
   * @hidden
   */
  dispatch(type: string, args: any[]) {
    const [thisArg, hooks] = this._resolve(type, args)
    return hooks.map(hook => (...args: any[]) => {
      if (hook.removed) {
        if (type === 'waterfall') return args.at(-1)()
        return
      }
      return Reflect.apply(hook.callback, thisArg, args)
    })
  }

  /** @see Context.parallel */
  async parallel(...args: any[]) {
    const [thisArg, hooks, name] = this._resolve('parallel', args)
    const results = await Promise.allSettled(hooks.map(async (hook) => {
      if (!hook.removed) return Reflect.apply(hook.callback, thisArg, args)
    }))
    const errors = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    aggregate(name, errors.map(error => error.reason))
  }

  /** @see Context.emit */
  emit(...args: any[]) {
    const [thisArg, hooks, name] = this._resolve('emit', args)
    const errors: any[] = []
    for (const hook of hooks) {
      if (hook.removed) continue
      try {
        const result = Reflect.apply(hook.callback, thisArg, args)
        if (isObject(result)) {
          Promise.resolve(result).catch((error) => hook.ctx.logger.error(error))
        }
      } catch (error) {
        errors.push(error)
      }
    }
    aggregate(name, errors)
  }

  /** @see Context.serial */
  async serial(...args: any[]) {
    const [thisArg, hooks] = this._resolve('serial', args)
    for (const hook of hooks) {
      if (hook.removed) continue
      const result = await Reflect.apply(hook.callback, thisArg, args)
      if (!isNullable(result)) return result
    }
  }

  /** @see Context.bail */
  bail(...args: any[]) {
    const [thisArg, hooks] = this._resolve('bail', args)
    for (const hook of hooks) {
      if (hook.removed) continue
      const result = Reflect.apply(hook.callback, thisArg, args)
      if (!isNullable(result)) return result
    }
  }

  /** @see Context.waterfall */
  waterfall(...args: any[]) {
    const [thisArg, hooks] = this._resolve('waterfall', args)
    const inner = args.pop()
    let index = 0
    const dispatch = () => {
      while (hooks[index]?.removed) index++
      const hook = hooks[index++]
      if (!hook) return inner()
      let called = false
      const next = () => {
        if (called) throw new Error('next() called multiple times')
        called = true
        return dispatch()
      }
      return Reflect.apply(hook.callback, thisArg, [...args, next])
    }
    return dispatch()
  }

  private register(label: string, name: string | symbol, callback: any, options: EventOptions): Disposable<void> {
    const method = options.prepend ? 'unshift' : 'push'
    return this.ctx.fiber.effect(() => {
      const hooks = this._hooks[name] ??= []
      const hook = { ctx: this.ctx, callback, ...options }
      hooks[method](hook)
      return () => this.unregister(name, hook)
    }, label)
  }

  private unregister(name: string | symbol, hook: Hook) {
    hook.removed = true
    const hooks = this._hooks[name]
    if (!hooks) return
    const index = hooks.indexOf(hook)
    if (index >= 0) {
      hooks.splice(index, 1)
      if (!hooks.length) delete this._hooks[name]
      return true
    }
  }

  /** @see Context.on */
  on(name: string | symbol, listener: (...args: any) => any, options?: boolean | EventOptions) {
    if (typeof options !== 'object') {
      options = { prepend: options }
    }

    // handle special events
    this.ctx.fiber.assertRunning()
    listener = this.ctx.reflect['bind'](listener)
    const result = this.bail(this.ctx, 'internal/listener', name, listener, options)
    if (result) return result

    const label = `ctx.on(${typeof name === 'string' ? JSON.stringify(name) : name.toString()})`
    return this.register(label, name, listener, options)
  }

  /** @see Context.once */
  once(name: string | symbol, listener: (...args: any) => any, options?: boolean | EventOptions) {
    const dispose = this.on(name, function (this: any, ...args: any[]) {
      dispose()
      return listener.apply(this, args)
    }, options)
    return dispose
  }
}

export interface Events {
  [key: symbol]: (...args: any[]) => any
  /**
   * A component fiber was registered in the registry, or removed with its `uid` cleared to `null` on disposal.
   * Listeners must not change the fiber's state.
   * @experimental
   * @mode emit
   */
  'internal/fiber'(fiber: Fiber): void
  /**
   * A fiber was reassigned to a replacement component by `registry.replace()`,
   * after its dependencies are re-checked and before the fiber restarts.
   * Listeners must not change the fiber's state.
   * @experimental
   * @mode emit
   */
  'internal/replace'(fiber: Fiber): void
  /**
   * A fiber transitioned to a new `FiberState`.
   * Listeners must not change the fiber's state.
   * @experimental
   * @mode emit
   */
  'internal/status'(fiber: Fiber, oldValue: FiberState): void
  /**
   * A service binding was refreshed in the matching isolation realm.
   * @experimental
   * @mode emit
   */
  'internal/service'(this: Context, name: string, value: any): void
  /**
   * Apply a resolved configuration update to an active fiber.
   *
   * - Calling `next()` marks the execution for restart; omitting `next()` applies the update in place.
   * - Non-global listeners registered via `ctx.on()` are scoped to that context's fiber.
   * @experimental
   * @mode waterfall
   */
  'internal/update'(this: Fiber, resolvedConfig: any, next: () => Awaitable<void>): Awaitable<void>
  /**
   * Resolve a fiber's raw configuration before activation or update.
   * The built-in listener validates the result of `next()` against `fiber.runtime.Config`.
   * Listeners must not change the fiber's state.
   * @experimental
   * @mode waterfall
   */
  'internal/config'(fiber: Fiber, next: () => any): any
  /**
   * Intercept a non-accessor service property read on a component context proxy.
   * Throwing `error` produces an `Error` with the caller's stack trace.
   * @experimental
   * @mode waterfall
   */
  'internal/get'(ctx: Context, name: string, error: Error, next: () => any): any
  /**
   * Intercept a non-accessor service property assignment on a context proxy.
   * Throwing `error` produces an `Error` with the caller's stack trace.
   * @experimental
   * @mode waterfall
   */
  'internal/set'(ctx: Context, name: string, value: any, error: Error, next: () => boolean): boolean
  /**
   * Intercept listener registration in `ctx.on()`.
   * Returning a non-nullish disposer replaces default registration.
   * @experimental
   * @mode bail
   */
  'internal/listener'(this: Context, name: string, listener: any, options: EventOptions): void | Disposable<void>
  /**
   * An event whose name does not start with `'internal/'` is about to be dispatched.
   * @experimental
   * @mode emit
   */
  'internal/dispatch'(mode: DispatchMode, name: string | symbol, args: readonly any[], thisArg: any): void
}
