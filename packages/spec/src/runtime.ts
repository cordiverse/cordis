import { Component, Context, Fiber, FiberError, FiberState, UpdateSupersededError, ValidationError } from 'cordis'
import { deepEqual, Dict, isNullable, noop } from 'cosmokit'
import { enhanceStack, formatIssues, formatLocation, interpolate, swap } from './expression.ts'
import { importModule, ModuleNotFoundError, unwrapExports } from './import.ts'
import { Spec, SpecConfig, SpecHost } from './index.ts'

export function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

// Give each submission its own identity without copying nested raw values.
function cloneConfig(value: unknown): object {
  if (Array.isArray(value)) return value.slice()
  if (isObject(value)) return { ...value }
  return { __rawValue: value }
}

// A disposed fiber can still be live, but its declaration no longer accepts changes.
function canUpdate(fiber: Fiber) {
  return fiber.isLive && !fiber.isDisposed
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return !!value && (typeof value === 'object' || typeof value === 'function') && typeof (value as PromiseLike<unknown>).then === 'function'
}

/** Call a method of `host`, logging a thrown error or a rejection without waiting for it. */
export function callHost<A extends any[]>(host: SpecHost, method: ((this: SpecHost, ...args: A) => unknown) | undefined, ...args: A) {
  try {
    const result = method?.apply(host, args)
    if (isThenable(result)) Promise.resolve(result).catch(error => host.ctx.get('std:logger')?.error(error))
  } catch (error) {
    host.ctx.get('std:logger')?.error(error)
  }
}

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
  // Only the latest configuration uses the current declaration's source location.
  private _latestConfig: unknown
  // An earlier declaration may still win if a later update fails validation.
  private _pendingConfigs = new Set<object>()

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

    // step 3: update the inner fiber
    if (deepEqual(next.config, prev.config)) return
    this._report('reload', fiber!)
    const config = this._latestConfig = cloneConfig(next.config)
    this._pendingConfigs.add(config)
    fiber!.update(config, { getStack: this.spec['_getStack'] }).catch((error) => {
      this._pendingConfigs.delete(config)
      if (UpdateSupersededError.is(error) || FiberError.is(error)) return
      this.spec.host.ctx.get('std:logger')?.error(error)
    })
  }

  dispose() {
    const spec = this.spec
    if (spec['_runtime'] === this) {
      this._stop()
      spec['_runtime'] = undefined
    }
    const fiber = spec['_innerFiber']
    if (!fiber?.isDisposed || fiber.parent.fiber !== this.ctx.fiber) return
    return fiber.settle().then(noop)
  }

  private _getFiber() {
    const fiber = this.spec['_innerFiber']
    if (fiber && !fiber.isDisposed) return fiber
  }

  private _traceValidation(error: ValidationError) {
    enhanceStack(error, this.spec['_getStack'], () => {
      const issues = error.issues.map(({ message, path }) => ({ message, path: ValidationError.normalizePath(path) }))
      error.message = formatIssues('invalid config', issues, path => this.spec['_locate']?.(['config', ...path]))
      return [error.toString()]
    })
  }

  private _traceImport(error: unknown) {
    enhanceStack(error, this.spec['_getStack'], (stack) => {
      const location = this.spec['_locate']?.(['name'])
      if (error instanceof ModuleNotFoundError) {
        if (location) {
          const [first, ...hints] = error.message.split('\n')
          error.message = [`${first} (at name, ${formatLocation(location)})`, ...hints].join('\n')
        }
        return [error.toString()]
      }
      return location ? [stack, `    at name (${formatLocation(location)})`] : [stack]
    })
  }

  private _report(type: 'apply' | 'reload' | 'unload', fiber: Fiber) {
    callHost(this.spec.host, this.spec.host.report, type, fiber, this.spec)
  }

  private _commit(patch: Partial<SpecConfig>) {
    this.config = { ...this.config, ...patch }
    this._latestConfig = this.config.config
    const spec = this.spec
    const fiber = spec.ctx.fiber
    if (!canUpdate(fiber)) return
    Object.assign(spec.config, patch)
    const raw = fiber.config
    const next = isObject(raw) ? { ...raw, ...patch } : { ...spec.config }
    fiber.config = next
    callHost(spec.host, spec.host.commit, spec, patch)
    return fiber.options.commit?.call(fiber, next)
  }

  _pending() {
    return this._importTask?.promise ?? this._getFiber()?.inertia
  }

  private _fail(error: unknown) {
    this.spec.host.ctx.get('std:logger')?.error(error)
    this._failure = { error }
  }

  private _resolveDisabled(disabled: SpecConfig['disabled']) {
    const spec = this.spec
    try {
      this._disabled = !!interpolate(this.ctx, disabled, ['disabled'], spec['_locate'], spec['_getStack'])
    } catch (error) {
      this._fail(error)
      this._disabled = undefined
    }
  }

  private _resolveIntercept(intercept: SpecConfig['intercept']) {
    const spec = this.spec
    try {
      const value = interpolate(this.ctx, intercept, ['intercept'], spec['_locate'], spec['_getStack'])
      const target = this._intercept ?? Object.create(this.ctx[Context.intercept])
      Object.setPrototypeOf(target, this.ctx[Context.intercept])
      if (!isNullable(value) && !isObject(value)) {
        throw spec['_fieldError'](new TypeError('intercept must evaluate to an object'), 'intercept')
      }
      swap(target, value)
      this._intercept = target
    } catch (error) {
      this._fail(error)
      this._intercept = undefined
    }
  }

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
    const cancelled = () => this._importTask !== task || !canUpdate(spec.ctx.fiber) || !canUpdate(this.ctx.fiber)
    ;(async () => {
      try {
        const [exports] = await Promise.all([
          importModule(name, spec['_baseUrl']),
          // the previous inner fiber, if any, is unloading
          spec['_innerFiber']?.settle(),
        ])
        if (cancelled()) return
        const component = unwrapExports(exports)
        await this._waitForDisposingProviders(component)
        if (cancelled()) return
        this._start(component)
      } catch (error) {
        if (cancelled()) return
        this._traceImport(error)
        this._fail(error)
      } finally {
        if (this._importTask === task) this._importTask = undefined
        task.resolve()
      }
    })()
  }

  /** Wait until declarations that provide the same services have finished disposing. */
  private async _waitForDisposingProviders(component: Component) {
    const provide = (component as Component.Base).provide
    const names = typeof provide === 'string' ? [provide] : provide
    if (!names?.length) return
    const services = this.ctx[Context.services]
    const isolate = this.ctx[Context.isolate]
    while (true) {
      const tasks: Promise<unknown>[] = []
      for (const name of names) {
        const key = isolate[name]
        if (!key) continue
        const fiber = services.store[key]?.ctx.fiber
        if (fiber?.isDisposed && fiber.state !== FiberState.DISPOSED) tasks.push(fiber.settle())
      }
      if (!tasks.length) return
      await Promise.all(tasks)
    }
  }

  private _start(component: Component) {
    const self = this
    const spec = this.spec
    const evalCtx = this.ctx
    const innerCtx = evalCtx.extend({ [Context.intercept]: this._intercept })
    this._latestConfig = this.config.config
    const fiber = spec['_innerFiber'] = innerCtx[Context.components].use(component, this._latestConfig, {
      getStack: spec['_getStack'],
      config(config, validate) {
        const isDeclared = Object.is(config, self._latestConfig)
        const locate = isDeclared ? spec['_locate'] : undefined
        const interpolated = interpolate(evalCtx, config, ['config'], locate, spec['_getStack'])

        const onValidationError = (error: unknown) => {
          if (isDeclared && Object.is(config, self._latestConfig) && ValidationError.is(error)) {
            self._traceValidation(error)
          }
          throw error
        }

        try {
          const value = validate(interpolated)
          return isThenable(value) ? Promise.resolve(value).catch(onValidationError) : value
        } catch (error) {
          onValidationError(error)
        }
      },
      commit(config) {
        if (self._pendingConfigs.delete(config)) return
        if (spec['_innerFiber'] !== this || this.isDisposed || !canUpdate(this.parent.fiber)) return
        const schema = this.runtime?.schema
        const simplified = typeof schema?.['simplify'] === 'function' ? schema['simplify'](config) : config
        return self._commit({ config: simplified })
      },
      dispose() {
        self._report('unload', this)

        // the fiber stays in `spec._innerFiber` until it settles
        this.settle().then(() => {
          if (spec['_innerFiber'] === this) spec['_innerFiber'] = undefined
        })

        // case 1: the fiber is detached by `_stop()`, e.g. when the declaration is disabled
        if (this[kDetached]) return

        // case 2: the parent fiber is disposed or unloading after a dependency loss
        if (!canUpdate(this.parent.fiber)) return

        // otherwise, the component disposes itself: disable the declaration
        self._disabled = true
        self._intercept = undefined
        return self._commit({ disabled: true })
      },
    })
    this._report('apply', fiber)
  }
}
