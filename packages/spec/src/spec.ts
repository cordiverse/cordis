import { Component, composeError, Context, CordisError, Fiber, FiberState, Inject, ValidationError } from 'cordis'
import type {} from '@cordisjs/fs'
import type { StandardSchemaV1 } from '@standard-schema/spec'
import { deepEqual, Dict } from 'cosmokit'
import { evaluate, formatIssues, formatLocation, interpolate, isJsExpr, JsExpr, relocate, SourceLocation, swap } from './expression.ts'
import { importModule, ModuleNotFoundError, unwrapExports } from './import.ts'

declare module 'cordis' {
  interface Context {
    [Spec.key]?: Spec
  }
}

/** The declaration of a component. */
export interface SpecOptions {
  name: string
  config?: any
  disabled?: boolean | JsExpr | null
  intercept?: Dict | null
}

/** The config of `Spec`. */
export interface SpecConfig extends SpecOptions {
  /** Host context whose `std:fs` resolves relative `name` values and whose `logger` reports errors. */
  ctx?: Context
  /** Locate a value (or an offset inside a JS expression) in the source declaration. */
  getLocation?(path: PropertyKey[], offset?: number): SourceLocation | undefined
  /** Report a lifecycle step of the inner fiber. */
  report?(type: 'apply' | 'reload' | 'unload', fiber: Fiber): void
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function validateSpecOptions(value: unknown): StandardSchemaV1.Issue[] {
  if (!isObject(value)) return [{ message: 'spec must be an object', path: [] }]
  const issues: StandardSchemaV1.Issue[] = []
  const check = (key: string, expected: string, valid: (val: any) => boolean, required = false) => {
    const field = value[key]
    if (field === undefined || field === null) {
      if (required) issues.push({ message: `${key} is required`, path: [key] })
    } else if (!valid(field)) {
      issues.push({ message: `${key} must be ${expected}`, path: [key] })
    }
  }
  check('name', 'a string', val => typeof val === 'string', true)
  check('disabled', 'a boolean', val => typeof val === 'boolean' || isJsExpr(val))
  check('intercept', 'an object', isObject)
  return issues
}

export function validateSpecConfig(value: unknown): StandardSchemaV1.Issue[] {
  const issues = validateSpecOptions(value)
  if (!isObject(value)) return issues
  if (value.ctx !== undefined && !Context.is(value.ctx)) {
    issues.push({ message: 'ctx must be a Context', path: ['ctx'] })
  }
  if (value.getLocation !== undefined && typeof value.getLocation !== 'function') {
    issues.push({ message: 'getLocation must be a function', path: ['getLocation'] })
  }
  if (value.report !== undefined && typeof value.report !== 'function') {
    issues.push({ message: 'report must be a function', path: ['report'] })
  }
  return issues
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return !!value && (typeof value === 'object' || typeof value === 'function') && typeof (value as PromiseLike<unknown>).then === 'function'
}

/**
 * Realizes the declaration of a component within the lifecycle of its spec fiber,
 * and exposes `update()` and `settle()` for reconciling and awaiting the inner fiber.
 */
export class Spec {
  static readonly key: unique symbol = Symbol.for('cordis.spec')
  static inject: Inject = ['std:fs']

  static Config: StandardSchemaV1<SpecConfig> = {
    '~standard': {
      version: 1,
      vendor: 'cordis',
      validate(value) {
        const issues = validateSpecConfig(value)
        return issues.length ? { issues } : { value: value as SpecConfig }
      },
    },
  }

  /** The fiber of the instantiated component. */
  public innerFiber?: Fiber

  private _disabled?: boolean
  private _intercept?: Dict
  private _moduleKey?: [name: string, baseUrl: string | undefined]
  private _importTask?: PromiseWithResolvers<void>
  private _unloadTask?: Promise<Fiber>

  constructor(public ctx: Context, public config: SpecConfig) {
    ctx[Spec.key] = this

    ctx.effect(() => () => {
      if (this.ctx[Spec.key] === this) delete this.ctx[Spec.key]
      this._disabled = undefined
      this._intercept = undefined
      this._stop()
      return this._unloadTask
    }, 'spec')

    ctx.on('internal/update', (next: SpecConfig) => {
      this._reconcile(next)
    })

    this._reconcile(config, true)
  }

  /** Whether the component is currently disabled (by `disabled` or a failed `intercept`). */
  get disabled() {
    return this._disabled !== false || !this._intercept
  }

  /** Evaluate an expression in the evaluation context of this spec. */
  evaluate(expr: string) {
    return evaluate(this.ctx, expr)
  }

  /** Update the declaration through the spec fiber, preserving host options. */
  update(options: SpecOptions, noCommit = false): Promise<void> {
    if (this.ctx[Spec.key] !== this) {
      return Promise.reject(new CordisError('INACTIVE_EFFECT'))
    }
    const next = isObject(options) ? { ...options } as SpecConfig : options
    if (isObject(next)) {
      const current = this.ctx.fiber.config as SpecConfig
      if (current.ctx !== undefined) next.ctx = current.ctx
      if (current.getLocation !== undefined) next.getLocation = current.getLocation
      if (current.report !== undefined) next.report = current.report
    }
    return this.ctx.fiber.update(next, noCommit)
  }

  private get _host() {
    return this.config.ctx ?? this.ctx
  }

  private _baseUrl() {
    return this._host.std.fs?.baseUrl?.href
  }

  private _traceValidation(error: ValidationError) {
    const getLocation = this.config.getLocation
    const frames = this.ctx.fiber.options.getStack?.()
    if (!getLocation || !frames?.length) return
    const issues = error.issues.map(({ message, path }) => ({ message, path: ValidationError.normalizePath(path) }))
    relocate(error, formatIssues('invalid config', issues, path => getLocation(['config', ...path])), frames)
  }

  private _traceImport(error: ModuleNotFoundError) {
    const location = this.config.getLocation?.(['name'])
    if (!location) return
    const [first, ...hints] = error.message.split('\n')
    relocate(error, [`${first} (at name, ${formatLocation(location)})`, ...hints].join('\n'), this.ctx.fiber.options.getStack?.() ?? [])
  }

  private _report(type: 'apply' | 'reload' | 'unload', fiber: Fiber) {
    const report = this.config.report
    if (!report) return
    try {
      const result: unknown = report(type, fiber)
      if (isThenable(result)) Promise.resolve(result).catch(error => this._host.logger.error(error))
    } catch (error) {
      this._host.logger.error(error)
    }
  }

  private _commit(config: SpecConfig) {
    const commit = this.ctx.fiber.options.commit
    if (!commit) return
    try {
      const result: unknown = commit.call(this.ctx.fiber, config)
      if (isThenable(result)) Promise.resolve(result).catch(error => this._host.logger.error(error))
    } catch (error) {
      this._host.logger.error(error)
    }
  }

  private _resolveDisabled(disabled: SpecOptions['disabled']) {
    const { getStack } = this.ctx.fiber.options
    try {
      this._disabled = !!composeError(
        () => interpolate(this.ctx, disabled, ['disabled'], this.config.getLocation, getStack),
        getStack,
      )
    } catch (error) {
      this._host.logger.error(error)
      this._disabled = true
    }
  }

  private _applyIntercept(intercept: SpecOptions['intercept']) {
    const { getStack } = this.ctx.fiber.options
    try {
      const value = composeError(
        () => interpolate(this.ctx, intercept, ['intercept'], this.config.getLocation, getStack),
        getStack,
      )
      const target = this._intercept ?? Object.create(this.ctx[Context.intercept])
      Object.setPrototypeOf(target, this.ctx[Context.intercept])
      swap(target, value)
      this._intercept = target
      return true
    } catch (error) {
      this._host.logger.error(error)
      return false
    }
  }

  private _stop() {
    this._importTask?.resolve()
    this._importTask = undefined
    this._moduleKey = undefined
    const fiber = this.innerFiber
    if (!fiber) return
    this.innerFiber = undefined
    fiber.dispose()
    const next = fiber.settle().finally(() => {
      if (this._unloadTask === next) this._unloadTask = undefined
    })
    this._unloadTask = next
  }

  private _import(name: string, baseUrl: string | undefined) {
    const task = Promise.withResolvers<void>()
    this._importTask = task
    const getStack = this.ctx.fiber.options.getStack
    ;(async () => {
      try {
        const [exports] = await Promise.all([
          importModule(name, baseUrl, getStack),
          this._unloadTask,
        ])
        if (this._importTask !== task || this.ctx.fiber.uid === null || this.ctx.fiber.state === FiberState.UNLOADING) return
        this._start(unwrapExports(exports))
      } catch (error) {
        if (this._importTask !== task || this.ctx.fiber.uid === null || this.ctx.fiber.state === FiberState.UNLOADING) return
        this._moduleKey = undefined
        if (error instanceof ModuleNotFoundError) this._traceImport(error)
        this._host.logger.error(error)
      } finally {
        if (this._importTask === task) this._importTask = undefined
        task.resolve()
      }
    })()
  }

  private _start(component: Component) {
    const spec = this
    const specCtx = this.ctx
    const innerCtx = specCtx.extend({ [Context.intercept]: this._intercept })
    this.innerFiber = innerCtx.registry.use(component, this.config.config, {
      getStack: specCtx.fiber.options.getStack,
      config(config, resolve) {
        const isDeclared = Object.is(config, spec.config.config)
        const getLocation = isDeclared ? spec.config.getLocation : undefined
        try {
          return resolve(interpolate(specCtx, config, ['config'], getLocation, specCtx.fiber.options.getStack))
        } catch (error) {
          if (isDeclared && ValidationError.is(error)) spec._traceValidation(error)
          throw error
        }
      },
      commit(config) {
        if (
          spec.innerFiber !== this
          || spec.ctx.fiber.uid === null
          || spec.ctx.fiber.state === FiberState.UNLOADING
        ) return
        const unparse = this.runtime?.Config?.['simplify']
        const simplified = unparse ? unparse(config) : config
        spec.config = { ...spec.config, config: simplified }
        const raw = spec.ctx.fiber.config
        const next = isObject(raw) ? { ...raw, config: simplified } : spec.config
        spec.ctx.fiber.config = next
        spec._commit(next as SpecConfig)
      },
      dispose() {
        spec._report('unload', this)

        // case 1: the fiber is detached by `_stop()`, e.g. when the spec is disabled
        if (spec.innerFiber !== this) return

        // the fiber is no longer a disposable of the spec fiber, so record its unload
        spec._stop()

        // case 2: the spec fiber is disposed during a load or an update
        if (spec.ctx.fiber.uid === null) return

        // case 3: the spec fiber is unloading, e.g. on a dependency loss
        if (spec.ctx.fiber.state === FiberState.UNLOADING) return

        // otherwise, the component disposes itself: disable the declaration
        spec._disabled = true
        spec._intercept = undefined
        spec.config = { ...spec.config, disabled: true }
        const raw = spec.ctx.fiber.config
        const next = isObject(raw) ? { ...raw, disabled: true } : spec.config
        spec.ctx.fiber.config = next
        spec._commit(next as SpecConfig)
      },
    }).ctx.fiber
    this._report('apply', this.innerFiber)
  }

  private _reconcile(next: SpecConfig, initial = false) {
    const legacy = this.config
    this.config = next

    // step 1: evaluate disabled and intercept
    if (initial || !deepEqual(next.disabled, legacy.disabled) || this._disabled === undefined) {
      this._resolveDisabled(next.disabled)
    }
    if (this._disabled) {
      this._intercept = undefined
      this._stop()
      return
    }
    if (initial || !deepEqual(next.intercept, legacy.intercept) || !this._intercept) {
      if (!this._applyIntercept(next.intercept)) {
        this._intercept = undefined
        this._stop()
        return
      }
    }

    // step 2: check module key and import if needed
    const baseUrl = this._baseUrl()
    const sameKey = !!(
      this._moduleKey
      && (this._importTask || this.innerFiber?.uid)
      && this._moduleKey[0] === next.name
      && this._moduleKey[1] === baseUrl
    )
    if (!sameKey) {
      this._stop()
      this._moduleKey = [next.name, baseUrl]
      this._import(next.name, baseUrl)
      return
    }
    if (this._importTask) return

    // step 3: update live inner fiber
    const fiber = this.innerFiber!
    if (deepEqual(next.config, legacy.config)) return
    this._report('reload', fiber)
    fiber.update(next.config, true).catch((error) => {
      if (!(error instanceof CordisError && error.code === 'UPDATE_SUPERSEDED')) {
        this._host.logger.error(error)
      }
    })
  }

  /** Wait until all pending work of this spec and its inner fiber have settled. */
  async settle(): Promise<void> {
    while (true) {
      if (this.ctx.fiber.inertia) {
        await this.ctx.fiber.inertia
        continue
      }
      if (this._importTask) {
        await this._importTask.promise
        continue
      }
      if (this._unloadTask) {
        await this._unloadTask
        continue
      }
      if (this.innerFiber?.inertia) {
        await this.innerFiber.inertia
        continue
      }
      break
    }
    await this.ctx.fiber.settle()
    await this.innerFiber?.settle()
  }
}
