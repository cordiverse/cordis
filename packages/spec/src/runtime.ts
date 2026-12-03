import { Component, composeError, Context, CordisError, Fiber, FiberState, ValidationError } from 'cordis'
import { deepEqual, Dict, isNullable, noop } from 'cosmokit'
import { formatIssues, formatLocation, interpolate, relocate, swap } from './expression.ts'
import { importModule, ModuleNotFoundError, unwrapExports } from './import.ts'
import { Spec, SpecConfig } from './index.ts'

export function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return !!value && (typeof value === 'object' || typeof value === 'function') && typeof (value as PromiseLike<unknown>).then === 'function'
}

/** Whether `fiber` is being disposed (`uid` is null) or is unloading on a dependency loss. */
function isLeaving(fiber: Fiber) {
  return fiber.uid === null || fiber.state === FiberState.UNLOADING
}

/** Marks an inner fiber detached by `SpecRuntime._stop()`, as opposed to one disposed by its parent or by itself. */
const kDetached: unique symbol = Symbol('cordis.spec.detached')

declare module 'cordis' {
  interface Fiber {
    [kDetached]?: true
  }
}

/**
 * Realizes `disabled`, `intercept`, `name` and `config` of a declaration in
 * its evaluation context. It registers itself as `spec._runtime`, and reads the
 * latest declaration from `spec.config` on construction.
 */
export class SpecRuntime {
  public spec: Spec
  public config: SpecConfig

  private _disabled?: boolean
  private _intercept?: Dict
  private _importTask?: PromiseWithResolvers<void>
  private _failure?: { error: unknown }

  constructor(public ctx: Context) {
    this.spec = ctx[Spec.key]!
    this.config = this.spec.config
    this.spec['_runtime'] = this
    this.update(this.config)
  }

  update(next: SpecConfig) {
    const prev = this.config
    this.config = next
    this._failure = undefined

    // step 1: evaluate disabled and intercept
    if (!deepEqual(next.disabled, prev.disabled) || this._disabled === undefined) {
      this._resolveDisabled(next.disabled)
    }
    if (this._disabled !== false) {
      this._intercept = undefined
      this._stop()
      return
    }
    if (!deepEqual(next.intercept, prev.intercept) || !this._intercept) {
      this._resolveIntercept(next.intercept)
    }
    if (!this._intercept) {
      this._stop()
      return
    }

    // step 2: import the component
    const fiber = this._getFiber()
    if (next.name !== prev.name || !(this._importTask || fiber)) {
      this._stop()
      this._import(next.name)
      return
    }
    if (this._importTask) return

    // step 3: update live inner fiber
    if (deepEqual(next.config, prev.config)) return
    this._report('reload', fiber!)
    fiber!.update(next.config, true).catch((error) => {
      if (!(error instanceof CordisError && error.code === 'UPDATE_SUPERSEDED')) {
        this.spec.host.ctx.logger.error(error)
      }
    })
  }

  /**
   * Release this instance. Returns the unload of the detached inner fiber
   * that lives on the fiber of `ctx`, which the outer fiber waits for, since
   * the inner fiber may access services through it during its teardown.
   */
  dispose() {
    const spec = this.spec
    if (spec['_runtime'] === this) {
      this._stop()
      spec['_runtime'] = undefined
    }
    const fiber = spec['_innerFiber']
    if (!fiber || fiber.uid !== null || fiber.parent.fiber !== this.ctx.fiber) return
    return fiber.settle().then(noop, noop)
  }

  /** The live inner fiber, which belongs to this instance while it is `spec._runtime`. */
  private _getFiber() {
    const fiber = this.spec['_innerFiber']
    if (fiber?.uid !== null) return fiber
  }

  private _traceValidation(error: ValidationError) {
    const locate = this.spec['_locate']
    const frames = this.spec['_getStack']()
    if (!locate || !frames.length) return
    const issues = error.issues.map(({ message, path }) => ({ message, path: ValidationError.normalizePath(path) }))
    relocate(error, formatIssues('invalid config', issues, path => locate(['config', ...path])), frames)
  }

  private _traceImport(error: ModuleNotFoundError) {
    const location = this.spec['_locate']?.(['name'])
    if (!location) return
    const [first, ...hints] = error.message.split('\n')
    relocate(error, [`${first} (at name, ${formatLocation(location)})`, ...hints].join('\n'), this.spec['_getStack']())
  }

  private _report(type: 'apply' | 'reload' | 'unload', fiber: Fiber) {
    const { host } = this.spec
    if (!host.report) return
    try {
      const result: unknown = host.report(type, fiber, this.spec)
      if (isThenable(result)) Promise.resolve(result).catch(error => host.ctx.logger.error(error))
    } catch (error) {
      host.ctx.logger.error(error)
    }
  }

  /** Write back a change made by the component, unless the spec fiber is leaving. */
  private _commit(patch: Partial<SpecConfig>) {
    this.config = { ...this.config, ...patch }
    const spec = this.spec
    const fiber = spec.ctx.fiber
    if (isLeaving(fiber)) return
    spec.config = { ...spec.config, ...patch }
    const raw = fiber.config
    const next = isObject(raw) ? { ...raw, ...patch } : spec.config
    fiber.config = next
    const result = fiber.options.commit?.call(fiber, next)
    spec.host.commit?.(spec, patch)
    return result
  }

  private _pending() {
    return this._importTask?.promise ?? this._getFiber()?.inertia
  }

  private _fail(error: unknown) {
    this.spec.host.ctx.logger.error(error)
    this._failure = { error }
  }

  private _resolveDisabled(disabled: SpecConfig['disabled']) {
    const spec = this.spec
    try {
      this._disabled = !!composeError(
        () => interpolate(this.ctx, disabled, ['disabled'], spec['_locate'], spec['_getStack']),
        spec['_getStack'],
      )
    } catch (error) {
      this._fail(error)
      this._disabled = undefined
    }
  }

  private _resolveIntercept(intercept: SpecConfig['intercept']) {
    const spec = this.spec
    try {
      const value = composeError(
        () => interpolate(this.ctx, intercept, ['intercept'], spec['_locate'], spec['_getStack']),
        spec['_getStack'],
      )
      const target = this._intercept ?? Object.create(this.ctx[Context.intercept])
      Object.setPrototypeOf(target, this.ctx[Context.intercept])
      if (!isNullable(value) && !isObject(value)) {
        throw new TypeError('intercept must evaluate to an object')
      }
      swap(target, value)
      this._intercept = target
    } catch (error) {
      this._fail(error)
      this._intercept = undefined
    }
  }

  /** Cancel the import and detach the live inner fiber. Called only while this instance is `spec._runtime`. */
  private _stop() {
    this._importTask?.resolve()
    this._importTask = undefined
    const fiber = this._getFiber()
    if (!fiber) return
    fiber[kDetached] = true
    fiber.dispose()
  }

  private _import(name: string) {
    const spec = this.spec
    const task = Promise.withResolvers<void>()
    this._importTask = task
    const cancelled = () => this._importTask !== task || isLeaving(spec.ctx.fiber) || isLeaving(this.ctx.fiber)
    ;(async () => {
      try {
        const [exports] = await Promise.all([
          importModule(name, spec['_baseUrl'], spec['_getStack']),
          // the previous inner fiber, if any, is unloading
          spec['_innerFiber']?.settle().catch(noop),
        ])
        if (cancelled()) return
        this._start(unwrapExports(exports))
      } catch (error) {
        if (cancelled()) return
        if (error instanceof ModuleNotFoundError) this._traceImport(error)
        this._fail(error)
      } finally {
        if (this._importTask === task) this._importTask = undefined
        task.resolve()
      }
    })()
  }

  private _start(component: Component) {
    const self = this
    const spec = this.spec
    const evalCtx = this.ctx
    const innerCtx = evalCtx.extend({ [Context.intercept]: this._intercept })
    const fiber = spec['_innerFiber'] = innerCtx.registry.use(component, this.config.config, {
      getStack: spec['_getStack'],
      config(config, resolve) {
        const isDeclared = Object.is(config, self.config.config)
        const locate = isDeclared ? spec['_locate'] : undefined
        try {
          return resolve(interpolate(evalCtx, config, ['config'], locate, spec['_getStack']))
        } catch (error) {
          if (isDeclared && ValidationError.is(error)) self._traceValidation(error)
          throw error
        }
      },
      commit(config) {
        if (spec['_innerFiber'] !== this || this.uid === null || isLeaving(this.parent.fiber)) return
        const unparse = this.runtime?.Config?.['simplify']
        const simplified = unparse ? unparse(config) : config
        return self._commit({ config: simplified })
      },
      dispose() {
        self._report('unload', this)

        // the fiber stays in `spec._innerFiber` until it settles
        this.settle().catch(noop).then(() => {
          if (spec['_innerFiber'] === this) spec['_innerFiber'] = undefined
        })

        // case 1: the fiber is detached by `_stop()`, e.g. when the declaration is disabled
        if (this[kDetached]) return

        // case 2: the parent fiber is disposed, or unloads on a dependency loss
        if (isLeaving(this.parent.fiber)) return

        // otherwise, the component disposes itself: disable the declaration
        self._disabled = true
        self._intercept = undefined
        return self._commit({ disabled: true })
      },
    }).ctx.fiber
    this._report('apply', fiber)
  }
}
