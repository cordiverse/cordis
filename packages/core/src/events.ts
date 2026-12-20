import { Awaitable, defineProperty, isNullable, Promisify } from 'cosmokit'
import type { Context } from './context.ts'
import type { Disposable, Fiber, FiberState } from './fiber.ts'
import { getUseSite, isObject, symbols } from './utils.ts'

function aggregate(name: string | symbol, errors: any[]) {
  if (!errors.length) return
  const label = typeof name === 'symbol' ? String(name) : `"${name}"`
  throw new AggregateError(errors, `one or more listeners of event ${label} failed`)
}

export type Parameters<F> = F extends (...args: infer P) => any ? P : never
export type ReturnType<F> = F extends (...args: any) => infer R ? R : never
export type ThisType<F> = F extends (this: infer T, ...args: any) => any ? T : never

declare module './context.ts' {
  export interface Context {
    /**
     * Register a listener of a global event, forwarding to `ctx[Context.events].on()`.
     * @deprecated Define events on a specific class with `EventEmitter` and `EventEmitter.mixin()`.
     */
    on<K extends keyof Events>(name: K, listener: Events[K], options?: EventOptions): Disposable<void>
    /**
     * Register a listener of a global event that unregisters itself upon its first invocation, forwarding to `ctx[Context.events].once()`.
     * @deprecated Define events on a specific class with `EventEmitter` and `EventEmitter.mixin()`.
     */
    once<K extends keyof Events>(name: K, listener: Events[K], options?: EventOptions): Disposable<void>
    /**
     * Dispatch a global event synchronously, forwarding to `ctx[Context.events].emit()`.
     * @deprecated Define events on a specific class with `EventEmitter` and `EventEmitter.mixin()`.
     */
    emit<K extends keyof Events>(name: K, ...args: Parameters<Events[K]>): void
    /**
     * @deprecated Define events on a specific class with `EventEmitter` and `EventEmitter.mixin()`.
     * @hidden
     */
    emit<K extends keyof Events>(thisArg: NoInfer<ThisType<Events[K]>>, name: K, ...args: Parameters<Events[K]>): void
    /**
     * Dispatch a global event asynchronously to all listeners concurrently, forwarding to `ctx[Context.events].emitAsync()`.
     * @deprecated Define events on a specific class with `EventEmitter` and `EventEmitter.mixin()`, and dispatch them with `emitAsync()`.
     */
    parallel<K extends keyof Events>(name: K, ...args: Parameters<Events[K]>): Promise<void>
    /**
     * @deprecated Define events on a specific class with `EventEmitter` and `EventEmitter.mixin()`, and dispatch them with `emitAsync()`.
     * @hidden
     */
    parallel<K extends keyof Events>(thisArg: NoInfer<ThisType<Events[K]>>, name: K, ...args: Parameters<Events[K]>): Promise<void>
    /**
     * Dispatch a global event synchronously until a listener returns a non-nullish value, forwarding to `ctx[Context.events].bail()`.
     * @deprecated Define events on a specific class with `EventEmitter` and `EventEmitter.mixin()`.
     */
    bail<K extends keyof Events>(name: K, ...args: Parameters<Events[K]>): ReturnType<Events[K]>
    /**
     * @deprecated Define events on a specific class with `EventEmitter` and `EventEmitter.mixin()`.
     * @hidden
     */
    bail<K extends keyof Events>(thisArg: NoInfer<ThisType<Events[K]>>, name: K, ...args: Parameters<Events[K]>): ReturnType<Events[K]>
    /**
     * Dispatch a global event asynchronously in order until a listener returns a non-nullish value, forwarding to `ctx[Context.events].bailAsync()`.
     * @deprecated Define events on a specific class with `EventEmitter` and `EventEmitter.mixin()`, and dispatch them with `bailAsync()`.
     */
    serial<K extends keyof Events>(name: K, ...args: Parameters<Events[K]>): Promisify<ReturnType<Events[K]>>
    /**
     * @deprecated Define events on a specific class with `EventEmitter` and `EventEmitter.mixin()`, and dispatch them with `bailAsync()`.
     * @hidden
     */
    serial<K extends keyof Events>(thisArg: NoInfer<ThisType<Events[K]>>, name: K, ...args: Parameters<Events[K]>): Promisify<ReturnType<Events[K]>>
    /**
     * Dispatch a global event whose final argument is a `next` continuation, forwarding to `ctx[Context.events].cascade()`.
     * @deprecated Define events on a specific class with `EventEmitter` and `EventEmitter.mixin()`, and dispatch them with `cascade()`.
     */
    waterfall<K extends keyof Events>(name: K, ...args: Parameters<Events[K]>): ReturnType<Events[K]>
    /**
     * @deprecated Define events on a specific class with `EventEmitter` and `EventEmitter.mixin()`, and dispatch them with `cascade()`.
     * @hidden
     */
    waterfall<K extends keyof Events>(thisArg: NoInfer<ThisType<Events[K]>>, name: K, ...args: Parameters<Events[K]>): ReturnType<Events[K]>
  }
}

/**
 * Options of an event listener, accepted by `on()` and `once()`.
 * @instance options
 */
export interface EventOptions {
  /** Insert the listener before existing listeners for the same event. */
  prepend?: boolean
  /**
   * Receive dispatches regardless of the receiver's `[Context.filter]`.
   * @experimental
   * @hidden
   */
  global?: boolean
}

export interface Hook extends EventOptions {
  ctx: Context
  callback: (...args: any[]) => any
  removed?: boolean
}

export namespace EventEmitter {
  export type Method = 'on' | 'once' | 'emit' | 'emitAsync' | 'bail' | 'bailAsync' | 'cascade'

  export interface Options {
    /**
     * Prefix of the effect labels of registered listeners, defaulting to `'ctx'`.
     * @experimental
     */
    label?: string
    /**
     * Intercept listener registration, called with the owner context as `this`.
     *
     * - `next()` performs the default registration and returns its disposer.
     * - Returning without calling `next()` replaces the default registration.
     * @experimental
     */
    register?: (
      this: Context,
      name: keyof any,
      listener: (...args: any[]) => any,
      options: EventOptions,
      next: (listener?: (...args: any[]) => any, options?: EventOptions) => Disposable<void>,
    ) => Disposable<void>
  }
}

/**
 * Typed event subscription and dispatch with automatic listener cleanup when a component unloads.
 *
 * - Each listener is removed automatically when the fiber of its owner context unloads.
 * - When reached through a traced object (such as a service), the owner context is the use-site context; otherwise it is `ctx`.
 * @instance events
 */
export class EventEmitter<E = Events> {
  private _hooks: Record<keyof any, Hook[]> = Object.create(null)

  /**
   * Create an `EventEmitter` scoped to `ctx`.
   * @expandType EventEmitter.Options section
   */
  constructor(
    private ctx: Context,
    private options: EventEmitter.Options = {},
  ) {
    defineProperty(this, symbols.tracker, {
      property: 'ctx',
      noShadow: true,
    })

    // a service method passes a shadow, whose prototype is the use site
    this.ctx = getUseSite(ctx)
  }

  /**
   * Define `methods` on `proto`, each forwarding to the emitter held in `property` of the receiver.
   * Throws if `proto` already defines one of `methods`.
   * @experimental
   * @expandType EventEmitter.Method
   */
  static mixin(proto: {}, property: string, methods: readonly EventEmitter.Method[]) {
    for (const key of methods) {
      if (key in proto) throw new Error(`property "${key}" is already defined on the prototype`)
      // reading the emitter through a traced receiver traces it with the use site
      defineProperty(proto, key, function (this: any, ...args: any[]) {
        return this[property][key](...args)
      })
    }
  }

  private _resolve(args: any[]) {
    const thisArg = typeof args[0] === 'object' || typeof args[0] === 'function' ? args.shift() : null
    const name: string | symbol = args.shift()
    const filter = thisArg?.[symbols.filter]
    const hooks = (this._hooks[name] || [])
      .filter(hook => hook.global || !filter || filter.call(thisArg, hook.ctx))
    return [thisArg, hooks, name] as const
  }

  /**
   * Dispatch an event synchronously to all matching listeners.
   *
   * - Every matching listener still registered when reached runs even if an earlier listener throws.
   * - Thrown errors are collected and rethrown together as an `AggregateError`.
   */
  emit<K extends keyof E>(name: K, ...args: Parameters<E[K]>): void
  /** @hidden */
  emit<K extends keyof E>(thisArg: NoInfer<ThisType<E[K]>>, name: K, ...args: Parameters<E[K]>): void
  emit(...args: any[]) {
    const [thisArg, hooks, name] = this._resolve(args)
    const errors: any[] = []
    for (const hook of hooks) {
      if (hook.removed) continue
      try {
        const result = Reflect.apply(hook.callback, thisArg, args)
        if (isObject(result)) {
          Promise.resolve(result).catch((error) => hook.ctx[symbols.components]._reportError(hook.ctx.fiber, error))
        }
      } catch (error) {
        errors.push(error)
      }
    }
    aggregate(name, errors)
  }

  /**
   * Dispatch an event asynchronously to all matching listeners concurrently.
   *
   * - Every matching listener still registered when reached runs even if an earlier listener fails.
   * - Failures are collected and rejected together as an `AggregateError` after all listeners settle.
   */
  emitAsync<K extends keyof E>(name: K, ...args: Parameters<E[K]>): Promise<void>
  /** @hidden */
  emitAsync<K extends keyof E>(thisArg: NoInfer<ThisType<E[K]>>, name: K, ...args: Parameters<E[K]>): Promise<void>
  async emitAsync(...args: any[]) {
    const [thisArg, hooks, name] = this._resolve(args)
    const results = await Promise.allSettled(hooks.map(async (hook) => {
      if (!hook.removed) return Reflect.apply(hook.callback, thisArg, args)
    }))
    const errors = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    aggregate(name, errors.map(error => error.reason))
  }

  /**
   * Dispatch an event synchronously in order until a matching listener
   * returns a non-nullish value.
   * @returns the first non-nullish return value, or `undefined` if none bails.
   */
  bail<K extends keyof E>(name: K, ...args: Parameters<E[K]>): ReturnType<E[K]>
  /** @hidden */
  bail<K extends keyof E>(thisArg: NoInfer<ThisType<E[K]>>, name: K, ...args: Parameters<E[K]>): ReturnType<E[K]>
  bail(...args: any[]) {
    const [thisArg, hooks] = this._resolve(args)
    for (const hook of hooks) {
      if (hook.removed) continue
      const result = Reflect.apply(hook.callback, thisArg, args)
      if (!isNullable(result)) return result
    }
  }

  /**
   * Dispatch an event asynchronously in order, awaiting each matching
   * listener until one returns a non-nullish value.
   * @returns the first non-nullish return value, or `undefined` if none bails.
   */
  bailAsync<K extends keyof E>(name: K, ...args: Parameters<E[K]>): Promisify<ReturnType<E[K]>>
  /** @hidden */
  bailAsync<K extends keyof E>(thisArg: NoInfer<ThisType<E[K]>>, name: K, ...args: Parameters<E[K]>): Promisify<ReturnType<E[K]>>
  async bailAsync(...args: any[]) {
    const [thisArg, hooks] = this._resolve(args)
    for (const hook of hooks) {
      if (hook.removed) continue
      const result = await Reflect.apply(hook.callback, thisArg, args)
      if (!isNullable(result)) return result
    }
  }

  /**
   * Dispatch an event whose final argument is a `next` continuation.
   *
   * - Listeners wrap the remaining chain outermost-first; calling `next()` invokes the next listener and finally the supplied callback.
   * - Omitting `next()` short-circuits the remainder of the chain.
   */
  cascade<K extends keyof E>(name: K, ...args: Parameters<E[K]>): ReturnType<E[K]>
  /** @hidden */
  cascade<K extends keyof E>(thisArg: NoInfer<ThisType<E[K]>>, name: K, ...args: Parameters<E[K]>): ReturnType<E[K]>
  cascade(...args: any[]) {
    const [thisArg, hooks] = this._resolve(args)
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

  /**
   * @deprecated Use `emitAsync()` instead.
   * @hidden
   */
  parallel<K extends keyof E>(name: K, ...args: Parameters<E[K]>): Promise<void>
  /**
   * @deprecated Use `emitAsync()` instead.
   * @hidden
   */
  parallel<K extends keyof E>(thisArg: NoInfer<ThisType<E[K]>>, name: K, ...args: Parameters<E[K]>): Promise<void>
  parallel(...args: any[]) {
    return Reflect.apply(this.emitAsync, this, args)
  }

  /**
   * @deprecated Use `bailAsync()` instead.
   * @hidden
   */
  serial<K extends keyof E>(name: K, ...args: Parameters<E[K]>): Promisify<ReturnType<E[K]>>
  /**
   * @deprecated Use `bailAsync()` instead.
   * @hidden
   */
  serial<K extends keyof E>(thisArg: NoInfer<ThisType<E[K]>>, name: K, ...args: Parameters<E[K]>): Promisify<ReturnType<E[K]>>
  serial(...args: any[]) {
    return Reflect.apply(this.bailAsync, this, args)
  }

  /**
   * @deprecated Use `cascade()` instead.
   * @hidden
   */
  waterfall<K extends keyof E>(name: K, ...args: Parameters<E[K]>): ReturnType<E[K]>
  /**
   * @deprecated Use `cascade()` instead.
   * @hidden
   */
  waterfall<K extends keyof E>(thisArg: NoInfer<ThisType<E[K]>>, name: K, ...args: Parameters<E[K]>): ReturnType<E[K]>
  waterfall(...args: any[]) {
    return Reflect.apply(this.cascade, this, args)
  }

  private _register(label: string, name: keyof any, callback: any, options: EventOptions): Disposable<void> {
    const method = options.prepend ? 'unshift' : 'push'
    return this.ctx.fiber.effect(() => {
      const hooks = this._hooks[name] ??= []
      const hook = { ctx: this.ctx, callback, ...options }
      hooks[method](hook)
      return () => this._unregister(name, hook)
    }, label)
  }

  private _unregister(name: keyof any, hook: Hook) {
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

  /**
   * Register an event listener that is removed when the fiber of its owner context unloads.
   * @returns a disposer that unregisters the listener.
   */
  on<K extends keyof E>(name: K, listener: E[K], options?: EventOptions): Disposable<void>
  on(name: keyof any, listener: any, options: EventOptions = {}) {
    this.ctx.fiber.assertRunning()
    listener = this.ctx[symbols.services]._bind(listener)
    const label = `${this.options.label ?? 'ctx'}.on(${typeof name === 'symbol' ? name.toString() : JSON.stringify(name)})`
    const next = (callback = listener, _options = options) => this._register(label, name, callback, _options)
    if (!this.options.register) return next()
    return this.options.register.call(this.ctx, name, listener, options, next)
  }

  /**
   * Register an event listener that unregisters itself upon its first invocation.
   * @returns a disposer that unregisters the listener before it fires.
   */
  once<K extends keyof E>(name: K, listener: E[K], options?: EventOptions): Disposable<void>
  once(name: keyof any, listener: any, options?: EventOptions) {
    let called = false
    let registering = true
    const dispose = this.on(name as any, function (this: any, ...args: any[]) {
      if (called) return
      called = true
      if (!registering) dispose()
      return listener.apply(this, args)
    } as any, options)
    registering = false
    // the listener was called during registration, e.g. by a replay in `register`
    if (called) dispose()
    return dispose
  }
}

const forwarded: Record<string, [host: 'fiber' | typeof symbols.components | typeof symbols.services, name: string]> = {
  'internal/update': ['fiber', 'update'],
  'internal/fiber': [symbols.components, 'fiber'],
  'internal/replace': [symbols.components, 'replace'],
  'internal/status': [symbols.components, 'status'],
  'internal/get': [symbols.services, 'get'],
  'internal/set': [symbols.services, 'set'],
  'internal/service': [symbols.services, 'service'],
}

/**
 * Forward a listener of a deprecated `internal/*` event to the host that dispatches the event.
 * @internal
 */
export function forwardInternal(this: Context, name: keyof any, listener: any, options: EventOptions, next: () => Disposable<void>) {
  if (typeof name !== 'string' || !Object.hasOwn(forwarded, name)) return next()
  const [host, event] = forwarded[name]
  return (this[host] as any).on(event, listener, options)
}

export interface Events {
  /**
   * @experimental
   * @deprecated Use `ctx[Context.components].on('fiber')` instead.
   * @dispatch emit
   * @hidden
   */
  'internal/fiber'(fiber: Fiber): void
  /**
   * @experimental
   * @deprecated Use `ctx[Context.components].on('replace')` instead.
   * @dispatch emit
   * @hidden
   */
  'internal/replace'(fiber: Fiber): void
  /**
   * @experimental
   * @deprecated Use `ctx[Context.components].on('status')` instead.
   * @dispatch emit
   * @hidden
   */
  'internal/status'(fiber: Fiber, oldValue: FiberState): void
  /**
   * @experimental
   * @deprecated Use `ctx[Context.services].on('service')` instead.
   * @dispatch emit
   * @hidden
   */
  'internal/service'(this: Context, name: string, value: any): void
  /**
   * @experimental
   * @deprecated Use `ctx.fiber.on('update')` instead.
   * @dispatch cascade
   * @hidden
   */
  'internal/update'(this: Fiber, config: any, next: () => Awaitable<void>): Awaitable<void>
  /**
   * @experimental
   * @deprecated Use `ctx[Context.services].on('get')` instead.
   * @dispatch cascade
   * @hidden
   */
  'internal/get'(ctx: Context, name: string, error: Error, next: () => any): any
  /**
   * @experimental
   * @deprecated Use `ctx[Context.services].on('set')` instead.
   * @dispatch cascade
   * @hidden
   */
  'internal/set'(ctx: Context, name: string, value: any, error: Error, next: () => boolean): boolean
}
