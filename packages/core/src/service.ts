import { defineProperty, isNullable } from 'cosmokit'
import { Context } from './context.ts'
import { locate } from './reflect.ts'
import { createCallable, joinPrototype, symbols, Tracker } from './utils.ts'

/** Base class for services registered on {@linkcode Context}. */
export abstract class Service<out T = never> {
  /** Symbol key for an optional instance method run after class construction; its return value is collected as an effect. */
  static readonly init: unique symbol = symbols.init
  /**
   * Symbol key for an optional availability predicate evaluated in a dependent's context before admitting it.
   * @experimental
   */
  static readonly check: unique symbol = symbols.check
  /**
   * Symbol key for the call body of a callable service.
   * @experimental
   */
  static readonly invoke: unique symbol = symbols.invoke
  /**
   * Symbol key carrying the phantom intercept-metadata type parameter `T`.
   * @experimental
   */
  static readonly metadata: unique symbol = symbols.metadata
  /**
   * Symbol key for the protected helper that derives an extended service instance.
   * @experimental
   */
  static readonly extend: unique symbol = symbols.extend
  /**
   * Symbol key for context-tracing metadata attached to tracked objects.
   * @experimental
   * @hidden
   */
  static readonly tracker: unique symbol = symbols.tracker
  /**
   * Symbol key for the hook that merges intercept metadata values.
   * @experimental
   */
  static readonly mergeIntercept: unique symbol = symbols.mergeIntercept
  /**
   * Symbol key for the helper that resolves effective intercept metadata for the current caller.
   * @experimental
   */
  static readonly resolveIntercept: unique symbol = symbols.resolveIntercept

  /**
   * @experimental
   * @hidden
   */
  declare [symbols.metadata]: T

  /** The service name under which this instance is registered. */
  private name!: string

  /** Register this instance as service `name` on `ctx`. */
  constructor(
    /** Context associated with this service instance. */
    protected ctx: Context,
    name: string,
  ) {
    let self = this
    const tracker: Tracker = {
      associate: name,
      property: 'ctx',
    }
    if (self[symbols.invoke]) {
      self = createCallable(name, joinPrototype(Object.getPrototypeOf(this), Function.prototype), tracker)
    }
    self.ctx = ctx
    self.name = name
    defineProperty(self, symbols.tracker, tracker)

    self.ctx[symbols.services].provide(name, self, this[symbols.check])
    return self
  }

  /**
   * Default event filter matching contexts in the same isolation realm for this service.
   * @experimental
   * @hidden
   */
  protected [symbols.filter](ctx: Context) {
    return ctx[symbols.isolate][this.name] === this.ctx[symbols.isolate][this.name]
  }

  /**
   * Derive an instance inheriting from this service with `props` assigned, preserving callability when `[Service.invoke]` is defined.
   * @experimental
   */
  protected [symbols.extend](props?: any) {
    let self: any
    if (this[Service.invoke]) {
      self = createCallable(this.name, this, this[symbols.tracker])
    } else {
      self = Object.create(this)
    }
    return Object.assign(self, props)
  }

  /**
   * Merge intercept metadata values ordered from lowest to highest precedence.
   * Defaults to a shallow `Object.assign`.
   * @experimental
   */
  [symbols.mergeIntercept](...values: T[]): T {
    return Object.assign({}, ...values)
  }

  /**
   * Resolve the effective intercept metadata for the current caller by combining
   * the admitting fiber's `inject` metadata and ancestor {@linkcode Context#intercept}
   * entries through {@linkcode Service.mergeIntercept | [Service.mergeIntercept]}.
   * @experimental
   */
  [symbols.resolveIntercept](): T {
    const values: T[] = []
    let intercept = this.ctx[Context.intercept]
    while (this.name in intercept) {
      if (Object.hasOwn(intercept, this.name)) {
        values.unshift(intercept[this.name])
      }
      intercept = Object.getPrototypeOf(intercept)
    }
    const value = locate((this as any)[symbols.caller] ?? this.ctx, this.name)?.fiber?.inject[this.name]
    if (!isNullable(value)) values.unshift(value)
    const merge = this[symbols.mergeIntercept] ?? Service.prototype[symbols.mergeIntercept]
    return merge.apply(this, values)
  }

  /** @hidden */
  static [Symbol.hasInstance](instance: any) {
    if (!instance) return false
    let constructor = instance.constructor
    while (constructor) {
      // constructor may be a proxy
      constructor = constructor.prototype?.constructor
      if (constructor === this) return true
      constructor &&= Object.getPrototypeOf(constructor)
    }
    return false
  }
}
