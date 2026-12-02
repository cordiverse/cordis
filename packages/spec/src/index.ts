import { Component, composeError, Context, CordisError, Fiber, FiberState, ValidationError } from 'cordis'
import type {} from '@cordisjs/fs'
import type { StandardSchemaV1 } from '@standard-schema/spec'
import { deepEqual, Dict } from 'cosmokit'
import { evaluate, formatIssues, formatLocation, interpolate, isJsExpr, JsExpr, relocate, SourceLocation, swap } from './expression.ts'
import { importModule, ModuleNotFoundError, unwrapExports } from './import.ts'

export * from './expression.ts'

declare module 'cordis' {
  interface Context {
    [Spec.key]?: Spec
    [Spec.hostKey]?: SpecHost
  }
}

/** The declaration of a component. */
export interface SpecConfig {
  name: string
  config?: any
  disabled?: boolean | JsExpr | null
  intercept?: Dict | null
}

/** The capabilities that a container provides to the specs within its context through `ctx[Spec.hostKey]`. */
export interface SpecHost {
  /** Host context whose `std:fs` resolves relative `name` values and whose `logger` reports errors. */
  ctx: Context
  /** Locate a value (or an offset inside a JS expression) of the declaration of `spec` in its source. */
  locate?(spec: Spec, path: PropertyKey[], offset?: number): SourceLocation | undefined
  /** Report a lifecycle step of the inner fiber of `spec`. */
  report?(type: 'apply' | 'reload' | 'unload', fiber: Fiber, spec: Spec): void
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function validateSpecConfig(value: unknown): StandardSchemaV1.Issue[] {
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

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return !!value && (typeof value === 'object' || typeof value === 'function') && typeof (value as PromiseLike<unknown>).then === 'function'
}

/**
 * Realizes the declaration of a component within the lifecycle of its spec fiber,
 * and exposes `update()` and `settle()` for reconciling and awaiting the inner fiber.
 */
export class Spec {
  static readonly key: unique symbol = Symbol.for('cordis.spec')
  static readonly hostKey: unique symbol = Symbol.for('cordis.spec.host')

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

  /** The host of this spec, read from `ctx[Spec.hostKey]` on construction. */
  public readonly host: SpecHost

  /** The fiber of the instantiated component. */
  public innerFiber?: Fiber

  private _disabled?: boolean
  private _intercept?: Dict
  private _moduleKey?: [name: string, baseUrl: string | undefined]
  private _importTask?: PromiseWithResolvers<void>
  private _unloadTask?: Promise<Fiber>
  private _failure?: { error: unknown }
  private _locate?: (path: PropertyKey[], offset?: number) => SourceLocation | undefined

  constructor(public ctx: Context, public config: SpecConfig) {
    const host = ctx[Spec.hostKey]
    if (!host) throw new TypeError('spec host is not available on the context')
    this.host = host
    if (host.locate) {
      this._locate = (path, offset) => host.locate!(this, path, offset)
    }

    ctx[Spec.key] = this

    ctx.effect(() => () => {
      if (this.ctx[Spec.key] === this) delete this.ctx[Spec.key]
      this._disabled = undefined
      this._intercept = undefined
      this._failure = undefined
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

  /** Update the declaration through the spec fiber. */
  update(options: SpecConfig, noCommit = false): Promise<void> {
    if (this.ctx[Spec.key] !== this) {
      return Promise.reject(new CordisError('INACTIVE_EFFECT'))
    }
    return this.ctx.fiber.update(options, noCommit)
  }

  /**
   * The frames of this declaration: the frame located by the host, if any,
   * followed by the frames of the spec fiber.
   */
  private _getStack = (): string[] => {
    const location = this._locate?.([])
    const frames = location ? [`    at ${this.config.name} (${formatLocation(location)})`] : []
    return [...frames, ...this.ctx.fiber.options.getStack?.() ?? []]
  }

  private _traceValidation(error: ValidationError) {
    const locate = this._locate
    const frames = this._getStack()
    if (!locate || !frames.length) return
    const issues = error.issues.map(({ message, path }) => ({ message, path: ValidationError.normalizePath(path) }))
    relocate(error, formatIssues('invalid config', issues, path => locate(['config', ...path])), frames)
  }

  private _traceImport(error: ModuleNotFoundError) {
    const location = this._locate?.(['name'])
    if (!location) return
    const [first, ...hints] = error.message.split('\n')
    relocate(error, [`${first} (at name, ${formatLocation(location)})`, ...hints].join('\n'), this._getStack())
  }

  private _report(type: 'apply' | 'reload' | 'unload', fiber: Fiber) {
    const report = this.host.report
    if (!report) return
    try {
      const result: unknown = report.call(this.host, type, fiber, this)
      if (isThenable(result)) Promise.resolve(result).catch(error => this.host.ctx.logger.error(error))
    } catch (error) {
      this.host.ctx.logger.error(error)
    }
  }

  private _fail(error: unknown) {
    this.host.ctx.logger.error(error)
    this._failure = { error }
  }

  private _resolveDisabled(disabled: SpecConfig['disabled']) {
    try {
      this._disabled = !!composeError(
        () => interpolate(this.ctx, disabled, ['disabled'], this._locate, this._getStack),
        this._getStack,
      )
    } catch (error) {
      this._fail(error)
      this._disabled = undefined
    }
  }

  private _resolveIntercept(intercept: SpecConfig['intercept']) {
    try {
      const value = composeError(
        () => interpolate(this.ctx, intercept, ['intercept'], this._locate, this._getStack),
        this._getStack,
      )
      const target = this._intercept ?? Object.create(this.ctx[Context.intercept])
      Object.setPrototypeOf(target, this.ctx[Context.intercept])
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
    ;(async () => {
      try {
        const [exports] = await Promise.all([
          importModule(name, baseUrl, this._getStack),
          this._unloadTask,
        ])
        if (this._importTask !== task || this.ctx.fiber.uid === null || this.ctx.fiber.state === FiberState.UNLOADING) return
        this._start(unwrapExports(exports))
      } catch (error) {
        if (this._importTask !== task || this.ctx.fiber.uid === null || this.ctx.fiber.state === FiberState.UNLOADING) return
        this._moduleKey = undefined
        if (error instanceof ModuleNotFoundError) this._traceImport(error)
        this._fail(error)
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
      getStack: this._getStack,
      config(config, resolve) {
        const isDeclared = Object.is(config, spec.config.config)
        const locate = isDeclared ? spec._locate : undefined
        try {
          return resolve(interpolate(specCtx, config, ['config'], locate, spec._getStack))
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
        return spec.ctx.fiber.options.commit?.call(spec.ctx.fiber, next)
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
        return spec.ctx.fiber.options.commit?.call(spec.ctx.fiber, next)
      },
    }).ctx.fiber
    this._report('apply', this.innerFiber)
  }

  private _reconcile(next: SpecConfig, initial = false) {
    const legacy = this.config
    this.config = next
    this._failure = undefined

    // step 1: evaluate disabled and intercept
    if (initial || !deepEqual(next.disabled, legacy.disabled) || this._disabled === undefined) {
      this._resolveDisabled(next.disabled)
    }
    if (this._disabled !== false) {
      this._intercept = undefined
      this._stop()
      return
    }
    if (initial || !deepEqual(next.intercept, legacy.intercept) || !this._intercept) {
      this._resolveIntercept(next.intercept)
    }
    if (!this._intercept) {
      this._stop()
      return
    }

    // step 2: check module key and import if needed
    const baseUrl = this.host.ctx.get('std:fs')?.baseUrl?.href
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
        this.host.ctx.logger.error(error)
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
    if (this._failure) throw this._failure.error
    await this.innerFiber?.settle()
  }
}

export default {
  name: 'spec',
  inject: ['std:fs'],
  Config: Spec.Config,
  apply(ctx: Context, config: SpecConfig) {
    ctx[Spec.hostKey] ??= { ctx }
    new Spec(ctx, config)
  },
}
