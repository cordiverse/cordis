import { defineProperty, Dict, isNullable } from 'cosmokit'
import { StandardSchemaV1 } from '@standard-schema/spec'
import { Context } from './context.ts'
import { EventEmitter } from './events.ts'
import { Fiber, FiberState } from './fiber.ts'
import type { ServiceKeys, Services } from './reflect.ts'
import { buildStack, isObject, symbols, withProps } from './utils.ts'

function isApplicable(object: Component) {
  return object && typeof object === 'object' && typeof object.apply === 'function'
}

export type InjectMap<M = Services> = {
  readonly [K in keyof M & string]?: (M[K] extends { [symbols.metadata]: infer T } ? T : any) | null
}

export type Inject<M = Services> = readonly (keyof M & string)[] | InjectMap<M>

export type InjectKeys<T> =
  | T extends readonly (infer K)[]
  ? string extends K ? never : K & ServiceKeys
  : string extends keyof T ? never : keyof T & ServiceKeys

export type Provide<M = Services> = readonly (keyof M & string)[]

export type ProvideKeys<T extends readonly string[]> = string extends T[number] ? never : T[number] & ServiceKeys

export type ExactInject<T, M = Services> =
  | T extends readonly any[]
  ? unknown
  : Record<Exclude<keyof T, keyof M & string>, never>

type ConfigArgs<T> =
  | undefined extends T ? [config?: T]
  // Retained for schemastery object schemas whose input type omits undefined; may be removed in the future.
  : {} extends T ? [config?: T]
  : [config: T]

type UseArgs<T> = [...ConfigArgs<T>, options?: Fiber.Options]

type ThisContext<C> = C extends Context ? C : Context

export type InjectKey = keyof {
  [K in ServiceKeys as Services[K] extends { [symbols.metadata]: any } ? K : never]: any
}

/**
 * Decorator declaring a required service on a class component or class method.
 *
 * - On a class: adds `name` (with optional intercept metadata `config`) to the static `inject` map, preserving inheritance.
 * - On a method: defers execution through `ctx.inject()` during component initialization until the declared services are available.
 * @experimental
 */
export function Inject<K extends InjectKey>(name: K, config?: Services[K] extends { [symbols.metadata]: infer T } ? T : never) {
  return function (value: any, decorator: ClassDecoratorContext<any> | ClassMethodDecoratorContext<any>) {
    if (decorator.kind === 'class') {
      if (!Object.hasOwn(value, 'inject')) {
        defineProperty(value, 'inject', Object.create(Object.getPrototypeOf(value).inject ?? null))
        defineProperty(value.inject, symbols.checkProto, true)
      }
      value.inject[name] = config
    } else if (decorator.kind === 'method') {
      const inject = (value[symbols.decorator] ??= {}).inject ??= Object.create(null)
      inject[name] = config
      decorator.addInitializer(function () {
        const property = this[symbols.tracker]?.property
        ;(this[symbols.initHooks] ??= []).push(() => {
          (this.ctx as Context).inject(inject, (ctx) => {
            return value.call(property ? withProps(this, { [property]: ctx }) : this)
          })
        })
      })
    } else {
      throw new Error('@Inject() can only be used on class or class methods')
    }
  }
}

export namespace Inject {
  /**
   * Normalize an array, object or decorator-inherited `Inject` declaration into
   * a plain map from service name to intercept metadata (or `null`).
   * Throws a `TypeError` for an invalid declaration.
   */
  export function resolve(inject: Inject<Dict> | null | undefined, result: Dict = Object.create(null)) {
    if (isNullable(inject)) return result
    if (Array.isArray(inject)) {
      for (const name of inject) {
        if (typeof name !== 'string') throw new TypeError('inject must be an array of service names or an object')
        result[name] = null
      }
    } else if (typeof inject === 'object') {
      if (Reflect.has(inject, symbols.checkProto)) {
        resolve(Object.getPrototypeOf(inject), result)
      }
      for (const name of Object.keys(inject)) {
        result[name] = inject[name] ?? null
      }
    } else {
      throw new TypeError('inject must be an array of service names or an object')
    }
    return result
  }
}

export namespace Provide {
  /**
   * Normalize a `Provide` declaration into an array of distinct service names in declaration order.
   * Throws a `TypeError` for an invalid declaration.
   * @experimental
   */
  export function resolve(provide: Provide<Dict> | null | undefined): readonly string[] {
    if (isNullable(provide)) return []
    if (!Array.isArray(provide)) throw new TypeError('provide must be an array of service names')
    for (const name of provide) {
      if (typeof name !== 'string') throw new TypeError('provide must be an array of service names')
    }
    return [...new Set(provide)]
  }
}

/** @internal */
export function assertDisjoint(inject: Dict, provide: readonly string[]) {
  for (const name of provide) {
    if (name in inject) throw new TypeError(`cannot inject and provide the same service "${name}"`)
  }
}

function resolveServices(component: Component) {
  const inject = Inject.resolve(component.inject)
  const provide = Provide.resolve(component.provide)
  assertDisjoint(inject, provide)
  return { inject, provide }
}

/**
 * A component definition passed to {@link Context.use}: a function, a class or an object with an `apply` method.
 *
 * - All three shapes receive `(ctx, config)` and accept the metadata properties of {@link Component.Base}.
 * - A function or `apply` method may return an effect (such as a cleanup function) that is reverted on unload; a class component can define `[Service.init]()` for the same purpose.
 * @expandType Component.Function code
 * @expandType Component.Constructor code
 * @expandType Component.Object code
 * @expandType Component.Base section
 */
export type Component<
  C extends Context = Context & Services,
  T = any,
  U = T,
  I extends Inject<Dict> = Inject<Dict>,
  P extends Provide<Dict> = Provide<Dict>,
  R = any,
> =
  | Component.Function<C, T, U, I, P>
  | Component.Constructor<C, T, U, I, P, R>
  | Component.Object<C, T, U, I, P>

export namespace Component {
  /**
   * Shared metadata properties accepted on any {@link Component} shape.
   * @instance component
   */
  export interface Base<
    T = any,
    U = T,
    I extends Inject<Dict> = Inject<Dict>,
    P extends Provide<Dict> = Provide<Dict>,
  > {
    /** Display name used for fiber diagnostics and default logger names. */
    name?: string
    /** {@link https://standardschema.dev/ | Standard Schema} validator applied to configuration before activation or update. */
    schema?: StandardSchemaV1<T, U>
    /**
     * @deprecated Use {@linkcode schema} instead.
     * @hidden
     */
    Config?: StandardSchemaV1<T, U>
    /** Services provided by this component; must be disjoint from `inject`. */
    provide?: P
    /** Services required before the component activates, as an array of service names or a map from service name to interception metadata; must be disjoint from `provide`. */
    inject?: I
  }

  export interface Function<
    C extends Context = Context & Services,
    T = any,
    U = T,
    I extends Inject<Dict> = Inject<Dict>,
    P extends Provide<Dict> = Provide<Dict>,
    R = any,
  > extends Base<T, U, I, P> {
    (ctx: C, config: U): R
  }

  export interface Constructor<
    C extends Context = Context & Services,
    T = any,
    U = T,
    I extends Inject<Dict> = Inject<Dict>,
    P extends Provide<Dict> = Provide<Dict>,
    R = any,
  > extends Base<T, U, I, P> {
    new (ctx: C, config: U): R
  }

  export interface Object<
    C extends Context = Context & Services,
    T = any,
    U = T,
    I extends Inject<Dict> = Inject<Dict>,
    P extends Provide<Dict> = Provide<Dict>,
    R = any,
  > extends Base<T, U, I, P> {
    apply: (this: void, ctx: C, config: U) => R
  }

  /**
   * Shared runtime record tracking the fibers of a registered component.
   * @experimental
   * @hidden
   */
  export interface Runtime {
    /** Display name copied from the first registered component shape. */
    name?: string
    /** Fibers currently registered under this component runtime. */
    fibers: Set<Fiber>
    /** Executable function identifying this runtime in the registry. */
    callback: globalThis.Function
    /** Standard Schema validator applied to each fiber's configuration. */
    schema?: StandardSchemaV1
  }

  export type Parameters<P> =
    | P extends (ctx: Context & Services, ...args: infer R) => any
    ? R
    : P extends new (ctx: Context & Services, ...args: infer R) => any
    ? R
    : P extends { apply(ctx: Context & Services, ...args: infer R): any }
    ? R
    : never

  type SchemaInput<P, K extends string, Fallback> =
    | P extends { [k in K]?: infer C }
    ? | [NonNullable<C>] extends [never] ? Fallback
      : NonNullable<C> extends StandardSchemaV1<infer T, any> ? T
      : Fallback
    : Fallback

  export type Config<P> = SchemaInput<P, 'schema', SchemaInput<P, 'Config', Parameters<P>[0]>>

  // the value that an awaited fiber of the component resolves to when it is active
  export type Instance<P> =
    | P extends new (...args: any) => infer I
    ? I
    : P extends { apply: new (...args: any) => infer I }
    ? I
    : void

  /** Define an object component with contextual typing and preserved component shape. */
  export function define<
    const P extends Provide = never,
    const I extends Inject<Omit<Services, ProvideKeys<P>>> = never,
    T = never,
    U = unknown,
    R = any,
  >(component: Omit<Component.Object<
    Context.Inject<InjectKeys<NoInfer<I>>, ProvideKeys<NoInfer<P>>>,
    T, U, I & ExactInject<I, Omit<Services, ProvideKeys<P>>>, P, R
  >, 'Config'>): {
    readonly name?: string
    readonly apply: (this: void, ctx: Context.Inject<InjectKeys<I>, ProvideKeys<P>>, ...args: ConfigArgs<U>) => R
  } & ([P] extends [never] ? unknown : { readonly provide: NoInfer<P> })
    & ([I] extends [never] ? unknown : { readonly inject: I })
    & ([T] extends [never] ? unknown : { readonly schema: StandardSchemaV1<T, U> }) {
    return component as any
  }
}

declare module './context.ts' {
  interface Context extends Pick<ComponentRegistry, 'inject' | 'provide' | 'use' | 'plugin'> {}
}

export namespace ComponentRegistry {
  export interface Events {
    /**
     * A component fiber was registered in the registry, or removed on disposal.
     * Listeners must not change the fiber's state.
     * @experimental
     * @dispatch emit
     */
    fiber(fiber: Fiber): void
    /**
     * A fiber was reassigned to a replacement component by {@link ComponentRegistry.replace},
     * after its dependencies are re-checked and before the fiber restarts.
     * Listeners must not change the fiber's state.
     * @experimental
     * @dispatch emit
     */
    replace(fiber: Fiber): void
    /**
     * A fiber transitioned to a new {@linkcode FiberState}.
     * Listeners must not change the fiber's state.
     * @experimental
     * @dispatch emit
     */
    status(fiber: Fiber, oldValue: FiberState): void
    /**
     * An error that cannot be thrown to a caller occurred in `fiber`, such as a failed disposal or a rejected asynchronous listener.
     * Errors thrown and promises rejected by the listeners of this event are dropped.
     * @experimental
     * @dispatch emit
     */
    error(fiber: Fiber, error: unknown): void
  }
}

export interface ComponentRegistry extends Pick<EventEmitter<ComponentRegistry.Events>, 'on'> {}

/**
 * Component registry installed as `ctx[Context.components]`, managing registered components and their fibers.
 * @instance components
 */
export class ComponentRegistry {
  private _counter = 0
  private _internal = new Map<Function, Component.Runtime>()
  private _aliases = new WeakMap<Function, Component>()
  private _events: EventEmitter<ComponentRegistry.Events>

  static {
    EventEmitter.mixin(this.prototype, '_events', ['on'])
  }

  /** @internal */
  constructor(private ctx: Context) {
    defineProperty(this, symbols.tracker, {
      property: 'ctx',
      noShadow: true,
    })

    this._events = new EventEmitter(ctx, { label: 'ctx[Context.components]' })
  }

  // Dispatch the `error` event without the error handling of `emit()`,
  // which would report a failure of a listener as another `error` event.
  /** @internal */
  _reportError(fiber: Fiber, error: unknown) {
    const [, hooks] = this._events['_resolve'](['error'])
    for (const hook of hooks) {
      if (hook.removed) continue
      try {
        const result: unknown = hook.callback(fiber, error)
        if (isObject(result)) Promise.resolve(result).catch(() => {})
      } catch {}
    }
  }

  /** @internal */
  _allocateId() {
    return ++this._counter
  }

  /**
   * Extract the identifying executable function from `component`.
   * @returns the executable function, or `undefined` if `component` is invalid.
   * @experimental
   * @hidden
   */
  resolve(component: Component): Function | undefined {
    // component.apply may throw
    try {
      if (typeof component === 'function') return component
      if (isApplicable(component)) return component.apply
    } catch {}
  }

  private _forward(component: Component): [key: Function, component: Component] | undefined {
    let key = this.resolve(component)
    while (key) {
      const next = this._aliases.get(key)
      if (!next) return [key, component]
      component = next
      key = this.resolve(next)
    }
  }

  private _create(callback: Function, component: Component) {
    let name = component.name
    if (name === 'apply') name = undefined
    const runtime: Component.Runtime = {
      name,
      callback,
      fibers: new Set(),
      schema: component.schema ?? component.Config,
    }
    this._internal.set(callback, runtime)
    return runtime
  }

  /**
   * Return the runtime record for `component` (following replacement aliases), or `undefined` if not registered.
   * @experimental
   * @hidden
   */
  get(component: Component) {
    const key = this._forward(component)?.[0]
    return key && this._internal.get(key)
  }

  /**
   * Return whether `component` (or its replacement alias) has a registered runtime.
   * @experimental
   * @hidden
   */
  has(component: Component) {
    const key = this._forward(component)?.[0]
    return !!key && this._internal.has(key)
  }

  /** @internal */
  _unregister(runtime: Component.Runtime) {
    this._internal.delete(runtime.callback)
  }

  /**
   * Replace `oldComponent` with `newComponent`.
   *
   * - Reassigns and restarts all registered fibers of `oldComponent` under `newComponent`.
   * - Redirects subsequent calls using `oldComponent` (such as `ctx.use(oldComponent)`) to `newComponent`.
   * @returns the fibers that were reassigned.
   * @experimental
   */
  replace(oldComponent: Component, newComponent: Component): Fiber[] {
    const source = this._forward(oldComponent)
    if (!source) throw new Error('invalid component, expect function or object with an "apply" method, received ' + typeof oldComponent)
    const key = this.resolve(newComponent)
    if (!key) throw new Error('invalid component, expect function or object with an "apply" method, received ' + typeof newComponent)
    const { inject, provide } = resolveServices(newComponent)

    // `next` is an implementation of its own again
    this._aliases.delete(key)
    const [oldKey] = source
    const runtime = this._internal.get(oldKey)
    let target = this._internal.get(key)
    if (oldKey !== key) {
      this._internal.delete(oldKey)
      this._aliases.set(oldKey, newComponent)
    }

    const fibers = runtime ? [...runtime.fibers] : []
    if (!fibers.length) return fibers
    target ??= this._create(key, newComponent)

    for (const fiber of fibers) {
      fiber._replace(target, inject, provide)
    }
    return fibers
  }

  /**
   * Iterate the identifying callback functions of registered runtimes.
   * @experimental
   * @hidden
   */
  keys() {
    return this._internal.keys()
  }

  /**
   * Iterate the registered `Component.Runtime` records.
   * @experimental
   * @hidden
   */
  values() {
    return this._internal.values()
  }

  /**
   * Iterate `[callback, runtime]` pairs of registered runtimes.
   * @experimental
   * @hidden
   */
  entries() {
    return this._internal.entries()
  }

  /**
   * Invoke `callback` for each registered runtime and its identifying callback.
   * @experimental
   * @hidden
   */
  forEach(callback: (value: Component.Runtime, key: Function) => void) {
    return this._internal.forEach(callback)
  }

  /**
   * Run `callback` as a child component whenever all services in `names` are
   * available, unloading and re-running it when a dependency changes.
   * Shorthand for `ctx.use({ inject: names, apply: callback })`.
   */
  inject<C extends Context | ComponentRegistry, const T extends Inject>(
    this: C,
    names: T & ExactInject<T>,
    callback: (ctx: Context.Inject<(keyof ThisContext<C> & ServiceKeys) | InjectKeys<T>>) => any,
  ): Fiber<void>
  inject(names: Inject<Dict>, callback: Component.Function<Context, void>): Fiber<void> {
    return this.use({ inject: names, apply: callback, name: callback.name })
  }

  /**
   * Run `callback` as a child component providing the services in `names`.
   * Shorthand for `ctx.use({ provide: names, apply: callback })`.
   * @experimental
   */
  provide<C extends Context | ComponentRegistry, const P extends Provide>(
    this: C,
    names: P,
    callback: (ctx: Context.Inject<keyof ThisContext<C> & ServiceKeys, ProvideKeys<P>>) => any,
  ): Fiber<void>
  provide(names: Provide<Dict>, callback: Component.Function<Context, void>) {
    return this.use({ provide: names, apply: callback, name: callback.name })
  }

  /**
   * @deprecated Use {@linkcode Context.use} instead.
   * @hidden
   */
  plugin<P extends Component>(component: P, ...args: UseArgs<Component.Config<P>>): Fiber<Component.Instance<P>>
  plugin(component: Component, config?: any, options?: Fiber.Options) {
    return this.use(component, config, options)
  }

  /**
   * Instantiate `component` in the current context and return its {@linkcode Fiber}.
   * Awaiting the returned fiber waits until it settles; see {@link Fiber.then}.
   * @hidden
   */
  use<
    C extends Context | ComponentRegistry,
    const P extends Provide<Dict> = never,
    const I extends Inject<Dict> = never,
    T = never,
    U = unknown,
  >(
    this: C,
    component: Component.Function<
      Context.Inject<(keyof ThisContext<C> & ServiceKeys) | InjectKeys<NoInfer<I>>, ProvideKeys<NoInfer<P>>>,
      T, U, I, P
    >,
    ...args: UseArgs<[T] extends [never] ? NoInfer<U> : NoInfer<T>>
  ): Fiber<void>
  /** @hidden */
  use<
    C extends Context | ComponentRegistry,
    const P extends Provide<Dict> = never,
    const I extends Inject<Dict> = never,
    T = never,
    U = unknown,
  >(
    this: C,
    component: Component.Object<
      Context.Inject<(keyof ThisContext<C> & ServiceKeys) | InjectKeys<NoInfer<I>>, ProvideKeys<NoInfer<P>>>,
      T, U, I, P
    >,
    ...args: UseArgs<[T] extends [never] ? NoInfer<U> : NoInfer<T>>
  ): Fiber<void>
  use<F extends Component>(component: F, ...args: UseArgs<Component.Config<F>>): Fiber<Component.Instance<F>>
  use(component: Component, config?: any, options: Fiber.Options = {}) {
    const getStack = options.getStack ?? buildStack(ComponentRegistry.prototype.use)
    // check if it's a valid component
    const forwarded = this._forward(component)
    if (!forwarded) throw new Error('invalid component, expect function or object with an "apply" method, received ' + typeof component)
    this.ctx.fiber.assertLive()

    const [callback, target] = forwarded
    const { inject, provide } = resolveServices(target)
    const runtime = this._internal.get(callback) ?? this._create(callback, target)
    return new Fiber(this.ctx, config, inject, provide, runtime, { ...options, getStack })
  }
}
