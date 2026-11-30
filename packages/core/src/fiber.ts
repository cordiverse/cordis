import { Awaitable, defineProperty, Dict, isNullable } from 'cosmokit'
import { Context } from './context.ts'
import { Component } from './registry.ts'
import { buildStack, composeError, DisposableList, formatError, getTraceable, isConstructor, isObject, symbols } from './utils.ts'
import { Impl } from './reflect.ts'
import { StandardSchemaV1 } from '@standard-schema/spec'

declare module './context.ts' {
  export interface Context extends Pick<Fiber, 'effect'> {
    fiber: Fiber
  }
}

const kValidationError = Symbol.for('ValidationError')

export class ValidationError extends TypeError {
  name = 'ValidationError'

  constructor(public issues: readonly StandardSchemaV1.Issue[]) {
    super(`invalid config:\n` + issues.map(issue => {
      if (issue.path?.length) {
        return `  - ${issue.message} (at ${ValidationError.formatPath(issue.path)})`
      } else {
        return `  - ${issue.message}`
      }
    }).join('\n'))
  }

  static is(error: unknown): error is ValidationError {
    return !!error?.[kValidationError]
  }

  static normalizePath(path: StandardSchemaV1.Issue['path'] = []) {
    return path.map(segment => typeof segment === 'object' ? segment.key : segment)
  }

  static formatPath(path: StandardSchemaV1.Issue['path']) {
    return ValidationError.normalizePath(path).map(String).join('.')
  }
}

Object.defineProperty(ValidationError.prototype, kValidationError, {
  value: true,
})

export function resolveConfig(runtime: Component.Runtime, config: any) {
  if (!runtime.Config) return config
  // TODO: async validation
  const result = runtime.Config['~standard'].validate(config)
  if ('then' in result) {
    throw new TypeError('Async config validation is not supported')
  }
  if (result.issues) {
    throw new ValidationError(result.issues)
  } else {
    return result.value
  }
}

interface AsyncDisposable<T extends Awaitable<void> = Awaitable<void>> extends PromiseLike<() => T> {
  (): T
}

export type Disposable<T = any> = () => T

export type Effect<T = any> =
  | SyncEffect<T>
  | AsyncEffect<T>

type SyncEffect<T = any> =
  | Disposable<T>
  | Iterable<Disposable<T>, void, void>

type AsyncEffect<T = any> =
  | Promise<Disposable<T>>
  | AsyncIterable<Disposable<T>, void, void>

export interface EffectMeta {
  label: string
  children: EffectMeta[]
}

interface EffectRunner<T> {
  epoch: T
  execute: () => any
  collect: (dispose: Disposable) => void
  getStack: () => string[]
}

export const enum FiberState {
  PENDING,
  LOADING,
  ACTIVE,
  FAILED,
  DISPOSED,
  UNLOADING,
  UPDATING,
}

interface QueuedUpdate extends PromiseWithResolvers<void> {
  config: any
}

function createUpdate(config: any): QueuedUpdate {
  const request = { ...Promise.withResolvers<void>(), config }
  // a caller that drops the result cannot turn it into an unhandled rejection,
  // while `await update()` still observes it
  request.promise.catch(() => {})
  return request
}

export class CordisError extends Error {
  constructor(public code: CordisError.Code, message?: string) {
    super(message ?? CordisError.Code[code])
  }
}

export namespace CordisError {
  export type Code = keyof typeof Code

  export const Code = {
    INACTIVE_EFFECT: 'cannot create effect on inactive context',
  } as const
}

const INACTIVE = '__INACTIVE__'

export namespace Fiber {
  export interface Options {
    getStack?: (this: void) => string[]
    config?: (this: Fiber, config: any, resolve: (config: any) => any) => any
    commit?: (this: Fiber, config: any) => void
    dispose?: (this: Fiber) => void
  }
}

export class Fiber {
  public uid: number | null
  public readonly ctx: Context
  public state = FiberState.PENDING
  public readonly dispose: () => Promise<void>
  public committed: Readonly<Dict<Impl>> | undefined
  public readonly provisions = new Set<Impl>()
  public inertia: Promise<void> | undefined

  private readonly _hooks: Dict<DisposableList<Function>> = Object.create(null)
  private readonly _disposables = new DisposableList<Disposable>()

  // Same as `this.ctx`, but with a more specific type.
  protected context: Context

  private _failure: { error: unknown } | undefined
  private _revision = 0
  private _runner: EffectRunner<string>
  private _store: Dict<Impl> = Object.create(null)
  private _release: (() => void) | undefined
  private _remove: (() => void) | undefined
  private _queuedUpdate: QueuedUpdate | undefined

  constructor(
    public parent: Context,
    public config: any,
    public inject: Dict<any>,
    public runtime: Component.Runtime | null,
    private readonly options: Fiber.Options = {},
  ) {
    const getStack = options.getStack ?? (() => [])
    const collect = (dispose: Disposable) => {
      this._disposables.push(dispose)
    }

    if (runtime) {
      this.uid = parent.registry.counter
      this.ctx = this.context = parent.extend({ fiber: this })

      this._runner = {
        epoch: INACTIVE,
        getStack,
        execute: function (this: Fiber) {
          const { callback } = this.runtime!
          const config = this._resolve(this.config)
          if (isConstructor(callback)) {
            // eslint-disable-next-line new-cap
            const instance = new callback(this.ctx, config)
            for (const hook of instance?.[symbols.initHooks] ?? []) {
              hook()
            }
            return instance?.[symbols.init]?.()
          } else {
            return callback(this.ctx, config)
          }
        },
        collect,
      }

      this.context.emit('internal/plugin', this)

      for (const name of Object.keys(this.inject)) {
        this._checkImpl(name)
      }

      this.dispose = parent.fiber.effect(() => {
        this._remove = runtime.fibers.push(this)
        try {
          this._refresh()
        } catch (error) {
          this.ctx.logger.error(formatError(error, this._runner.getStack))
          this._failure = { error }
        }
        return async () => {
          this.uid = null
          this._failure = undefined
          this.context.emit('internal/plugin', this)
          this.options.dispose?.call(this)
          const runtime = this.runtime!
          this._remove!()
          if (!runtime.fibers.length) {
            this.ctx.registry['_unregister'](runtime)
          }
          this._setEpoch(INACTIVE)
          // `inertia` never rejects: `_reload`, `_update` and `_unload` log
          // their own work errors. A rejection here would mean the logger
          // itself failed, so let it propagate.
          while (this.inertia) {
            await this.inertia
          }
          // `_setEpoch()` above returns early for a fiber that was not ACTIVE,
          // so the cached state is not refreshed. Re-derive it now that
          // `uid` is null; the empty callback falls through to `_getState()`.
          this._updateState(() => {})
        }
      }, 'ctx.use()')
    } else {
      this.uid = 0
      this.ctx = this.context = parent
      this.state = FiberState.ACTIVE
      this.committed = Object.create(null)
      this._runner = {
        epoch: '0',
        getStack,
        execute: () => {},
        collect,
      }
      this.dispose = async () => {
        this.restart()
        await this.settle()
      }
    }
  }

  /**
   * Stop disposing `dispose` with this fiber, so that the caller becomes
   * responsible for calling it.
   * @returns whether `dispose` was registered on this fiber
   */
  leak(dispose: Disposable) {
    return this.ctx.fiber._disposables.delete(dispose)
  }

  get name() {
    let fiber: Fiber = this
    do {
      if (fiber.runtime?.name) return fiber.runtime.name
      fiber = fiber.parent.fiber
    } while (fiber !== fiber.parent.fiber)
    return 'root'
  }

  assertActive() {
    if (this.uid !== null) return
    throw new CordisError('INACTIVE_EFFECT')
  }

  private _resolve(config: any) {
    const resolve = (config: any) => this.context.waterfall('internal/config', this, () => config)
    return this.options.config ? this.options.config.call(this, config, resolve) : resolve(config)
  }

  private _execute<T>(runner: EffectRunner<T>) {
    const oldEpoch = runner.epoch
    return composeError((info) => {
      const safeCollect = (dispose: void | Disposable) => {
        if (typeof dispose === 'function') {
          runner.collect(dispose)
        } else if (!isNullable(dispose)) {
          throw new TypeError('Invalid effect')
        }
      }
      const effect: Effect = runner.execute.call(this)
      if (typeof effect === 'function') {
        return runner.collect(effect)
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

  effect(execute: () => SyncEffect, label?: string): Disposable<Promise<void>>
  effect(execute: () => Effect, label?: string): AsyncDisposable<Promise<void>>
  effect(execute: () => Effect, label = 'anonymous'): any {
    this.assertActive()

    const disposables: Disposable[] = []
    const dispose = () => {
      let task!: void | Promise<void>
      for (const dispose of disposables.splice(0).reverse()) {
        if (task) {
          task = task.then(dispose)
        } else {
          const result = dispose()
          if (isObject(result) && 'then' in result) {
            task = result as any
          }
        }
      }
      return task
    }

    const meta: EffectMeta = { label, children: [] }
    const runner: EffectRunner<boolean> = {
      execute,
      epoch: true,
      collect: (dispose) => {
        disposables.push(dispose)
        this._disposables.delete(dispose)
        if (dispose[symbols.effect]) {
          meta.children.push(dispose[symbols.effect])
        }
      },
      getStack: buildStack(),
    }

    let task: void | Promise<void>
    try {
      task = this._execute(runner)
    } catch (reason) {
      dispose()
      throw reason
    }

    // prevent unhandled rejection — both from `task` itself and from the
    // disposer chain if it fails to settle cleanly.
    task?.catch(dispose).catch((error) => this.ctx.logger.error(error))

    const wrapper = defineProperty(() => {
      if (!runner.epoch) return
      runner.epoch = false
      return task ? task.then(dispose) : dispose()
    }, symbols.effect, meta) as AsyncDisposable

    const disposeAsync = () => {
      if (!runner.epoch) return
      runner.epoch = false
      return dispose()
    }
    wrapper.then = async (onFulfilled, onRejected) => {
      return Promise.resolve(task)
        .then(() => disposeAsync)
        .then(onFulfilled, onRejected)
    }
    disposables.push(this._disposables.push(wrapper))
    return wrapper
  }

  getEffects() {
    return [...this._disposables]
      .map<EffectMeta>(dispose => dispose[symbols.effect])
      .filter(Boolean)
  }

  /** Whether a fiber in the given state provides its services. */
  private static _isAvailable(state: FiberState) {
    return state === FiberState.ACTIVE || state === FiberState.UPDATING
  }

  private _getState() {
    if (this.uid === null) return FiberState.DISPOSED
    if (this._failure) return FiberState.FAILED
    if (this._runner.epoch !== INACTIVE) return FiberState.ACTIVE
    return FiberState.PENDING
  }

  private _updateState(callback: () => void | FiberState) {
    const oldState = this.state
    this.state = callback() ?? this._getState()
    if (oldState === this.state) return
    // FIXME internal/fiber-info
    // a listener cannot interrupt the transition that published the state
    try {
      this.context.emit('internal/status', this, oldState)
    } catch (error) {
      this.ctx.logger.error(error)
    }

    // only notify changes of availability
    if (Fiber._isAvailable(oldState) === Fiber._isAvailable(this.state)) return
    for (const impl of this.provisions) {
      if (this.ctx.reflect.store[impl.isolate] !== impl) continue
      this.ctx.isolate(impl.name, impl.isolate).reflect.notify([impl.name])
    }
  }

  private _checkImpl(name: string) {
    const impl = this.ctx.reflect._getImpl(name, true)
    if (!impl) return delete this._store[name]
    try {
      if (impl.check && !impl.check.call(getTraceable(this.ctx, impl.value))) {
        return delete this._store[name]
      }
    } catch (error) {
      impl.ctx.logger.error(error)
      return delete this._store[name]
    }
    this._store[name] = impl
  }

  private _replace(runtime: Component.Runtime, inject: Dict<any>) {
    if (runtime !== this.runtime) {
      this._remove!()
      this._remove = runtime.fibers.push(this)
      this.runtime = runtime
    }
    this.inject = inject
    this.context.emit('internal/replace', this)
    this._store = Object.create(null)
    for (const name of Object.keys(this.inject)) {
      this._checkImpl(name)
    }
    this._failure = undefined
    this._revision++
    this._refresh()
  }

  private _refresh() {
    if (this.uid === null) return
    let epoch = `${this._revision}`
    for (const name of Object.keys(this.inject)) {
      const impl = this._store[name]
      if (!impl) {
        epoch = INACTIVE
        break
      }
      epoch += ':' + impl.uid
    }
    this._setEpoch(epoch)
  }

  private _setEpoch(epoch: string) {
    const oldEpoch = this._runner.epoch
    if (epoch === oldEpoch) return
    // a failed fiber only recovers through update() or _replace(), which clear the failure
    if (this._failure) return
    this._runner.epoch = epoch
    if (this.inertia) return
    this._updateState(() => {
      if (epoch !== INACTIVE && oldEpoch === INACTIVE) {
        this.inertia = this._reload()
        return FiberState.LOADING
      } else {
        this.inertia = this._unload()
        return FiberState.UNLOADING
      }
    })
  }

  private async _reload() {
    this.committed = { ...this._store }
    for (const impl of Object.values(this.committed)) {
      if (impl.ctx.fiber === this) continue
      impl.dependents.add(this)
    }
    const oldEpoch = this._runner.epoch
    try {
      await Promise.resolve()
      if (this._runner.epoch === oldEpoch) {
        await this._execute(this._runner)
      }
    } catch (reason) {
      this.ctx.logger.error(formatError(reason, this._runner.getStack))
      // A superseded load still needs cleanup, but cannot fail the new target.
      if (this._runner.epoch === oldEpoch) {
        this._failure = { error: reason }
        this._runner.epoch = INACTIVE
      }
    }
    this._continue(oldEpoch)
  }

  /**
   * Called when a load or an update of the execution of `epoch` ends. The
   * execution is unloaded if it is no longer the target, and otherwise takes
   * the queued update, if any.
   */
  private _continue(epoch: string) {
    if (this._runner.epoch !== epoch) {
      this._updateState(() => {
        this.inertia = this._unload()
        return FiberState.UNLOADING
      })
      return
    }
    const request = this._queuedUpdate
    if (request) {
      this._queuedUpdate = undefined
      this._update(request, () => this._resolve(request.config))
    } else {
      this._updateState(() => {
        this.inertia = undefined
      })
    }
  }

  private _update(request: QueuedUpdate, resolve: () => any) {
    this.config = request.config
    const epoch = this._runner.epoch
    const phase = Promise.withResolvers<void>()
    // set before the listeners run, so that a reentrant call sees the phase
    this._updateState(() => {
      this.inertia = phase.promise
      return FiberState.UPDATING
    })
    let task: Promise<void>
    try {
      const config = resolve()
      // the default tail restarts the execution, which is then unloaded after the chain
      task = Promise.resolve(this.context.waterfall(this, 'internal/update', config, () => this._bump()))
    } catch (error) {
      task = Promise.reject(error)
    }
    task.then(() => {
      request.resolve()
      this._continue(epoch)
    }, (reason) => {
      this.ctx.logger.error(formatError(reason, this._runner.getStack))
      // a failure after the execution is superseded cannot fail the new target
      if (this._runner.epoch === epoch) {
        this._failure = { error: reason }
        this._runner.epoch = INACTIVE
      }
      request.reject(reason)
      this._continue(epoch)
    }).catch((error) => {
      // keep `inertia` from rejecting
      this.ctx.logger.error(error)
    }).finally(phase.resolve)
    return request.promise
  }

  private async _unload() {
    // Dependents are notified when this fiber leaves ACTIVE, but may still
    // access its services during their own teardown, so the effects of this
    // fiber are only disposed after every dependent has unloaded.
    while ([...this.provisions].some(impl => impl.dependents.size)) {
      await new Promise<void>((resolve) => this._release = resolve)
    }
    this._release = undefined
    // Disposers are started in the reverse order of registration and run
    // concurrently; the order does not make one teardown wait for another.
    // Effects that depend on one another use an effect iterator or a service.
    await Promise.all(this._disposables.clear().reverse().map(async (dispose) => {
      try {
        await composeError(async (info) => {
          await Promise.resolve()
          info.error = new Error()
          await dispose()
        }, this._runner.getStack)
      } catch (reason) {
        this.ctx.logger.error(formatError(reason, this._runner.getStack))
      }
    }))
    // release the providers waiting for this fiber to unload
    for (const impl of Object.values(this.committed ?? {})) {
      if (!impl.dependents.delete(this) || impl.dependents.size) continue
      impl.release?.()
      impl.ctx.fiber._release?.()
    }
    this.committed = undefined
    const active = this._runner.epoch !== INACTIVE
    const request = this._queuedUpdate
    if (request) {
      this._queuedUpdate = undefined
      this.config = request.config
    }
    if (active) {
      // the queued config goes to the new load, before its result exists
      request?.resolve()
      this._updateState(() => {
        this.inertia = this._reload()
        return FiberState.LOADING
      })
      return
    }
    // settle on the stable state first, then dispatch the queued config
    this._updateState(() => {
      this.inertia = undefined
    })
    if (request) this._dispatch(request)
  }

  async settle() {
    while (this.inertia) {
      await this.inertia
    }
    if (this._failure) throw this._failure.error
    return this
  }

  /** @deprecated Use `fiber.settle()` instead. */
  await() {
    return this.settle()
  }

  private _bump() {
    this._revision++
    this._refresh()
  }

  restart() {
    const fiber = this.ctx.fiber
    fiber.assertActive()
    fiber._bump()
  }

  /**
   * Dispatch a request against a fiber that has no work in flight. The fiber
   * only stores the config, unless a recorded failure makes it load again.
   */
  private _dispatch(request: QueuedUpdate) {
    this.config = request.config
    if (this.uid !== null && this._failure) {
      this._failure = undefined
      this._bump()
      // `_bump()` publishes the load it starts; without a target the fiber
      // leaves FAILED for PENDING here
      if (!this.inertia) this._updateState(() => {})
    }
    request.resolve()
  }

  update(config: any, noSave = false): Promise<void> {
    const fiber = this.ctx.fiber
    if (fiber.uid === null && !fiber.inertia) {
      // a disposed fiber only keeps the config
      fiber.config = config
      return Promise.resolve()
    }
    if (fiber.uid !== null) {
      const loaded = fiber._runner.epoch !== INACTIVE
      const resolved = loaded ? fiber._resolve(config) : undefined
      if (!noSave) fiber.options.commit?.call(fiber, config)
      if (!fiber.inertia) {
        if (fiber.state === FiberState.ACTIVE) {
          return fiber._update(createUpdate(config), () => resolved)
        }
        const request = createUpdate(config)
        fiber._dispatch(request)
        return request.promise
      }
    }
    // a phase is running: keep one request, superseding the previous one
    const previous = fiber._queuedUpdate
    const request = fiber._queuedUpdate = createUpdate(config)
    previous?.resolve()
    return request.promise
  }
}
