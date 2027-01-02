import { defineProperty, Dict, isNullable } from 'cosmokit'
import { StandardSchemaV1 } from '@standard-schema/spec'
import { Context } from './context.ts'
import { Fiber } from './fiber.ts'
import type { ServiceKeys, Services } from './reflect.ts'
import { symbols, withProps } from './utils.ts'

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

function assertServiceName(name: string) {
  // Every context has a fiber, but the root and its children define it on instances.
  if (name === 'fiber' || name in Context.prototype) throw new TypeError(`service name "${name}" is reserved`)
}

export namespace Inject {
  /**
   * Normalize an array, object or decorator-inherited `Inject` declaration into
   * a plain map from service name to intercept metadata (or `null`).
   * Throws a `TypeError` for an invalid declaration or a reserved name.
   */
  export function resolve(inject: Inject<Dict> | null | undefined, result: Dict = Object.create(null)) {
    if (isNullable(inject)) return result
    if (Array.isArray(inject)) {
      for (const name of inject) {
        if (typeof name !== 'string') throw new TypeError('inject must be an array of service names or an object')
        assertServiceName(name)
        result[name] = null
      }
    } else if (typeof inject === 'object') {
      if (Reflect.has(inject, symbols.checkProto)) {
        resolve(Object.getPrototypeOf(inject), result)
      }
      for (const name of Object.keys(inject)) {
        assertServiceName(name)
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
   * Throws a `TypeError` for an invalid declaration or a reserved name.
   * @experimental
   */
  export function resolve(provide: Provide<Dict> | null | undefined): readonly string[] {
    if (isNullable(provide)) return []
    if (!Array.isArray(provide)) throw new TypeError('provide must be an array of service names')
    for (const name of provide) {
      if (typeof name !== 'string') throw new TypeError('provide must be an array of service names')
      assertServiceName(name)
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

/**
 * A component definition passed to {@link Context.use}: a function, a class or an object with a `setup` method.
 *
 * - All three shapes receive `(ctx, config)` and accept the metadata properties of {@link Component.Base}.
 * - A function or `setup` method may return an effect that is reverted on unload. A class can define `[Component.setup]()` for the same purpose.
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
  | Component.LegacyObject<C, T, U, I, P>

export namespace Component {
  /** Symbol key for an instance method run after construction. Its return value is collected as an effect. */
  export const setup: unique symbol = Symbol.for('cordis.setup')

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
    setup: (this: void, ctx: C, config: U) => R
  }

  /**
   * @deprecated Use {@link Component.Object} with a `setup` method instead.
   * @hidden
   */
  export interface LegacyObject<
    C extends Context = Context & Services,
    T = any,
    U = T,
    I extends Inject<Dict> = Inject<Dict>,
    P extends Provide<Dict> = Provide<Dict>,
    R = any,
  > extends Base<T, U, I, P> {
    apply: (this: void, ctx: C, config: U) => R
  }

  /** @internal */
  export function callback(component: Component): globalThis.Function {
    if (typeof component === 'function') return component
    if (component && typeof component === 'object') {
      const apply = 'apply' in component && component.apply
      if (typeof apply === 'function') return apply
      const setup = 'setup' in component && component.setup
      if (typeof setup === 'function') return setup
    }
    throw new TypeError(`invalid component, expect function or object with a "setup" method, received ${typeof component}`)
  }

  /**
   * Validate the component and normalize its service declarations.
   * Throws a `TypeError` if the component or its service declarations are invalid.
   * @experimental
   */
  export function resolve(component: Component) {
    callback(component)
    const inject = Inject.resolve(component.inject)
    const provide = Provide.resolve(component.provide)
    assertDisjoint(inject, provide)
    return { inject, provide }
  }

  type Callback<P> =
    | P extends globalThis.Function ? P
    : P extends { apply: infer F extends globalThis.Function } ? F
    : P extends { setup: infer F } ? F
    : never

  type CallbackParameters<F> =
    | F extends (ctx: Context & Services, ...args: infer R) => any
    ? R
    : F extends new (ctx: Context & Services, ...args: infer R) => any
    ? R
    : never

  export type Parameters<P> = CallbackParameters<Callback<P>>

  type SchemaInput<P, K extends string, Fallback> =
    | P extends { [k in K]?: infer C }
    ? | [NonNullable<C>] extends [never] ? Fallback
      : NonNullable<C> extends StandardSchemaV1<infer T, any> ? T
      : Fallback
    : Fallback

  export type ConfigArgs<T> =
    | undefined extends T ? [config?: T]
    // Retained for schemastery object schemas whose input type omits undefined; may be removed in the future.
    : {} extends T ? [config?: T]
    : [config: T]

  export type Config<P> = SchemaInput<P, 'schema', SchemaInput<P, 'Config', Parameters<P>[0]>>

  type CallbackInstance<F> = F extends new (...args: any) => infer I ? I : void

  // the value that an awaited fiber of the component resolves to when it is active
  export type Instance<P> = CallbackInstance<Callback<P>>

  type Options<T, U, I extends Inject<Dict>, P extends Provide<Dict>, M = Services> =
    Omit<Base<T, U, I & ExactInject<I, Omit<M, ProvideKeys<P>>>, P>, 'Config'>

  type Schema<T, U> = [T] extends [never] ? unknown : { readonly schema: StandardSchemaV1<T, U> }

  type DefinedObject<K extends 'setup' | 'apply', T, U, I, P extends Provide, R> =
    & { readonly [key in K]: (this: void, ctx: Context.Inject<InjectKeys<I>, ProvideKeys<P>>, ...args: ConfigArgs<U>) => R }
    & { readonly name?: string }
    & ([P] extends [never] ? unknown : { readonly provide: NoInfer<P> })
    & ([I] extends [never] ? unknown : { readonly inject: I })
    & Schema<T, U>

  type ConstructorOptions<T, U, I extends Inject<Dict>, P extends Provide<Dict>, M = Services> =
    Omit<Options<T, U, I, P, M>, 'name'> & { apply?: never, setup?: never }

  export type DefinedConstructor<Parent, J extends ServiceKeys, Q extends ServiceKeys, X, Y> = (
    abstract new (
      ...args: undefined extends Y ? [ctx: Context.Inject<J, Q>, config?: Y] : [ctx: Context.Inject<J, Q>, config: Y]
    ) => Parent & Component.Defined<Context.Inject<J, Q>, Y>
  ) & Schema<X, Y> & {
    readonly inject: InjectMap<Pick<Services, J>>
    readonly provide: readonly Q[]
    /** Derive a new base class with additional services and an optional replacement schema whose output extends the inherited configuration. */
    define<
      This extends abstract new (...args: any[]) => any,
      const P extends Provide<Omit<Services, J>> = never,
      const I extends Inject<Omit<Services, Q | ProvideKeys<P>>> = never,
      T = X,
      U extends Y = Y,
    >(this: This, options: ConstructorOptions<T, U, I, P, Omit<Services, Q>>): DefinedConstructor<
      InstanceType<This>, J | InjectKeys<I>, Q | ProvideKeys<P>, T, U
    >
  }

  /** Define an object component with a context and configuration inferred from its declarations. */
  export function define<
    const P extends Provide = never,
    const I extends Inject<Omit<Services, ProvideKeys<P>>> = never,
    T = never,
    U = unknown,
    R = any,
  >(component: Options<T, U, I, P> & {
    setup: (this: void, ctx: Context.Inject<InjectKeys<NoInfer<I>>, ProvideKeys<NoInfer<P>>>, config: U) => R
    apply?: never
  }): DefinedObject<'setup', T, U, I, P, R>
  /**
   * @deprecated Define the object component with `setup` instead.
   * @hidden
   */
  export function define<
    const P extends Provide = never,
    const I extends Inject<Omit<Services, ProvideKeys<P>>> = never,
    T = never,
    U = unknown,
    R = any,
  >(component: Options<T, U, I, P> & {
    apply: (this: void, ctx: Context.Inject<InjectKeys<NoInfer<I>>, ProvideKeys<NoInfer<P>>>, config: U) => R
  }): DefinedObject<'apply', T, U, I, P, R>
  /** Create an abstract base class with typed `this.ctx` and `this.config`. Use its static `define` to extend the declarations. */
  export function define<
    const P extends Provide = never,
    const I extends Inject<Omit<Services, ProvideKeys<P>>> = never,
    T = never,
    U = unknown,
  >(options: ConstructorOptions<T, U, I, P>): DefinedConstructor<unknown, InjectKeys<I>, ProvideKeys<P>, T, U>
  export function define(component: Base & { apply?: globalThis.Function, setup?: globalThis.Function }): any {
    if (component.apply !== undefined || component.setup !== undefined) return component
    return DefinedComponent.define(component)
  }
}

export declare namespace Component {
  export type { Defined }

  /** Type-only declaration describing the base class returned by {@link Component.define}; not available at runtime. */
  abstract class Defined<C extends Context = Context, U = unknown> {
    /** Context with the services declared by this class and its ancestors. */
    protected ctx: C
    /** Configuration passed to this component, validated by `schema` when declared. */
    protected config: U
  }
}

abstract class DefinedComponent {
  static readonly inject?: Inject<Dict>
  static readonly provide?: Provide<Dict>
  static readonly schema?: StandardSchemaV1

  constructor(
    protected ctx: Context,
    protected config: unknown,
  ) {}

  static define(options: Component.Base): typeof DefinedComponent {
    const inject = Inject.resolve(options.inject, Inject.resolve(this.inject))
    const provide = Provide.resolve([...(this.provide ?? []), ...Provide.resolve(options.provide)])
    const schema = options.schema ?? this.schema
    assertDisjoint(inject, provide)
    return class extends this {
      static readonly inject = inject
      static readonly provide = provide
      static readonly schema = schema
    }
  }
}

/**
 * Component registry installed as `ctx[Context.components]`, managing registered components and their fibers.
 * @instance components
 */
export class ComponentRegistry {
  private _counter = 0
  private _internal = new Map<Component, Set<Fiber>>()
  private _aliases = new WeakMap<Component, Component>()

  /** @internal */
  _allocateId() {
    return ++this._counter
  }

  private _forward(component: Component) {
    let next: Component | undefined
    while ((next = this._aliases.get(component))) component = next
    return component
  }

  /**
   * Return the fibers registered for `component` or its replacement, if any.
   * @experimental
   */
  get(component: Component): ReadonlySet<Fiber> | undefined {
    return this._internal.get(this._forward(component))
  }

  /**
   * Return whether `component` or its replacement has registered fibers.
   * @experimental
   */
  has(component: Component) {
    return this._internal.has(this._forward(component))
  }

  /** @internal */
  _add(component: Component, fiber: Fiber) {
    let fibers = this._internal.get(component)
    if (!fibers) this._internal.set(component, fibers = new Set())
    fibers.add(fiber)
  }

  /** @internal */
  _delete(component: Component, fiber: Fiber) {
    const fibers = this._internal.get(component)!
    fibers.delete(fiber)
    if (!fibers.size) this._internal.delete(component)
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
    Component.callback(source)
    const { inject, provide } = Component.resolve(newComponent)

    // Clear any existing alias from newComponent so it becomes a target again.
    this._aliases.delete(newComponent)
    if (source !== newComponent) this._aliases.set(source, newComponent)

    const registered = this._internal.get(source)
    if (!registered) return []
    const fibers: Fiber[] = []
    // Replacing an earlier fiber may synchronously dispose another fiber in the snapshot.
    for (const fiber of [...registered]) {
      if (!registered.has(fiber)) continue
      if (source !== newComponent) {
        this._delete(source, fiber)
        this._add(newComponent, fiber)
      }
      fiber._replace(newComponent, inject, provide)
      fibers.push(fiber)
    }
    return fibers
  }

  /**
   * Return a snapshot of all registered component fibers (the root fiber is not registered).
   * @experimental
   */
  fibers(): Fiber[] {
    const result: Fiber[] = []
    for (const fibers of this._internal.values()) {
      for (const fiber of fibers) result.push(fiber)
    }
    return result
  }

  /** @internal */
  _use(ctx: Context, component: Component, config: any, options: Fiber.Options) {
    const target = this._forward(component)
    const { inject, provide } = Component.resolve(target)
    ctx.fiber.assertLive()
    return new Fiber(ctx, config, inject, provide, target, options)
  }
}
