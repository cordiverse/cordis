import { Awaitable, Dict, isNullable } from 'cosmokit'
import { Context } from './context.ts'
import { EventEmitter } from './events.ts'
import { Component, Inject } from './component.ts'
import { buildStack, composeError, DisposableList, formatError, getTraceable, isConstructor, isObject, SuppressedError, symbols } from './utils.ts'
import { Impl } from './reflect.ts'

declare module './context.ts' {
  export interface Context extends Pick<Fiber, 'effect'> {
    /** The fiber associated with this context. */
    fiber: Fiber
  }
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
  children: DisposableList<Disposable>
  remove: () => void
  settled?: boolean
}

interface EffectRunner<T> {
  epoch: T
  execute: () => any
  getStack: () => string[]
}

/** Lifecycle state of a {@link Fiber}. */
export const enum FiberState {
  /** Waiting for required services in `inject` to become ready. */
  PENDING,
  /** Executing the component and its initialization effect. */
  LOADING,
  /** Loaded and providing its services. */
  ACTIVE,
  /** Failed during loading or updating. */
  FAILED,
  /** Permanently disposed. */
  DISPOSED,
  /** Waiting for dependent fibers and active tasks, and then reverting registered effects. */
  UNLOADING,
  /** Applying a configuration update while continuing to provide its services. */
  UPDATING,
}

interface Update extends PromiseWithResolvers<void> {
  config: any
}

function createUpdate(config: any): Update {
  const update = { ...Promise.withResolvers<void>(), config }
  // a caller that drops the result cannot turn it into an unhandled rejection,
  // while `await update()` still observes it
  update.promise.catch(() => {})
  return update
}

/**
 * Error thrown when an operation is invalid for the fiber's current lifecycle state.
 * @instance error
 * @experimental
 */
export class FiberError extends Error {
  /** @hidden */
  constructor(
    /** Machine-readable error code. */
    public code: FiberError.Code,
    message?: string,
  ) {
    super(message ?? FiberError.messages[code])
  }
}

Object.defineProperty(FiberError.prototype, 'name', {
  value: 'FiberError',
  writable: true,
  configurable: true,
})

/** @experimental */
export namespace FiberError {
  export type Code = keyof typeof messages

  /**
   * Machine-readable error codes and their default messages.
   * @hidden
   */
  export const messages = {
    NOT_RUNNING: 'fiber is not running',
    DISPOSED: 'fiber has been disposed',
    SUPERSEDED: 'update superseded before it was applied',
  }
}

export namespace Fiber {
  export interface Events {
    /**
     * Apply a resolved configuration update to this active fiber.
     *
     * - Calling `next()` marks the execution for restart; omitting `next()` applies the update in place.
     * - Listeners are removed when the current execution of this fiber unloads.
     * @experimental
     * @dispatch cascade
     */
    update(this: Fiber, resolvedConfig: any, next: () => Awaitable<void>): Awaitable<void>
  }

  /** @experimental */
  export interface Options {
    /** Return outer call-site stack frames spliced into errors from this fiber. */
    getStack?: (this: void) => string[]
    /** Custom configuration resolver wrapping the default resolution step. Must not change the fiber's state. */
    config?: (this: Fiber, config: any, resolve: (config: any) => any) => any
    /** Callback invoked synchronously when a resolved update is applied. Must not change the fiber's state. */
    commit?: (this: Fiber, config: any) => void
    /** Callback invoked synchronously during fiber disposal. Must not change the fiber's state. */
    dispose?: (this: Fiber) => void
  }

  /**
   * Lifecycle state of a fiber together with the data associated with that state.
   * @experimental
   */
  export type Snapshot<T = unknown> =
    | { state: FiberState.PENDING; missing: string[] }
    | { state: FiberState.LOADING; inertia: Promise<void> }
    | { state: FiberState.ACTIVE; value: T | undefined }
    | { state: FiberState.UPDATING; value: T | undefined; inertia: Promise<void> }
    | { state: FiberState.FAILED; error: unknown }
    | { state: FiberState.UNLOADING; inertia: Promise<void> }
    | { state: FiberState.DISPOSED }
}

function drain(disposables: DisposableList<Disposable>): void | Promise<void> {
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

  const items = disposables.drain().reverse()
  const drainAsync = async (first: PromiseLike<unknown>, start: number) => {
    try {
      await first
    } catch (reason) {
      record(reason)
    }
    for (let i = start; i < items.length; i++) {
      const dispose = items[i]
      try {
        await dispose()
      } catch (reason) {
        record(reason)
      }
    }
    if (hasError) throw error
  }

  for (let i = 0; i < items.length; i++) {
    const dispose = items[i]
    try {
      const result = dispose()
      if (isObject(result) && 'then' in result) {
        return drainAsync(result as PromiseLike<unknown>, i + 1)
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
export class Fiber<T = unknown> implements PromiseLike<T | undefined> {
  static {
    EventEmitter.mixin(this.prototype, '_events', ['on'])
  }

  // Identity and registration
  /**
   * Unique identifier within the registry; `0` for the root fiber and `null` once disposed.
   * @experimental
   * @hidden
   */
  uid: number | null
  /** Context created for this fiber's component. */
  readonly ctx: Context
  /** Dispose this fiber (or restart the root fiber) and resolve once teardown completes. */
  readonly dispose: () => Promise<void>
  private _remove: (() => void) | undefined
  private readonly _events: EventEmitter<Fiber.Events>

  // Lifecycle
  private _state = FiberState.PENDING
  private _inertia: Promise<void> | undefined
  private _failure: { error: unknown } | undefined
  private _pendingUpdates: Update[] = []
  private _runner: EffectRunner<number>
  private _instance: T | undefined

  // Injected services
  private _inject: Dict<any> = Object.create(null)
  /** Available implementations of the declared services, shared with `_committed` until the first change. */
  private _staged: Readonly<Dict<Impl>> = Object.create(null)
  /** Implementations held by this execution until its next commit or unload. */
  private _committed: Readonly<Dict<Impl>> | undefined

  // Provided services
  private readonly _provisions = new Set<Impl>()
  private _release: (() => void) | undefined

  // Effects and tasks
  private readonly _disposables = new DisposableList<Disposable>()
  private readonly _effects = new WeakMap<Disposable, EffectNode>()
  private _controller: AbortController | undefined
  private _tasks: Set<Promise<unknown>> | undefined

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
    /**
     * Raw configuration retained for the fiber.
     * @experimental
     * @hidden
     */
    public config: any,
    inject: Dict<any>,
    /**
     * Shared component runtime, or `null` for the root fiber.
     * @experimental
     * @hidden
     */
    public runtime: Component.Runtime | null,
    /**
     * Lifecycle hooks and stack-capture options for the fiber.
     * @experimental
     * @hidden
     */
    readonly options: Fiber.Options = {},
  ) {
    const getStack = options.getStack ?? (() => [])

    if (runtime) {
      this.uid = parent[symbols.components]['counter']
      this.ctx = parent.extend({ fiber: this })
      this._events = new EventEmitter(this.ctx, { label: 'ctx.fiber' })

      this._runner = {
        epoch: 0,
        getStack,
        execute: function (this: Fiber) {
          const { callback } = this.runtime!
          const resolved = this._resolveUpdate()
          const config = resolved ? resolved.config : this._resolve(this.config)
          this._instance = undefined
          if (isConstructor(callback)) {
            // eslint-disable-next-line new-cap
            const instance = this._instance = new callback(this.ctx, config)
            for (const hook of instance?.[symbols.initHooks] ?? []) {
              hook()
            }
            return instance?.[symbols.init]?.()
          } else {
            return callback(this.ctx, config)
          }
        },
      }

      this.dispose = parent.fiber.effect(() => {
        this._remove = runtime.fibers.push(this)
        this._setInject(inject)
        this._callback(() => this.ctx[symbols.components]['_events'].emit('fiber', this))
        this._advanceInactive()
        return async () => {
          this.uid = null
          // a later update is rejected by `update()`, so the stack stays empty
          for (const update of this._pendingUpdates.splice(0)) {
            update.reject(new FiberError('SUPERSEDED'))
          }
          const runtime = this.runtime!
          this._remove!()
          for (const name in this._inject) {
            this.ctx[symbols.services]['_untrack'](this, name)
          }
          if (!runtime.fibers.length) {
            this.ctx[symbols.components]['_unregister'](runtime)
          }
          this._callback(() => this.ctx[symbols.components]['_events'].emit('fiber', this))
          this._bump()
          this._callback(this.options.dispose)
          // `_reload`, `_updateActive` and `_unload` log their own work errors
          // instead of rejecting `_inertia`.
          while (this._inertia) {
            await this._inertia
          }
          this._failure = undefined
        }
      }, 'ctx.use()')
    } else {
      this.uid = 0
      this.ctx = parent
      this._events = new EventEmitter(this.ctx, { label: 'ctx.fiber' })
      this._state = FiberState.ACTIVE
      this._committed = this._staged
      this._runner = {
        epoch: 0,
        getStack,
        execute: () => {},
      }
      this.dispose = async () => {
        this.restart()
        await this
      }
    }
  }

  /**
   * Display name inherited from the nearest named ancestor fiber, or `'root'`.
   * @experimental
   * @hidden
   */
  get name() {
    let fiber: Fiber = this
    do {
      if (fiber.runtime?.name) return fiber.runtime.name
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
   * Current lifecycle state of this fiber.
   * @see https://cordis.dev/guide/cordis/advanced/fiber#lifecycle
   */
  get state() {
    return this._state
  }

  /**
   * Snapshot of the current lifecycle state of this fiber and its associated data:
   * - {@link FiberState.PENDING}: `missing` lists the required services that are currently unavailable;
   * - {@link FiberState.LOADING} and {@link FiberState.UNLOADING}: `inertia` is the promise for the in-flight phase ({@link Fiber.inertia});
   * - {@link FiberState.ACTIVE}: `value` is the instance of the current execution, if the component is a class;
   * - {@link FiberState.UPDATING}: both `value` and `inertia`, as defined above;
   * - {@link FiberState.FAILED}: `error` is the failure;
   * - {@link FiberState.DISPOSED}: no further information.
   * @experimental
   * @expandType Snapshot
   * @see https://cordis.dev/guide/cordis/advanced/fiber#settled-and-inertial-states
   */
  get snapshot(): Fiber.Snapshot<T> {
    const state = this._state
    switch (state) {
      case FiberState.PENDING: return { state, missing: Object.keys(this._inject).filter(name => !this._staged[name]) }
      case FiberState.LOADING: return { state, inertia: this._inertia! }
      case FiberState.ACTIVE: return { state, value: this._instance }
      case FiberState.UPDATING: return { state, value: this._instance, inertia: this._inertia! }
      case FiberState.FAILED: return { state, error: this._failure!.error }
      case FiberState.UNLOADING: return { state, inertia: this._inertia! }
      case FiberState.DISPOSED: return { state }
    }
  }

  /**
   * Promise for the in-flight lifecycle phase ({@link FiberState.LOADING},
   * {@link FiberState.UPDATING} or {@link FiberState.UNLOADING}),
   * or `undefined` when settled.
   * @experimental
   * @see https://cordis.dev/guide/cordis/advanced/fiber#settled-and-inertial-states
   */
  get inertia() {
    return this._inertia
  }

  /**
   * Whether this fiber is in a running lifecycle state ({@link FiberState.LOADING},
   * {@link FiberState.ACTIVE} or {@link FiberState.UPDATING}) and has not been disposed.
   * @see https://cordis.dev/guide/cordis/advanced/fiber#running-states
   */
  get isRunning() {
    return this.uid !== null && (
      this._state === FiberState.LOADING ||
      this._state === FiberState.ACTIVE ||
      this._state === FiberState.UPDATING
    )
  }

  /**
   * Whether this fiber is in a lifecycle state that provides services ({@link FiberState.ACTIVE} or
   * {@link FiberState.UPDATING}).
   * @see https://cordis.dev/guide/cordis/advanced/fiber#ready-states
   */
  get isReady() {
    return this._state === FiberState.ACTIVE || this._state === FiberState.UPDATING
  }

  /**
   * Throw a {@link FiberError} if this fiber is not running.
   * @experimental
   */
  assertRunning() {
    if (this.isRunning) return
    throw new FiberError('NOT_RUNNING')
  }

  /**
   * Wait until the fiber reaches a settled state ({@link FiberState.ACTIVE}, {@link FiberState.PENDING},
   * {@link FiberState.FAILED} or {@link FiberState.DISPOSED}), then call:
   * - `onRejected` with the failure, if {@link FiberState.FAILED};
   * - `onFulfilled` with the instance of the current execution, if {@link FiberState.ACTIVE} and its component is a class;
   * - `onFulfilled` with `undefined` otherwise.
   *
   * Unlike a `Promise`, `onFulfilled` receives a thenable instance as is without unwrapping it;
   * `await fiber` and {@link Fiber.then} without `onFulfilled` still unwrap it through `Promise` resolution.
   * @see https://cordis.dev/guide/cordis/advanced/fiber#settled-and-inertial-states
   */
  then<R1 = T | undefined, R2 = never>(
    onFulfilled?: ((value: T | undefined) => R1) | null,
    onRejected?: ((reason: unknown) => R2) | null,
  ): Promise<Awaited<R1 | R2>> {
    return this._settle().then((settled) => {
      if (settled.state === FiberState.FAILED) {
        if (!onRejected) throw settled.error
        return onRejected(settled.error)
      }
      const value = settled.state === FiberState.ACTIVE ? settled.value : undefined
      return onFulfilled ? onFulfilled(value) : value
    }) as Promise<Awaited<R1 | R2>>
  }

  /**
   * @deprecated Use `await fiber` or {@link Fiber.then} instead.
   * @hidden
   */
  async await(): Promise<T | undefined> {
    const settled = await this._settle()
    if (settled.state === FiberState.FAILED) throw settled.error
    if (settled.state === FiberState.ACTIVE) return settled.value
  }

  private async _settle(): Promise<Fiber.Snapshot<T>> {
    while (this._inertia) {
      await this._inertia
    }
    // a fiber without a phase in flight is in a settled state
    return this.snapshot
  }

  /**
   * Schedule a reload of this fiber with its current configuration.
   * Throws a {@link FiberError} if disposed.
   * @experimental
   */
  restart() {
    const fiber = this.ctx.fiber
    if (fiber.uid === null) {
      throw new FiberError('DISPOSED')
    }
    fiber._failure = undefined
    fiber._bump()
  }

  /**
   * Queue a configuration update for this fiber and return a promise that
   * settles when the update is applied or rejected.
   *
   * - Updates queued during an in-flight phase are resolved from latest to earliest when the phase ends; superseded updates reject with a {@link FiberError}.
   * - Rejects with a {@link FiberError} if the fiber is disposed, or with any configuration resolution error.
   * - Applying an update dispatches the `update` event on an active fiber or reloads a failed fiber.
   * @experimental
   * @see https://cordis.dev/guide/cordis/advanced/fiber#triggering-an-update
   */
  update(config: any): Promise<void> {
    const fiber = this.ctx.fiber
    const update = createUpdate(config)
    if (fiber.uid === null) {
      update.reject(new FiberError('DISPOSED'))
      return update.promise
    }
    // kept pending during a phase, and taken when the phase ends
    fiber._pendingUpdates.push(update)
    if (fiber._inertia) return update.promise
    if (fiber._state === FiberState.ACTIVE) {
      fiber._updateActive()
    } else {
      fiber._updateInactive()
    }
    return update.promise
  }

  /**
   * Replace the dependency declaration of this fiber.
   * - If every required service still resolves to the implementation held by the current execution,
   *   the execution is kept and releases the removed services once its current load or update ends.
   * - Otherwise, the execution unloads, and the fiber loads again once all required services are available.
   *
   * A failed fiber remains failed. Throws a {@link FiberError} if disposed.
   * @experimental
   * @hidden
   */
  setInject(inject: Inject) {
    if (this.uid === null) throw new FiberError('DISPOSED')
    this._setInject(Inject.resolve(inject))
    this._advance()
  }

  private _replace(runtime: Component.Runtime, inject: Dict<any>) {
    if (runtime !== this.runtime) {
      this._remove!()
      this._remove = runtime.fibers.push(this)
      this.runtime = runtime
    }
    this._setInject(inject)
    this._callback(() => this.ctx[symbols.components]['_events'].emit('replace', this))
    this._failure = undefined
    this._bump()
  }

  /** Invalidate the current execution and advance the lifecycle. */
  private _bump() {
    const oldEpoch = this._runner.epoch++
    this._advance(oldEpoch)
  }

  /** Advance the lifecycle unless a phase is already in progress. */
  private _advance(epoch = this._runner.epoch) {
    if (this._inertia) return
    if (this._committed) {
      this._advanceActive(epoch)
    } else {
      this._advanceInactive()
    }
  }

  /** Advance the lifecycle with an existing execution. */
  private _advanceActive(epoch: number) {
    if (this._runner.epoch !== epoch || this._failure || !this._tryCommit()) {
      this._updateState(() => {
        this._inertia = this._unload()
        return FiberState.UNLOADING
      })
    } else if (this._pendingUpdates.length) {
      this._updateActive()
    } else {
      this._updateState(() => { this._inertia = undefined })
    }
  }

  /** Advance the lifecycle without an existing execution. */
  private _advanceInactive() {
    if (this.uid !== null && !this._failure && this._tryCommit()) {
      this._updateState(() => {
        this._inertia = this._reload()
        return FiberState.LOADING
      })
    } else if (this._pendingUpdates.length) {
      this._updateInactive()
    } else {
      this._updateState(() => { this._inertia = undefined })
    }
  }

  private _updateState(callback: () => void | FiberState) {
    const oldState = this._state
    const wasReady = this.isReady
    this._state = callback() ?? this._getState()
    if (oldState === this._state) return
    // a listener cannot interrupt the transition that published the state
    this._callback(() => this.ctx[symbols.components]['_events'].emit('status', this, oldState))

    if (wasReady === this.isReady) return
    for (const impl of this._provisions) {
      if (this.ctx[symbols.services].store[impl.isolate] !== impl) continue
      this.ctx.isolate(impl.name, impl.isolate)[symbols.services].notify([impl.name])
    }
  }

  private _getState() {
    if (this.uid === null) return FiberState.DISPOSED
    if (this._failure) return FiberState.FAILED
    if (this._committed) return FiberState.ACTIVE
    return FiberState.PENDING
  }

  private async _reload() {
    const oldEpoch = this._runner.epoch
    try {
      await Promise.resolve()
      if (this._runner.epoch === oldEpoch) {
        let node: EffectNode | undefined
        await this._execute(this._runner, (dispose) => {
          if (!node) {
            const children = new DisposableList<Disposable>()
            node = this._registerEffect(() => drain(children), children, 'apply')
          }
          this._collect(node.children, dispose)
        })
      }
    } catch (reason) {
      this._reportError(formatError(reason, this._runner.getStack))
      // A superseded load still needs cleanup, but cannot fail the new target.
      if (this._runner.epoch === oldEpoch) {
        this._failure = { error: reason }
      }
    }
    this._advanceActive(oldEpoch)
  }

  private async _unload() {
    this._instance = undefined
    // An effect setup that triggered this unload must register its disposer
    // or pending rollback before the list is drained.
    await Promise.resolve()
    const controller = this._controller
    const tasks = this._tasks
    this._controller = undefined
    this._tasks = undefined
    // aborted after the transition completes, so that abort listeners may change the state
    controller?.abort()
    // Dependents are notified when this fiber leaves ACTIVE, but may still
    // access its services during their own teardown, so the effects of this
    // fiber are only disposed after every dependent has unloaded.
    while ([...this._provisions].some(impl => impl.dependents.size)) {
      await new Promise<void>((resolve) => this._release = resolve)
    }
    this._release = undefined
    // Tasks may still use the effects and required services of this fiber.
    // No task is registered once the fiber stops running, so the set only shrinks.
    if (tasks) await Promise.allSettled(tasks)
    // Disposers are started in the reverse order of registration and run
    // concurrently; the order does not make one teardown wait for another.
    // Effects that depend on one another use an effect iterator or a service.
    await Promise.all(this._disposables.drain().reverse().map(async (dispose) => {
      try {
        await composeError(async (info) => {
          // force async stack trace
          await Promise.resolve()
          info.error = new Error()
          await dispose()
        }, this._runner.getStack)
      } catch (reason) {
        this._reportError(formatError(reason, this._runner.getStack))
      }
    }))
    this._commit(undefined)
    this._advanceInactive()
  }

  /**
   * Update the loaded execution with the pending updates. An update is
   * resolved before the fiber enters UPDATING; if none resolves, the state is
   * left as is.
   */
  private _updateActive() {
    const epoch = this._runner.epoch
    const phase = Promise.withResolvers<void>()
    // set before resolving, so that a reentrant call is kept pending
    this._inertia = phase.promise
    const resolved = this._resolveUpdate()
    if (!resolved) {
      this._advanceActive(epoch)
      phase.resolve()
      return
    }
    const { config } = resolved
    this._updateState(() => FiberState.UPDATING)
    let task: Promise<void>
    try {
      // the default tail restarts the execution, which is then unloaded after the chain
      task = Promise.resolve(this._events.cascade(this, 'update', config, () => this._bump()))
    } catch (error) {
      task = Promise.reject(error)
    }
    task.then(() => {
      this._advanceActive(epoch)
    }, (reason) => {
      this._reportError(formatError(reason, this._runner.getStack))
      // a failure after the execution is superseded cannot fail the new target
      if (this._runner.epoch === epoch) {
        this._failure = { error: reason }
      }
      this._advanceActive(epoch)
    }).catch((error) => {
      // keep `_inertia` from rejecting
      this._reportError(error)
    }).finally(phase.resolve)
  }

  /**
   * Update an execution that is not loaded and has no work in flight with the
   * pending updates. A fiber that failed is loaded again once an update is
   * applied.
   */
  private _updateInactive() {
    // set while resolving, so that a reentrant call is kept pending and a
    // change of the target does not start a load before the update is applied
    this._inertia ??= Promise.resolve()
    if (this._resolveUpdate()) this._failure = undefined
    this._advanceInactive()
  }

  /**
   * Resolve the pending updates from the latest one. The first update that
   * resolves is applied and supersedes the earlier ones; an update that fails
   * to resolve is rejected. The result is that of applying the pending updates
   * one by one in the order they were submitted.
   * @returns the resolved config of the applied update, if any
   */
  private _resolveUpdate(): { config: any } | undefined {
    let update: Update | undefined
    while ((update = this._pendingUpdates.pop())) {
      let config: any
      try {
        config = this._resolve(update.config)
      } catch (error) {
        update.reject(error)
        continue
      }
      this._applyUpdate(update)
      for (const earlier of this._pendingUpdates.splice(0)) {
        earlier.reject(new FiberError('SUPERSEDED'))
      }
      return { config }
    }
  }

  /**
   * Apply a resolved update: store its config, commit it and fulfill it. A
   * failed commit is only logged, since this runs inside a state transition.
   */
  private _applyUpdate(update: Update) {
    this.config = update.config
    this._callback(this.options.commit, update.config)
    update.resolve()
  }

  private _resolve(config: any) {
    const resolve = (config: any) => this.ctx[symbols.components]['_events'].cascade('config', this, () => config)
    return this.options.config ? this.options.config.call(this, config, resolve) : resolve(config)
  }

  private _setInject(inject: Dict<any>) {
    const prevInject = this._inject
    this._inject = inject
    const services = this.ctx[symbols.services]
    for (const name in prevInject) {
      if (!(name in inject)) services['_untrack'](this, name)
    }
    this._staged = Object.create(null)
    for (const name in inject) {
      if (!(name in prevInject)) services['_track'](this, name)
      this._stage(name)
    }
  }

  private _notify(names: readonly string[], filter: (ctx: Context, name: string) => boolean) {
    if (this.uid === null) return
    let changed = false
    for (const name of names) {
      if (!(name in this._inject) || !filter(this.ctx, name)) continue
      if (this._stage(name)) changed = true
    }
    if (changed) this._advance()
  }

  private _stage(name: string) {
    const impl = this._resolveImpl(name)
    if (impl === this._staged[name]) return false
    if (this._staged === this._committed) {
      this._staged = Object.assign(Object.create(null), this._staged)
    }
    const staged = this._staged as Dict<Impl>
    if (impl) staged[name] = impl
    else delete staged[name]
    return true
  }

  private _resolveImpl(name: string) {
    const impl = this.ctx[symbols.services]['_getImpl'](name, true)
    if (!impl) return
    try {
      if (impl.check && !impl.check.call(getTraceable(this.ctx, impl.value))) return
    } catch (error) {
      impl.ctx[symbols.components]['_reportError'](impl.ctx.fiber, error)
      return
    }
    return impl
  }

  // An existing execution can only commit a subset of its current bindings.
  private _tryCommit() {
    if (this._staged === this._committed) return true
    for (const name in this._inject) {
      const impl = this._staged[name]
      if (!impl || (this._committed && this._committed[name] !== impl)) return false
    }
    this._commit(this._staged)
    return true
  }

  private _commit(next: Readonly<Dict<Impl>> | undefined) {
    const prev = this._committed
    if (prev === next) return
    this._committed = next
    for (const name in prev) {
      const impl = prev[name]
      if (next?.[name] === impl) continue
      if (!impl.dependents.delete(this) || impl.dependents.size) continue
      impl.release?.()
      impl.ctx.fiber._release?.()
    }
    // Only a new execution can acquire implementations.
    if (prev) return
    for (const name in next) {
      const impl = next[name]
      if (impl.ctx.fiber !== this) impl.dependents.add(this)
    }
  }

  /**
   * Register a revertible effect on this fiber. Throws a {@link FiberError} if the fiber is not running.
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
    this.assertRunning()

    const disposables = new DisposableList<Disposable>()
    const dispose = () => drain(disposables)
    const runner: EffectRunner<boolean> = {
      execute: setup,
      epoch: true,
      getStack: buildStack(),
    }

    let task: void | Promise<void>
    try {
      task = this._execute(runner, (dispose) => this._collect(disposables, dispose))
    } catch (reason) {
      if (disposables.length) {
        const rollback = Promise.withResolvers<void>()
        const remove = this._disposables.push(() => rollback.promise)
        ;(async () => {
          try {
            const result = dispose()
            if (result) await result
          } catch (error) {
            this._reportError(error)
          } finally {
            remove()
            rollback.resolve()
          }
        })()
      }
      throw reason
    }

    // The teardown starts on the first call. Every later call returns the
    // same teardown, so that each caller can wait for it to settle. The effect
    // stays in its owner's disposables until the teardown settles, so that an
    // unloading fiber or outer effect also waits for a teardown started earlier.
    let teardown: void | Promise<void>
    const finalize = () => {
      node.settled = true
      node.remove()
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
   * Detach an effect disposer created by {@link Fiber.effect} from this fiber so that
   * the caller becomes responsible for calling it.
   * @experimental
   */
  leak(dispose: Disposable) {
    this._effects.get(dispose)?.remove()
  }

  /**
   * Return the diagnostic {@link EffectMetadata} trees of all effects currently registered on this fiber.
   * @experimental
   * @hidden
   */
  getEffects() {
    const collect = (disposables: DisposableList<Disposable>): EffectMetadata[] => {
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

  private _execute<T>(runner: EffectRunner<T>, collect: (dispose: Disposable) => void) {
    const oldEpoch = runner.epoch
    return composeError((info) => {
      const safeCollect = (dispose: void | Disposable) => {
        if (typeof dispose === 'function') {
          collect(dispose)
        } else if (!isNullable(dispose)) {
          throw new TypeError('Invalid effect')
        }
      }
      const effect: Effect = runner.execute.call(this)
      if (typeof effect === 'function') {
        return collect(effect)
      } else if (isNullable(effect)) {
        // return
      } else if (!isObject(effect)) {
        throw new TypeError('Invalid effect')
      } else if ('then' in effect) {
        return effect.then(safeCollect)
      } else if (Symbol.iterator in effect) {
        info.error = new Error()
        const iter = effect[Symbol.iterator]()
        while (true) {
          const result = iter.next()
          safeCollect(result.value)
          if (result.done) return
        }
      } else if (Symbol.asyncIterator in effect) {
        const iter = effect[Symbol.asyncIterator]()
        return (async () => {
          // force async stack trace
          await Promise.resolve()
          info.error = new Error()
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
        })()
      } else {
        throw new TypeError('Invalid effect')
      }
    }, runner.getStack)
  }

  private _registerEffect(dispose: Disposable, children: DisposableList<Disposable>, label?: string): EffectNode {
    const node = { label, children, remove: this._disposables.push(dispose) }
    this._effects.set(dispose, node)
    return node
  }

  private _collect(disposables: DisposableList<Disposable>, dispose: Disposable) {
    const node = this._effects.get(dispose)
    if (node) {
      if (node.settled) return
      node.remove()
      node.remove = disposables.push(dispose)
    } else {
      disposables.push(dispose)
    }
  }

  /**
   * Abort signal for the current execution of this fiber, aborted as soon as the fiber stops running.
   * @experimental
   * @see https://cordis.dev/guide/cordis/advanced/fiber#abort-signal
   */
  get signal(): AbortSignal {
    if (!this.isRunning) return AbortSignal.abort()
    return (this._controller ??= new AbortController()).signal
  }

  /**
   * Run `callback` as an active task on this fiber, delaying effect disposal during unloading until the task settles.
   * Throws a {@link FiberError} if the fiber is not running.
   * @experimental
   * @see https://cordis.dev/guide/cordis/advanced/fiber#tasks
   */
  task<T>(callback: () => Awaitable<T>): Promise<T> {
    this.assertRunning()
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
    this.ctx[symbols.components]['_reportError'](this, error)
  }
}
