import { Awaitable, Dict, isNullable } from 'cosmokit'
import { Context } from './context.ts'
import { EventEmitter } from './events.ts'
import { assertDisjoint, Component, Inject, Provide } from './component.ts'
import { boundary, buildStack, enhanceStack, getTraceable, isObject, isThenable, mixin, SuppressedError, symbols, tryAwaitable, ValidationError } from './utils.ts'
import { locate, type Dependency, type Provision } from './reflect.ts'

const ROOT: Component = Object.freeze({ name: 'root', setup() {} })

// The first dependency supplies the value. The rest are the distinct dependencies selected by the resolver.
type Injection = readonly [primary: Dependency, ...dependencies: Dependency[]]

function isDependencyReady(dependency: Dependency) {
  // A restarted owner may be ready again, but its old dependencies cannot be reused.
  return dependency.fiber.isReady && dependency.fiber['_dependencies']?.has(dependency) === true
}

// A staged injection may outlive its dependencies until the queued withdrawal is published.
function isInjectionReady(injection: Injection | undefined) {
  return !!injection && injection.every(isDependencyReady)
}

function sameInjection(a: Injection | undefined, b: Injection | undefined) {
  if (a === b) return true
  if (!a || !b || a[0] !== b[0] || a.length !== b.length) return false
  if (a.length === 1) return true
  const dependencies = new Set(a)
  return b.every(dependency => dependencies.has(dependency))
}

export interface AsyncDisposable<T extends Awaitable<void> = Awaitable<void>> extends PromiseLike<() => T> {
  (): T
}

export type Disposable<T = any> = () => T

export type Effect<T = any> =
  | SyncEffect<T>
  | AsyncEffect<T>

export type SyncEffect<T = any> =
  | Disposable<T>
  | Iterable<Disposable<T>, void, void>

export type AsyncEffect<T = any> =
  | Promise<Disposable<T>>
  | AsyncIterable<Disposable<T>, void, void>

/** @experimental */
export interface EffectMetadata {
  /** Human-readable label identifying the effect (such as `ctx.on("event")`). */
  label?: string
  /** Metadata of nested effects collected while this effect executed. */
  children: EffectMetadata[]
}

interface EffectNode {
  label?: string
  dispose: Disposable
  children: Disposable[]
}

interface EffectRunner<T> {
  epoch: T
  execute: (config?: any) => any
}

/** Lifecycle state of a {@link Fiber}. */
export const enum FiberState {
  /** Waiting for required services to become available or for other providers to release slots. */
  PENDING = 'PENDING',
  /** Waiting for asynchronous configuration validation before loading. */
  VALIDATING = 'VALIDATING',
  /** Executing the component and its initialization effect. */
  LOADING = 'LOADING',
  /** Loaded and providing its services. */
  ACTIVE = 'ACTIVE',
  /** Validating or applying a configuration update while continuing to provide its services. */
  UPDATING = 'UPDATING',
  /** Waiting for dependent fibers and active tasks, and then reverting registered effects. */
  UNLOADING = 'UNLOADING',
  /** Failed during configuration validation, loading or updating. */
  FAILED = 'FAILED',
  /** Permanently disposed. */
  DISPOSED = 'DISPOSED',
}

type ValidationResult = { raw: any } & PromiseSettledResult<any>
type Validation = { raw: any; status: 'pending' } | ValidationResult

interface Update extends PromiseWithResolvers<void> {
  validation: Exclude<Validation, PromiseRejectedResult>
  getStack: () => string[]
}

function createUpdate(raw: any, getStack: () => string[]): Update {
  const update: Update = {
    ...Promise.withResolvers<void>(),
    validation: { status: 'pending', raw },
    getStack,
  }
  // a caller that drops the result cannot turn it into an unhandled rejection,
  // while `await update()` still observes it
  update.promise.catch(() => {})
  return update
}

function defineError<T extends Error>(prototype: T, name: string) {
  const key = Symbol.for(name)
  Object.defineProperties(prototype, {
    name: { value: name, writable: true, configurable: true },
    [key]: { value: true },
  })
  return (error: unknown): error is T => !!error?.[key]
}

/**
 * An operation cannot complete in the fiber's current lifecycle state.
 * @instance error
 * @experimental
 */
export class FiberError extends Error {
  /** Test whether `error` is a `FiberError`, including across separate copies of Cordis. */
  static readonly is = defineError(this.prototype, 'FiberError')

  /** @hidden */
  constructor(
    /** Lifecycle condition that prevented the operation. */
    public code: FiberError.Code,
    message = FiberError.messages[code],
    /** Missing injections when the fiber settled in {@link FiberState.PENDING}. */
    readonly inject?: readonly string[],
    /** Conflicting provisions when the fiber settled in {@link FiberState.PENDING}. */
    readonly provide?: readonly string[],
  ) {
    const details: string[] = []
    if (inject?.length) details.push(`missing ${inject.join(', ')}`)
    if (provide?.length) details.push(`conflicting ${provide.join(', ')}`)
    super(details.length ? `${message}: ${details.join('; ')}` : message)
  }
}

/** @experimental */
export namespace FiberError {
  export type Code = keyof typeof messages

  /**
   * Machine-readable error codes and their default messages.
   * @hidden
   */
  export const messages = {
    NOT_LIVE: 'fiber is not live',
    DISPOSED: 'fiber has been disposed',
    PENDING: 'fiber is pending',
  }
}

/**
 * A configuration update was superseded by a newer valid update before it was accepted.
 * @instance error
 * @experimental
 */
export class UpdateSupersededError extends Error {
  /** Test whether `error` is an `UpdateSupersededError`, including across separate copies of Cordis. */
  static readonly is = defineError(this.prototype, 'UpdateSupersededError')

  /** @hidden */
  constructor() {
    super('update superseded before it was accepted')
  }
}

export namespace Fiber {
  export interface Events {
    /**
     * Apply a validated configuration update to this active fiber.
     *
     * - Calling `next()` marks the execution for restart; omitting `next()` applies the update in place.
     * - Listeners are removed when the current execution of this fiber unloads.
     * @experimental
     * @dispatch cascade
     */
    update(this: Fiber, config: any, next: () => Awaitable<void>): Awaitable<void>
  }

  /** @experimental */
  export interface Options {
    /**
     * Return outer call-site stack frames spliced into errors from this fiber.
     * @hidden
     */
    getStack?: (this: void) => string[]
    /**
     * Callback invoked synchronously once after registration and before initial validation.
     * Must not change the fiber's state.
     * @hidden
     */
    create?: (this: Fiber) => void
    /**
     * Custom configuration validator wrapping the default validation step. Must not change the fiber's state.
     * @hidden
     */
    config?: (this: Fiber, config: any, validate: (config: any) => Awaitable<any>) => Awaitable<any>
    /**
     * Callback invoked synchronously when a validated update is accepted. Must not change the fiber's state.
     * @hidden
     */
    commit?: (this: Fiber, config: any) => void
    /**
     * Callback invoked synchronously during fiber disposal. Must not change the fiber's state.
     * @hidden
     */
    dispose?: (this: Fiber) => void
  }

  /** @experimental */
  export interface UpdateOptions {
    /** Supply outer frames for validation errors instead of the call site of `update()`. */
    getStack?: (this: void) => string[]
  }

  /**
   * Snapshot of a fiber in a settled state.
   * @experimental
   */
  export type Settled<T = unknown> =
    | { state: FiberState.PENDING; inject: string[]; provide: string[] }
    | { state: FiberState.ACTIVE; value: T }
    | { state: FiberState.FAILED; reason: unknown }
    | { state: FiberState.DISPOSED }

  /**
   * Snapshot of a fiber in an inertial state.
   * @experimental
   */
  export type Inertial<T = unknown> =
    | { state: FiberState.LOADING; inertia: Promise<void> }
    | { state: FiberState.UPDATING; value: T; inertia: Promise<void> }
    | { state: FiberState.UNLOADING; inertia: Promise<void> }
    | { state: FiberState.VALIDATING; inertia: Promise<void> }

  /**
   * Lifecycle state of a fiber together with the data associated with that state.
   * @experimental
   */
  export type Snapshot<T = unknown> = Settled<T> | Inertial<T>
}

function drain(disposables: Disposable[]): void | Promise<void> {
  if (!disposables.length) return
  let hasError = false
  let error: unknown
  const record = (reason: unknown) => {
    if (hasError) {
      error = new SuppressedError(reason, error, 'An error was suppressed during disposal')
    } else {
      hasError = true
      error = reason
    }
  }

  const drainAsync = async (first: PromiseLike<unknown>) => {
    try {
      await first
    } catch (reason) {
      record(reason)
    }
    while (disposables.length) {
      const dispose = disposables.pop()!
      try {
        await dispose()
      } catch (reason) {
        record(reason)
      }
    }
    if (hasError) throw error
  }

  while (disposables.length) {
    const dispose = disposables.pop()!
    try {
      const result = dispose()
      if (isObject(result) && 'then' in result) {
        return drainAsync(result as PromiseLike<unknown>)
      }
    } catch (reason) {
      record(reason)
    }
  }
  if (hasError) throw error
}

// eslint-disable-next-line no-unused-vars
export interface Fiber<T = unknown> extends Pick<EventEmitter<Fiber.Events>, 'on'> {}

/**
 * Represents an instantiation of a component, managing its lifecycle, effects,
 * configuration updates and active tasks.
 * @see https://cordis.dev/guide/cordis/advanced/fiber
 */
export class Fiber<T = unknown> implements PromiseLike<T> {
  static {
    mixin<EventEmitter>(this.prototype, '_events', ['on'])
    boundary(this.prototype._load)
    boundary(this.prototype._update)
    boundary(this.prototype._validate)
  }

  // Identity and registration
  /**
   * Unique identifier within the component registry, preserved across restarts and disposal.
   * @experimental
   */
  readonly id: number
  /** Context created for this fiber's component. */
  readonly ctx: Context
  /** Dispose this fiber (or restart the root fiber) and resolve once teardown completes. */
  readonly dispose: () => Promise<void>
  private readonly _events: EventEmitter<Fiber.Events>

  // Lifecycle
  private _disposed = false
  private _state = FiberState.PENDING
  private _inertia: PromiseWithResolvers<void> | undefined
  private _interruptible = false
  private _failure: { reason: unknown } | undefined
  private _runner: EffectRunner<number>
  private _component: Component
  private _instance: T | undefined

  // Configuration
  private _validation: Validation
  private _pendingUpdates: Update[] = []

  // Injected services
  private _inject: Dict<any> = Object.create(null)
  /** Resolved injections, shared with `_committed` until the first change. */
  private _staged: Readonly<Dict<Injection>> = Object.create(null)
  /** Injections held by this execution until its next commit or unload. */
  private _committed: Readonly<Dict<Injection>> | undefined

  // Provided services
  private _provide: readonly string[] = []
  /** Whether held slots must be reconciled with the current declaration and realms. */
  private _provideDirty = true
  /** Provisions retained across executions, or undefined until the complete set is acquired. */
  private _provisions: Dict<Provision> | undefined
  /** Primary and explicit dependencies owned by this execution. */
  private _dependencies?: Set<Dependency>
  private _resumeUnload?: () => void

  // Service publication
  /** Readiness at the last publication. */
  private _published = false
  /** Released slots keyed by realm symbol, retained until competing providers are notified. */
  private _released: Map<symbol, string> | undefined

  // Effects and tasks
  private readonly _disposables = new Set<Disposable>()
  private readonly _effects = new WeakMap<Disposable, EffectNode>()
  private _controller: AbortController | undefined
  private _tasks: Set<Promise<unknown>> | undefined

  /**
   * Raw configuration retained for the fiber. Assigning it does not validate or apply an update.
   * A component writing back a change must also update its validated configuration in place.
   * @experimental
   * @hidden
   */
  get config() {
    return this._validation.raw
  }

  set config(value: any) {
    this._validation.raw = value
  }

  /**
   * @experimental
   * @hidden
   */
  constructor(
    /**
     * Parent context on which the component was instantiated.
     * @experimental
     * @hidden
     */
    public parent: Context,
    config: any,
    inject: Dict<any>,
    provide: readonly string[],
    component: Component | null,
    /**
     * Lifecycle hooks and stack-capture options for the fiber.
     * @experimental
     * @hidden
     */
    readonly options: Fiber.Options = {},
  ) {
    this._component = component ?? ROOT
    this.ctx = component ? Context.extend(parent, { fiber: this }) : parent
    this._events = new EventEmitter(this.ctx, { label: 'ctx.fiber' })

    if (component) {
      this._validation = { status: 'pending', raw: config }
      this.id = parent[symbols.components]._allocateId()

      this._runner = {
        epoch: 0,
        execute: boundary(function (this: Fiber, config: any) {
          const callback = Component.callback(this._component)
          this._instance = undefined
          if (Object.getOwnPropertyDescriptor(callback, 'prototype')?.writable === false) {
            const instance = this._instance = Reflect.construct(callback, [this.ctx, config])
            for (const hook of instance?.[symbols.initHooks] ?? []) {
              hook()
            }
            return instance?.[Component.setup]?.()
          } else {
            return callback(this.ctx, config)
          }
        }),
      }

      this.dispose = parent.fiber.effect(() => {
        this._setProvide(provide)
        this._setInject(inject)
        parent[symbols.components]._add(component, this)
        return async () => {
          this._disposed = true
          // a later update is rejected by `update()`, so the stack stays empty
          for (const update of this._pendingUpdates.splice(0)) {
            update.reject(new FiberError('DISPOSED'))
          }
          const services = this.ctx[symbols.services]
          for (const name in this._inject) services._injectors.untrack(this, name)
          for (const name of this._provide) services._providers.untrack(this, name)
          this.ctx[symbols.components]._delete(this._component, this)
          this.ctx[symbols.root][symbols.events].emit('internal/fiber', this)
          this._bump()
          this._callback(this.options.dispose)
          while (this._inertia) {
            await this._inertia.promise
          }
          this._failure = undefined
        }
      }, 'ctx.use()')
      this._callback(this.options.create)
      this.ctx[symbols.root][symbols.events].emit('internal/fiber', this)
      this._validateConfig()
      this._advanceInactive()
    } else {
      this._validation = { status: 'fulfilled', raw: config, value: config }
      this.id = 0
      this._state = FiberState.ACTIVE
      this._published = true
      this._committed = this._staged
      this._provisions = Object.create(null)
      this._provideDirty = false
      this._runner = {
        epoch: 0,
        execute: () => {},
      }
      this.dispose = async () => {
        this.restart()
        await this
      }
    }
  }

  /** Current component definition. */
  get component() {
    return this._component
  }

  /**
   * Display name inherited from the nearest named ancestor fiber, or `'root'`.
   * @experimental
   * @hidden
   */
  get name() {
    let fiber: Fiber = this
    do {
      const name = fiber.component.name
      if (name && name !== 'apply' && name !== 'setup') return name
      fiber = fiber.parent.fiber
    } while (fiber !== fiber.parent.fiber)
    return 'root'
  }

  /**
   * Normalized dependency map from the names of required services to their interception metadata.
   * @experimental
   * @hidden
   */
  get inject(): Readonly<Dict<any>> {
    return this._inject
  }

  /**
   * Normalized list of service names provided by this fiber.
   * @experimental
   * @hidden
   */
  get provide(): readonly string[] {
    return this._provide
  }

  /**
   * Current lifecycle state of this fiber.
   * @see https://cordis.dev/guide/cordis/advanced/fiber#lifecycle
   */
  get state() {
    return this._state
  }

  /**
   * Snapshot of the current lifecycle state of this fiber and its associated data:
   * - {@link FiberState.PENDING}: `inject` lists unavailable dependencies and `provide` lists slots held by other fibers;
   * - {@link FiberState.VALIDATING}, {@link FiberState.LOADING} and {@link FiberState.UNLOADING}: `inertia` is the current {@link Fiber.inertia} promise;
   * - {@link FiberState.ACTIVE}: `value` is the instance of the current execution, if the component is a class;
   * - {@link FiberState.UPDATING}: both `value` and `inertia`, as defined above;
   * - {@link FiberState.FAILED}: `reason` is the failure;
   * - {@link FiberState.DISPOSED}: no further information.
   * @experimental
   * @expandType Snapshot
   * @expandType Settled
   * @expandType Inertial
   * @see https://cordis.dev/guide/cordis/advanced/fiber#settled-and-inertial-states
   */
  get snapshot(): Fiber.Snapshot<T> {
    const state = this._state
    switch (state) {
      case FiberState.PENDING: {
        const inject = Object.keys(this._inject).filter(name => !isInjectionReady(this._staged[name]))
        const services = this.ctx[symbols.services]
        const provide = this._provide.filter((name) => {
          const provision = services._lookup(this.ctx, name)
          return provision && provision.ctx.fiber !== this
        })
        return { state, inject, provide }
      }
      case FiberState.VALIDATING:
      case FiberState.LOADING: return { state, inertia: this._inertia!.promise }
      case FiberState.ACTIVE: return { state, value: this._instance as T }
      case FiberState.UPDATING: return { state, value: this._instance as T, inertia: this._inertia!.promise }
      case FiberState.FAILED: return { state, reason: this._getFailure()!.reason }
      case FiberState.UNLOADING: return { state, inertia: this._inertia!.promise }
      case FiberState.DISPOSED: return { state }
    }
  }

  /**
   * Promise that resolves when the fiber leaves the current inertial state, or `undefined` when settled.
   * In {@link FiberState.UPDATING}, it also resolves and is replaced between validation and each update dispatch.
   * @experimental
   * @see https://cordis.dev/guide/cordis/advanced/fiber#settled-and-inertial-states
   */
  get inertia() {
    return this._inertia?.promise
  }

  /**
   * Whether this fiber accepts new effects and tasks ({@link FiberState.LOADING},
   * {@link FiberState.ACTIVE} or {@link FiberState.UPDATING}).
   * @see https://cordis.dev/guide/cordis/advanced/fiber#liveness-and-readiness
   */
  get isLive() {
    return this._state === FiberState.LOADING || this._state === FiberState.ACTIVE || this._state === FiberState.UPDATING
  }

  /**
   * Whether this fiber's services are available to new consumers
   * ({@link FiberState.ACTIVE} or {@link FiberState.UPDATING}).
   * @see https://cordis.dev/guide/cordis/advanced/fiber#liveness-and-readiness
   */
  get isReady() {
    return this._state === FiberState.ACTIVE || this._state === FiberState.UPDATING
  }

  /**
   * Whether this fiber has been disposed. Set immediately when disposal starts,
   * before {@link Fiber.state} reaches {@link FiberState.DISPOSED}.
   */
  get isDisposed() {
    return this._disposed
  }

  /**
   * Throw a {@link FiberError} with code `NOT_LIVE` if this fiber is not live.
   * @experimental
   */
  assertLive() {
    if (this.isLive) return
    throw new FiberError('NOT_LIVE')
  }

  /**
   * Wait until the fiber settles and return its settled snapshot.
   * Does not wait for missing services or contested slots, even during configuration validation.
   * Unlike {@link Fiber.then}, resolves to the snapshot in every settled state.
   * @experimental
   * @see https://cordis.dev/guide/cordis/advanced/fiber#settled-and-inertial-states
   */
  async settle(): Promise<Fiber.Settled<T>> {
    while (this._inertia) {
      await this._inertia.promise
    }
    return this.snapshot as Fiber.Settled<T>
  }

  /**
   * Wait until the fiber settles, then call:
   * - `onFulfilled` with the class instance or `undefined` for a non-class component if {@link FiberState.ACTIVE};
   * - `onRejected` with the original reason if {@link FiberState.FAILED};
   * - `onRejected` with a {@link FiberError} with code `PENDING` if {@link FiberState.PENDING};
   * - `onRejected` with a {@link FiberError} with code `DISPOSED` if {@link FiberState.DISPOSED}.
   *
   * Unlike a `Promise`, `onFulfilled` receives a thenable instance as is without unwrapping it;
   * `await fiber` and {@link Fiber.then} without `onFulfilled` still unwrap it through `Promise` resolution.
   * @see https://cordis.dev/guide/cordis/advanced/fiber#settled-and-inertial-states
   */
  then<R1 = T, R2 = never>(
    onFulfilled?: ((value: T) => R1) | null,
    onRejected?: ((reason: unknown) => R2) | null,
  ): Promise<Awaited<R1 | R2>> {
    return this.settle().then((settled) => {
      if (settled.state === FiberState.ACTIVE) {
        return onFulfilled ? onFulfilled(settled.value) : settled.value
      }
      const reason = settled.state === FiberState.FAILED
        ? settled.reason
        : settled.state === FiberState.PENDING
          ? new FiberError('PENDING', undefined, settled.inject, settled.provide)
          : new FiberError('DISPOSED')
      if (!onRejected) throw reason
      return onRejected(reason)
    }) as Promise<Awaited<R1 | R2>>
  }

  /**
   * Schedule a reload of this fiber with its current configuration.
   * Throws a {@link FiberError} with code `DISPOSED` if disposed.
   * @experimental
   */
  restart() {
    const fiber = this.ctx.fiber
    if (fiber._disposed) {
      throw new FiberError('DISPOSED')
    }
    fiber._failure = undefined
    fiber._bump()
  }

  /**
   * Submit a configuration update for this fiber and return a promise that
   * settles when the update is accepted or rejected.
   *
   * - Requests are validated concurrently. The latest valid update supersedes earlier pending updates, which reject with an {@link UpdateSupersededError}.
   * - Rejects with a {@link FiberError} with code `DISPOSED` if the fiber is disposed before acceptance, or with any configuration validation error.
   * - Accepting an update dispatches the `update` event on an active fiber or reloads a failed fiber.
   * @experimental
   * @see https://cordis.dev/guide/cordis/advanced/fiber#triggering-an-update
   */
  update(config: any, options: Fiber.UpdateOptions = {}): Promise<void> {
    const fiber = this.ctx.fiber
    const update = createUpdate(config, options.getStack ?? buildStack(Fiber.prototype.update))
    if (fiber._disposed) {
      update.reject(new FiberError('DISPOSED'))
      return update.promise
    }
    fiber._pendingUpdates.push(update)
    fiber._validateUpdate(update)
    fiber._advance()
    return update.promise
  }

  /**
   * Replace the dependency declaration of this fiber.
   * - If every required service still resolves to the dependencies held by the current execution,
   *   the execution is kept and releases the removed services once its current load or update ends.
   * - Otherwise, the execution unloads, and the fiber loads again once all required services are available.
   *
   * A failed fiber remains failed. Throws a {@link FiberError} with code `DISPOSED` if disposed,
   * or a `TypeError` if the new declaration requires a service provided by this fiber.
   * @experimental
   * @hidden
   */
  setInject(inject: Inject<Dict>) {
    if (this._disposed) throw new FiberError('DISPOSED')
    const resolved = Inject.resolve(inject)
    assertDisjoint(resolved, this._provide)
    this._setInject(resolved)
    this._advance()
  }

  /** @internal */
  _replace(component: Component, inject: Dict<any>, provide: readonly string[]) {
    this._component = component
    this._setProvide(provide)
    this._setInject(inject)
    this.ctx[symbols.root][symbols.events].emit('internal/replace', this)
    this._validation = { status: 'pending', raw: this.config }
    this._validateConfig()
    // A synchronous rejection removes the update from the queue.
    for (const update of this._pendingUpdates.slice()) {
      update.validation = { status: 'pending', raw: update.validation.raw }
      this._validateUpdate(update)
    }
    this._failure = undefined
    this._bump()
  }

  /**
   * Advance after staging all service changes in a notification.
   * @internal
   */
  _reconcile() {
    if (this._disposed) return
    // A slot left behind by a realm change invalidates the whole execution.
    if (this._provideDirty && this.isLive) {
      this._bump()
    } else {
      this._advance()
    }
  }

  /** Invalidate the current execution and advance the lifecycle. */
  private _bump() {
    const oldEpoch = this._runner.epoch++
    this._advance(oldEpoch)
  }

  private _advance(epoch = this._runner.epoch) {
    // A wait for configuration validation or publication can be interrupted.
    if (this._inertia && !this._interruptible) {
      // A superseded load or update can stop cooperatively before unloading.
      if (this.isLive && this._runner.epoch !== epoch) this._getController().abort()
      return
    }
    if (this._committed) {
      this._advanceActive(epoch)
    } else {
      this._advanceInactive()
    }
  }

  /** Advance the lifecycle with an existing execution. */
  private _advanceActive(epoch: number) {
    if (this._runner.epoch !== epoch || this._failure || this._provideDirty || !this._committable()) {
      this._unload()
      if (this._published) {
        this.ctx[symbols.services]._enqueue(this)
      }
    } else {
      this._commit(this._staged)
      if (this._state === FiberState.LOADING) {
        // Keep the load's inertia until publication, but allow immediate invalidation.
        this._interruptible = true
        this.ctx[symbols.services]._enqueue(this)
        return
      }
      const validation = this._acceptUpdate()
      if (validation) {
        this._update(validation.value, epoch)
      } else if (this._pendingUpdates.length) {
        this._transition(FiberState.UPDATING, true)
      } else {
        this._transition()
      }
    }
  }

  /** Advance the lifecycle without an existing execution. */
  private _advanceInactive() {
    if (this._acceptUpdate()) {
      this._failure = undefined
    }

    if (this._disposed || this._provideDirty) this._syncProvide()
    const validation = this._validation
    if (this._disposed || !this._provisions || !this._committable()) {
      this._transition()
    } else if (this._pendingUpdates.length || validation.status === 'pending') {
      this._transition(FiberState.VALIDATING, true)
    } else if (this._failure || validation.status === 'rejected') {
      this._transition()
    } else {
      this._commit(this._staged)
      this._load(validation.value, this._runner.epoch)
    }
    if (this._released) this.ctx[symbols.services]._enqueue(this)
  }

  /** Enter the specified inertial state, or settle if no state is specified. */
  private _transition(state?: Fiber.Inertial['state'], interruptible = false) {
    // Rechecking the same validation wait preserves its promise.
    if (interruptible && this._interruptible && state === this._state) return
    const oldState = this._state
    const previous = this._inertia
    this._inertia = state === undefined ? undefined : Promise.withResolvers<void>()
    this._interruptible = interruptible
    this._state = state ?? this._getState()
    // Resolve the old inertia before the early return: validation and update dispatches share UPDATING.
    previous?.resolve()
    if (oldState === this._state) return
    if (this._state === FiberState.UNLOADING) this._controller?.abort()
    this.ctx[symbols.root][symbols.events].emit('internal/status', this, oldState)
  }

  private _getFailure(): { reason: unknown } | undefined {
    if (this._failure) return this._failure
    if (this._validation.status === 'rejected') return this._validation
  }

  private _getState() {
    if (this._disposed) return FiberState.DISPOSED
    if (this._getFailure()) return FiberState.FAILED
    if (this._committed) return FiberState.ACTIVE
    return FiberState.PENDING
  }

  private _fail(reason: unknown, epoch: number) {
    const signal = this._controller?.signal
    if (signal?.aborted && reason === signal.reason) return
    this._reportError(enhanceStack(reason, this.options.getStack))
    // A superseded execution still needs cleanup, but cannot fail the new target.
    if (this._runner.epoch === epoch) this._failure = { reason }
  }

  private async _load(config: any, epoch: number) {
    for (const name in this._provisions) {
      const provision = this._provisions[name]
      provision._dependency = this._createDependency(provision)
    }
    this._transition(FiberState.LOADING)
    try {
      let node: EffectNode | undefined
      const task = this._execute(this._runner, (dispose) => {
        if (!node) {
          const children: Disposable[] = []
          node = this._registerEffect(() => drain(children), children, 'setup')
        }
        this._collect(node.children, dispose)
      }, config)
      if (isThenable(task)) await task
    } catch (reason) {
      this._fail(reason, epoch)
    }
    this._advanceActive(epoch)
  }

  private async _unload() {
    this._transition(FiberState.UNLOADING)
    this._instance = undefined
    // An effect setup that triggered this unload must register its disposer
    // or pending rollback before taking the snapshot.
    await Promise.resolve()
    const tasks = this._tasks
    this._controller = undefined
    this._tasks = undefined
    // Consumers may still use dependencies during teardown. Any dependency can wake us,
    // but once a dependency drains it cannot gain new dependents during unload.
    for (const dependency of this._dependencies ?? []) {
      while (dependency._dependents.size) {
        await new Promise<void>(resolve => this._resumeUnload = resolve)
      }
    }
    this._resumeUnload = undefined
    // Tasks may still use the effects and required services of this fiber.
    // No task is registered once the fiber starts unloading, so the set only shrinks.
    if (tasks) await Promise.allSettled(tasks)
    // Disposers are started in the reverse order of registration and run
    // concurrently; the order does not make one teardown wait for another.
    // Effects that depend on one another use an effect iterator or a service.
    const disposables = [...this._disposables].reverse()
    this._disposables.clear()
    await Promise.all(disposables.map(boundary(async (dispose) => {
      try {
        await dispose()
      } catch (reason) {
        this._reportError(enhanceStack(reason, this.options.getStack))
      }
    })))
    for (const name in this._provisions) this._provisions[name]._dependency = undefined
    this._dependencies = undefined
    this._commit(undefined)
    this._advanceInactive()
  }

  /** Dispatch an accepted update to the current execution. */
  private async _update(config: any, epoch: number) {
    this._transition(FiberState.UPDATING)
    try {
      // The default tail restarts the execution after the chain finishes.
      const task = this._events.cascade(this, 'update', config, () => {
        if (this._runner.epoch === epoch) this._bump()
      })
      if (isThenable(task)) await task
    } catch (reason) {
      this._fail(reason, epoch)
    }
    this._advanceActive(epoch)
  }

  /** Only the last request can win. Earlier successes remain available until then. */
  private _acceptUpdate() {
    const queue = this._pendingUpdates
    const update = queue.at(-1)
    if (update?.validation.status !== 'fulfilled') return
    queue.pop()
    for (const earlier of queue.splice(0)) {
      earlier.reject(new UpdateSupersededError())
    }
    this._validation = update.validation
    this._callback(this.options.commit, this.config)
    update.resolve()
    return update.validation
  }

  private _validateConfig() {
    const validation = this._validation
    this._validate(validation, (result) => {
      if (this._validation !== validation) return false
      this._validation = result
      if (result.status === 'rejected') {
        this._reportError(enhanceStack(result.reason, this.options.getStack))
      }
      return true
    })
  }

  private _validateUpdate(update: Update) {
    const validation = update.validation
    this._validate(validation, (result) => {
      if (update.validation !== validation) return false
      const queue = this._pendingUpdates
      const index = queue.indexOf(update)
      if (index < 0) return false
      if (result.status === 'rejected') {
        queue.splice(index, 1)
        update.reject(enhanceStack(result.reason, update.getStack))
      } else {
        update.validation = result
      }
      return true
    })
  }

  private async _validate(validation: Validation, callback: (result: ValidationResult) => boolean) {
    const { raw } = validation
    const task = tryAwaitable<any, ValidationResult>(
      boundary(() => {
        // A custom validator may call validate() after the component has been replaced.
        const schema = this._component.schema ?? this._component.Config
        const validate = (config: any) => {
          if (!schema) return config
          const standard = schema['~standard']
          if (typeof standard?.validate !== 'function') {
            throw new TypeError('component schema must implement Standard Schema V1')
          }
          return tryAwaitable(
            boundary(() => standard.validate(config)),
            boundary(function (result) {
              if (result.issues) throw new ValidationError(result.issues)
              return result.value
            }),
          )
        }
        return this.options.config ? this.options.config.call(this, raw, validate) : validate(raw)
      }),
      value => ({ status: 'fulfilled', raw, value }),
      reason => ({ status: 'rejected', raw, reason }),
    )
    const result = task instanceof Promise ? await task : task
    if (this._disposed || !callback(result)) return
    // The caller advances the lifecycle after starting all validations.
    // Only an asynchronous result needs another advance.
    if (task instanceof Promise) this._advance()
  }

  private _setProvide(provide: readonly string[]) {
    const prev = this._provide
    this._provide = provide
    this._provideDirty = true
    const providers = this.ctx[symbols.services]._providers
    for (const name of prev) {
      if (!provide.includes(name)) providers.untrack(this, name)
    }
    for (const name of provide) {
      if (!prev.includes(name)) providers.track(this, name)
    }
  }

  /** @internal */
  _setProvideCompat(name: string) {
    if (this._state !== FiberState.LOADING || this._interruptible) {
      throw new Error('cannot infer a service provision outside LOADING')
    }
    this._controller?.signal.throwIfAborted()
    if (this._provide.length) return

    const provide = Provide.resolve([name])
    assertDisjoint(this._inject, provide)
    const next = this.ctx[symbols.services]._acquire(this.ctx, provide)
    this._setProvide(provide)
    if (!next) {
      // Keep the execution's empty slot map through cleanup. The next admission
      // will wait for the inferred service before constructing the instance.
      this._bump()
      throw this.signal.reason
    }
    this._provisions = next
    next[name]._dependency = this._createDependency(next[name])
    this._provideDirty = false
  }

  /** @internal */
  _stageProvide(name: string) {
    if (this._provideDirty) return false
    if (this._provisions && this._provisions[name].isolate === this.ctx[symbols.isolate][name]) return false
    this._provideDirty = true
    return true
  }

  // Only reconcile without an execution: replacement keeps the old slots through cleanup.
  private _syncProvide() {
    const services = this.ctx[symbols.services]
    const prev = this._provisions
    const next = this._disposed ? undefined : services._acquire(this.ctx, this._provide, prev)
    for (const name in prev) {
      const provision = prev[name]
      if (next?.[name] !== provision && services._release(provision)) {
        (this._released ??= new Map()).set(provision.isolate, name)
      }
    }
    this._provisions = next
    this._provideDirty = false
  }

  private _setInject(inject: Dict<any>) {
    const prevInject = this._inject
    this._inject = inject
    const injectors = this.ctx[symbols.services]._injectors
    for (const name in prevInject) {
      if (!(name in inject)) injectors.untrack(this, name)
    }
    this._staged = Object.create(null)
    for (const name in inject) {
      if (!(name in prevInject)) injectors.track(this, name)
      this._stageInject(name)
    }
  }

  /** @internal */
  _stageInject(name: string) {
    const injection = this._resolveInjection(name)
    if (sameInjection(injection, this._staged[name])) return false
    if (this._staged === this._committed) {
      this._staged = Object.assign(Object.create(null), this._staged)
    }
    const staged = this._staged as Dict<Injection>
    if (injection) {
      staged[name] = injection
    } else {
      delete staged[name]
    }
    return true
  }

  private _resolveInjection(name: string): Injection | undefined {
    const primary = this.ctx[symbols.services]._lookup(this.ctx, name)?._dependency
    if (!primary || !isDependencyReady(primary)) return
    try {
      if (!primary._value?.[symbols.resolve]) return [primary]
      const result = getTraceable(this.ctx, primary._value)[symbols.resolve](this.ctx)
      if (result === undefined) return
      if (!Array.isArray(result)) throw new TypeError('expected an array of dependencies')
      const dependencies = new Set<Dependency>()
      for (const dependency of result) {
        if (dependency?._provision !== primary._provision) throw new TypeError(`expected a dependency of service "${name}"`)
        if (dependency.fiber === this) continue
        if (!isDependencyReady(dependency)) return
        dependencies.add(dependency)
      }
      return [primary, ...dependencies]
    } catch (error) {
      this.ctx[symbols.root][symbols.events]._reportError(primary.fiber, error)
    }
  }

  // An existing execution can only commit a subset of its current injections.
  private _committable() {
    for (const name in this._inject) {
      const injection = this._staged[name]
      if (!isInjectionReady(injection)) return false
      if (this._committed && !sameInjection(this._committed[name], injection)) return false
    }
    return true
  }

  private _commit(next: Readonly<Dict<Injection>> | undefined) {
    const prev = this._committed
    if (prev === next) return
    this._committed = next
    for (const name in prev) {
      if (next?.[name]) continue
      for (const dependency of prev[name]) {
        if (!dependency._dependents.delete(this) || dependency._dependents.size) continue
        dependency.fiber._resumeUnload?.()
      }
    }
    // Only a new execution can acquire dependencies.
    if (prev) return
    for (const name in next) {
      for (const dependency of next[name]) dependency._dependents.add(this)
    }
  }

  /** @internal */
  _publish() {
    const services = this.ctx[symbols.services]
    if (this._state === FiberState.LOADING && this._interruptible) {
      // A dependency may already be unloading with its withdrawal still queued.
      if (this._committable()) {
        this._transition()
      } else {
        this._unload()
      }
    }

    const ready = this.isReady
    if (this._published !== ready) {
      this._published = ready
      const affected = new Map<symbol, string>()
      // Emit the entire change before any newly loaded consumer can subscribe.
      for (const dependency of this._dependencies ?? []) {
        const provision = dependency._provision
        const { name, isolate } = provision
        if (services.provisions[isolate] !== provision) continue
        affected.set(isolate, name)
        // Explicit dependencies only notify injectors; they do not publish service readiness.
        if (dependency !== provision._dependency) continue
        // During unload the fiber may already resolve the name to a different realm.
        const self = this.ctx.isolate(name, isolate)
        self[symbols.filter] = (ctx: Context) => ctx[symbols.isolate][name] === isolate
        this.ctx[symbols.root][symbols.events].emit(self, 'internal/service', name, ready ? dependency._value : undefined)
      }
      if (affected.size) {
        services.notify([...new Set(affected.values())], {
          inject: (ctx, name) => affected.get(ctx[symbols.isolate][name]) === name,
        })
      }
    }

    const released = this._released
    if (released) {
      this._released = undefined
      services.notify([...released.values()], {
        provide: (ctx, name) => {
          const isolate = ctx[symbols.isolate][name]
          return ctx.fiber !== this && released.get(isolate) === name && !services.provisions[isolate]
        },
      })
    }

    // Resume updates deferred during LOADING if publication left the fiber ACTIVE.
    if (this._state === FiberState.ACTIVE && this._pendingUpdates.length) {
      this._advanceActive(this._runner.epoch)
    }
  }

  private _createDependency(provision: Provision): Dependency {
    const dependency: Dependency = { fiber: this, _provision: provision, _dependents: new Set() }
    this._dependencies ??= new Set()
    this._dependencies.add(dependency)
    return dependency
  }

  /**
   * Create a distinct {@link Dependency} for `name`'s current provision, owned by this execution.
   * Throws a {@link FiberError} with code `NOT_LIVE` if this fiber is not live, or an `Error`
   * if this fiber does not provide, inject or inherit `name`.
   *
   * - Dependencies created while loading become ready together when this fiber becomes ready.
   * - When this fiber is already ready, call {@link ServiceRegistry.notify} once the resolver can select the dependency.
   * - On unload, this fiber withdraws its dependencies and waits for their consumers to unload before reverting effects.
   *   Use a separate fiber for dependencies that must be withdrawn independently.
   * @experimental
   */
  dependency(name: string): Dependency {
    this.assertLive()
    const provision = locate(this.ctx, name)?.dependency?._provision
    if (!provision) throw new Error(`cannot create a dependency for unavailable service "${name}"`)
    return this._createDependency(provision)
  }

  /**
   * Register a revertible effect on this fiber. Throws a {@link FiberError} with code `NOT_LIVE` if the fiber is not live.
   *
   * @param label - diagnostic label identifying the effect.
   * @returns a function that reverts the effect; for an asynchronous setup, it can also be awaited until setup settles.
   * @expandType Effect
   * @expandType SyncEffect
   * @expandType AsyncEffect
   * @expandType Disposable
   * @expandType AsyncDisposable
   * @see https://cordis.dev/guide/cordis/essentials/effects
   * @hidden
   */
  effect<T>(setup: () => Disposable<T>, label?: string): Disposable<T>
  /** @hidden */
  effect(setup: () => SyncEffect, label?: string): Disposable<Awaitable<void>>
  /** @hidden */
  effect(setup: () => AsyncEffect, label?: string): AsyncDisposable<Promise<void>>
  effect(setup: () => Effect, label?: string): AsyncDisposable<Awaitable<void>>
  effect(setup: () => Effect, label?: string): any {
    this.assertLive()

    const disposables: Disposable[] = []
    const dispose = () => drain(disposables)
    const runner: EffectRunner<boolean> = {
      execute: setup,
      epoch: true,
    }

    let task: void | Promise<void>
    try {
      task = this._execute(runner, (dispose) => this._collect(disposables, dispose))
    } catch (reason) {
      if (disposables.length) {
        const rollback = Promise.withResolvers<void>()
        const wait = () => rollback.promise
        this._disposables.add(wait)
        ;(async () => {
          try {
            const result = dispose()
            if (result) await result
          } catch (error) {
            this._reportError(error)
          } finally {
            this._disposables.delete(wait)
            rollback.resolve()
          }
        })()
      }
      throw reason
    }

    // All callers share one teardown. Keep the default registration until it
    // settles so that unloading the fiber also waits for a manual teardown.
    let teardown: void | Promise<void>
    const finalize = () => {
      this._disposables.delete(wrapper)
    }

    const run = () => {
      try {
        const result = dispose()
        if (result) return Promise.resolve(result).finally(finalize)
        finalize()
      } catch (reason) {
        finalize()
        throw reason
      }
    }

    const settle = () => {
      if (!runner.epoch) return teardown
      runner.epoch = false
      return teardown = task ? task.then(run, run) : run()
    }

    // If an async setup fails before disposal starts, roll back the collected
    // disposers as the teardown of the effect.
    task?.catch(() => {
      if (runner.epoch) return settle()
    }).catch((error) => this._reportError(error))

    const wrapper = (() => settle()) as AsyncDisposable
    wrapper.then = (onFulfilled, onRejected) => {
      return Promise.resolve(task)
        .then(() => settle)
        .then(onFulfilled, onRejected)
    }

    const node = this._registerEffect(wrapper, disposables, label)
    this._effects.set(settle, node)
    return wrapper
  }

  /**
   * Detach an effect disposer created by {@link Fiber.effect} from this fiber's
   * automatic disposal, leaving the caller responsible for calling it. Does not
   * remove the disposer from a component or enclosing effect that returned or
   * yielded it.
   * @experimental
   */
  leak(dispose: Disposable) {
    const node = this._effects.get(dispose)
    if (node) this._disposables.delete(node.dispose)
  }

  /**
   * Return the diagnostic {@link EffectMetadata} trees of all effects currently registered on this fiber.
   * @experimental
   * @hidden
   */
  getEffects() {
    const collect = (disposables: Iterable<Disposable>): EffectMetadata[] => {
      const result: EffectMetadata[] = []
      for (const dispose of disposables) {
        const node = this._effects.get(dispose)
        if (!node) continue
        result.push({
          label: node.label,
          children: collect(node.children),
        })
      }
      return result
    }
    return collect(this._disposables)
  }

  private _execute<T>(runner: EffectRunner<T>, collect: (dispose: Disposable) => void, ...args: [] | [any]) {
    const oldEpoch = runner.epoch
    const isComponent = runner === this._runner
    const safeCollect = (dispose: void | Disposable) => {
      if (typeof dispose === 'function') {
        collect(dispose)
      } else if (!isNullable(dispose)) {
        throw new TypeError('Invalid effect')
      }
    }
    const effect: Effect = runner.execute.call(this, ...args)
    if (isNullable(effect)) return
    if (typeof effect === 'function') {
      return collect(effect)
    } else if (!isObject(effect)) {
      throw new TypeError('Invalid effect')
    } else if ('then' in effect) {
      return effect.then(safeCollect)
    } else if (Symbol.iterator in effect) {
      const iter = effect[Symbol.iterator]()
      const iterate = () => {
        while (true) {
          const result = iter.next()
          safeCollect(result.value)
          if (result.done) return
        }
      }
      return boundary(iterate, isComponent)()
    } else if (Symbol.asyncIterator in effect) {
      const iter = effect[Symbol.asyncIterator]()
      const iterate = async () => {
        let done = false
        try {
          while (runner.epoch === oldEpoch) {
            const result = await iter.next()
            done = !!result.done
            safeCollect(result.value)
            if (done) return
          }
        } finally {
          // close the iterator so that its finally blocks run
          if (!done) await iter.return?.()
        }
      }
      return boundary(iterate, isComponent)()
    } else {
      throw new TypeError('Invalid effect')
    }
  }

  private _registerEffect(dispose: Disposable, children: Disposable[], label?: string): EffectNode {
    this._disposables.add(dispose)
    const node = { label, dispose, children }
    this._effects.set(dispose, node)
    return node
  }

  private _collect(disposables: Disposable[], dispose: Disposable) {
    this.leak(dispose)
    disposables.push(dispose)
  }

  private _getController() {
    return this._controller ??= new AbortController()
  }

  /**
   * Abort signal for the current execution of this fiber, or an already-aborted signal when not live.
   *
   * - Aborts synchronously when the fiber starts unloading, or earlier when a restart, disposal or replacement supersedes an in-flight load or update.
   * - Throwing or rejecting with `signal.reason` during loading or updating is treated as cancellation rather than an error.
   * - Abort listeners must not change the fiber's state.
   * @experimental
   * @see https://cordis.dev/guide/cordis/advanced/fiber#abort-signal
   */
  get signal(): AbortSignal {
    if (!this.isLive) return AbortSignal.abort()
    return this._getController().signal
  }

  /**
   * Run `callback` as an active task on this fiber, delaying effect disposal during unloading until the task settles.
   * Throws a {@link FiberError} with code `NOT_LIVE` if the fiber is not live.
   * @experimental
   * @see https://cordis.dev/guide/cordis/advanced/fiber#tasks
   */
  task<T>(callback: () => Awaitable<T>): Promise<T> {
    this.assertLive()
    const tasks = this._tasks ??= new Set()
    const promise = Promise.resolve(callback()).finally(() => tasks.delete(promise))
    tasks.add(promise)
    return promise
  }

  /** Call a callback whose failure is only reported. */
  private _callback<A extends any[]>(callback: ((this: Fiber, ...args: A) => void) | undefined, ...args: A) {
    try {
      const result: unknown = callback?.apply(this, args)
      if (isObject(result)) Promise.resolve(result).catch((error) => this._reportError(error))
    } catch (error) {
      this._reportError(error)
    }
  }

  private _reportError(error: unknown) {
    this.ctx[symbols.root][symbols.events]._reportError(this, error)
  }
}
