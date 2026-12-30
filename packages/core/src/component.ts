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

  /** @internal */
  export function callback(component: Component): globalThis.Function {
    if (typeof component === 'function') return component
    if (component && typeof component === 'object') {
      const apply = component.apply
      if (typeof apply === 'function') return apply
    }
    throw new TypeError(`invalid component, expect function or object with an "apply" method, received ${typeof component}`)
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

  export type ConfigArgs<T> =
    | undefined extends T ? [config?: T]
    // Retained for schemastery object schemas whose input type omits undefined; may be removed in the future.
    : {} extends T ? [config?: T]
    : [config: T]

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
   * @hidden
   */
  get(component: Component): ReadonlySet<Fiber> | undefined {
    return this._internal.get(this._forward(component))
  }

  /**
   * Return whether `component` or its replacement has registered fibers.
   * @experimental
   * @hidden
   */
  has(component: Component) {
    return this._internal.has(this._forward(component))
  }

  /** @internal */
  _register(component: Component, fiber: Fiber) {
    let fibers = this._internal.get(component)
    if (!fibers) this._internal.set(component, fibers = new Set())
    fibers.add(fiber)
  }

  /** @internal */
  _unregister(component: Component, fiber: Fiber) {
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
        this._unregister(source, fiber)
        this._register(newComponent, fiber)
      }
      fiber._replace(newComponent, inject, provide)
      fibers.push(fiber)
    }
    return fibers
  }

  /**
   * Iterate registered components.
   * @experimental
   * @hidden
   */
  keys() {
    return this._internal.keys()
  }

  /**
   * Iterate the sets of registered fibers.
   * @experimental
   * @hidden
   */
  values(): MapIterator<ReadonlySet<Fiber>> {
    return this._internal.values()
  }

  /**
   * Iterate registered components and their fibers.
   * @experimental
   * @hidden
   */
  entries(): MapIterator<[Component, ReadonlySet<Fiber>]> {
    return this._internal.entries()
  }

  /**
   * Invoke `callback` for each set of fibers and its component.
   * @experimental
   * @hidden
   */
  forEach(callback: (value: ReadonlySet<Fiber>, key: Component) => void) {
    return this._internal.forEach(callback)
  }

  /** @internal */
  _use(ctx: Context, component: Component, config: any, options: Fiber.Options) {
    const target = this._forward(component)
    const { inject, provide } = Component.resolve(target)
    ctx.fiber.assertLive()
    return new Fiber(ctx, config, inject, provide, target, options)
  }
}
