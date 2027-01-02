import { Dict } from 'cosmokit'
import { EventEmitter, Events } from './events.ts'
import { locate, ServiceKeys, ServiceRegistry, Services } from './reflect.ts'
import { Component, ComponentRegistry, ExactInject, Inject, InjectKey, InjectKeys, Provide, ProvideKeys } from './component.ts'
import { buildStack, getTraceable, getUseSite, mixin, symbols } from './utils.ts'
import { Fiber } from './fiber.ts'

/**
 * The properties `N:foo` of `C`, as the properties `foo` of an object.
 * Properties whose remaining names contain a colon are excluded.
 */
export type Namespace<C, N extends string> = {
  [K in keyof C as K extends `${N}:${infer R}` ? R extends `${string}:${string}` ? never : R : never]: C[K]
}

type UseArgs<T> = [...Component.ConfigArgs<T>, options?: Fiber.Options]

export namespace Context {
  /** Context narrowed with read-only injected services `I` and writable provided services `P`. */
  export type Inject<I extends ServiceKeys = never, P extends ServiceKeys = never> =
    Context & Readonly<Pick<Services, I>> & Pick<Services, P>
}

export interface Context extends Pick<Fiber, 'effect'> {}

/**
 * The context through which a component interacts with its environment.
 * @instance ctx
 */
export class Context {
  /**
   * Symbol key for the root context ({@linkcode ctx[Context.root]}).
   * @experimental
   */
  static readonly root: unique symbol = symbols.root
  /**
   * Symbol key for a context's listener filter predicate consulted during event dispatch.
   * @experimental
   * @hidden
   */
  static readonly filter: unique symbol = symbols.filter
  /** Symbol key for the service isolation map ({@linkcode ctx[Context.isolate]}). */
  static readonly isolate: unique symbol = symbols.isolate
  /** Symbol key for the service interception map ({@linkcode ctx[Context.intercept]}). */
  static readonly intercept: unique symbol = symbols.intercept
  /**
   * Symbol key for the event bus ({@linkcode ctx[Context.events]}).
   * @experimental
   */
  static readonly events: unique symbol = symbols.events
  /**
   * Symbol key for the service registry ({@linkcode ctx[Context.services]}).
   * @experimental
   */
  static readonly services: unique symbol = symbols.services
  /**
   * Symbol key for the component registry ({@linkcode ctx[Context.components]}).
   * @experimental
   */
  static readonly components: unique symbol = symbols.components

  /** Test whether `value` is a Cordis context. */
  static is(value: any): value is Context {
    return !!value?.[Context.is as any]
  }

  /**
   * Create a child context inheriting from `ctx` with the own properties of
   * `meta` shadowing inherited ones, without mutating the parent.
   */
  static extend<C extends Context>(ctx: C, meta = {}): C {
    const shadow = Reflect.getOwnPropertyDescriptor(ctx, symbols.shadow)?.value
    const self = Object.create(getTraceable(ctx, ctx), Object.getOwnPropertyDescriptors(meta))
    if (!shadow) return self
    return Object.assign(Object.create(self), { [symbols.shadow]: shadow })
  }

  static {
    Context.is[Symbol.toPrimitive] = () => Symbol.for('cordis.is')
    Context.prototype[Context.is as any] = true
    const std = Object.create(null)
    std[symbols.tracker] = { associate: 'std' }
    Object.defineProperty(this.prototype, 'std', { value: Object.freeze(std) })

    mixin<Fiber>(this.prototype, 'fiber', ['effect'])
    mixin<EventEmitter>(this.prototype, symbols.events, ['on', 'once', 'emit', 'parallel', 'bail', 'serial', 'waterfall'])
  }

  /** The fiber associated with this context. */
  declare readonly fiber: Fiber
  /** Standard services available to the accessing context. */
  declare readonly std: Namespace<this, 'std'>

  /**
   * The root context of the application, shared by all child contexts.
   * @experimental
   */
  declare readonly [symbols.root]: Context
  /** Isolation map from service name to realm symbol. */
  declare readonly [symbols.isolate]: Dict<symbol>
  /** Interception map from service name to interception metadata. */
  declare readonly [symbols.intercept]: Dict
  /**
   * Event bus shared by all contexts of the application.
   * @experimental
   */
  declare readonly [symbols.events]: EventEmitter<Events>
  /**
   * Service registry.
   * @experimental
   */
  declare readonly [symbols.services]: ServiceRegistry
  /**
   * Component registry.
   * @experimental
   */
  declare readonly [symbols.components]: ComponentRegistry

  /** Create a root context. */
  constructor() {
    this[symbols.isolate] = Object.create(null)
    this[symbols.intercept] = Object.create(null)
    const self = new Proxy<this>(this, ServiceRegistry._handler)
    this[symbols.root] = self
    this.fiber = new Fiber(self, {}, Object.create(null), [], null)
    this[symbols.services] = new ServiceRegistry()
    this[symbols.components] = new ComponentRegistry()
    this[symbols.events] = new EventEmitter(self, {
      register(name, listener, options, next) {
        if (name === 'internal/update') {
          return this.fiber.on('update', listener, options)
        }
        return next()
      },
    })
    return self
  }

  /** @hidden */
  [Symbol.for('nodejs.util.inspect.custom')]() {
    return `Context <${this.fiber.name}>`
  }

  /**
   * Get a service value without requiring `inject`.
   * - If no fiber provides the service in the current isolation realm, returns `undefined`.
   * - If the providing fiber is {@link Fiber.isReady | ready}, returns the service.
   * - If the calling fiber or one of its ancestors provides the service, or the calling code has the service injected,
   *   returns the service.
   * - Otherwise, returns `undefined`.
   */
  get<K extends string & keyof Services>(name: K): undefined | Services[K]
  /** @hidden */
  get(name: string): any
  get(name: string) {
    const dependency = this[symbols.services]._lookup(this, name)?._dependency
    if (!dependency) return
    if (!dependency.fiber.isReady) {
      const defSite = this[symbols.shadow] ?? this
      if (locate(defSite, name)?.dependency !== dependency) return
    }
    return getTraceable(this, dependency._value)
  }

  /**
   * Replace a service value for the current execution, including during teardown.
   * Throws if the current fiber does not provide `name` in this realm or has no execution.
   * @experimental
   */
  set<K extends string & keyof Services>(name: K, value: undefined | Services[K]): boolean
  /** @hidden */
  set(name: string, value: any): boolean
  set(name: string, value: any) {
    const provision = this[symbols.services]._lookup(this, name)
    if (!provision) {
      throw new Error(`cannot set property "${name}" without provide`)
    }
    if (provision.ctx.fiber !== this.fiber) {
      throw new Error(`cannot set property "${name}" in multiple fibers`)
    }
    if (!provision._dependency) {
      throw new Error(`cannot set property "${name}" without an execution`)
    }
    provision._dependency._value = value
    return true
  }

  /**
   * Run `callback` as a child component whenever all services in `names` are
   * available, unloading and re-running it when a dependency changes.
   * Shorthand for `ctx.use({ inject: names, setup: callback })`.
   */
  inject<const I extends Inject>(
    names: I & ExactInject<I>,
    callback: (ctx: Context.Inject<(keyof this & ServiceKeys) | InjectKeys<I>>) => any,
  ): Fiber<void>
  inject(names: Inject<Dict>, callback: Component.Function<Context, void>): Fiber<void> {
    return this.use({ inject: names, setup: callback, name: callback.name })
  }

  /**
   * Run `callback` as a child component providing the services in `names`.
   * Shorthand for `ctx.use({ provide: names, setup: callback })`.
   * @experimental
   */
  provide<const P extends Provide>(
    names: P,
    callback: (ctx: Context.Inject<keyof this & ServiceKeys, ProvideKeys<P>>) => any,
  ): Fiber<void>
  provide(names: Provide<Dict>, callback: Component.Function<Context, void>) {
    return this.use({ provide: names, setup: callback, name: callback.name })
  }

  /**
   * @deprecated Use {@linkcode Context.use} instead.
   * @hidden
   */
  plugin<F extends Component>(component: F, ...args: UseArgs<Component.Config<F>>): Fiber<Component.Instance<F>>
  plugin(component: Component, config?: any, options?: Fiber.Options) {
    return this.use(component, config, options)
  }

  /**
   * Instantiate `component` in the current context and return its {@linkcode Fiber}.
   * Awaiting the returned fiber waits until it settles; see {@link Fiber.then}.
   * @hidden
   */
  use<
    const P extends Provide<Dict> = never,
    const I extends Inject<Dict> = never,
    T = never,
    U = unknown,
  >(
    component: Component.Function<
      Context.Inject<(keyof this & ServiceKeys) | InjectKeys<NoInfer<I>>, ProvideKeys<NoInfer<P>>>,
      T, U, I, P
    >,
    ...args: UseArgs<[T] extends [never] ? NoInfer<U> : NoInfer<T>>
  ): Fiber<void>
  /** @hidden */
  use<
    const P extends Provide<Dict> = never,
    const I extends Inject<Dict> = never,
    T = never,
    U = unknown,
  >(
    component: Component.Object<
      Context.Inject<(keyof this & ServiceKeys) | InjectKeys<NoInfer<I>>, ProvideKeys<NoInfer<P>>>,
      T, U, I, P
    > & { apply?: never },
    ...args: UseArgs<[T] extends [never] ? NoInfer<U> : NoInfer<T>>
  ): Fiber<void>
  /** @hidden */
  use<
    const P extends Provide<Dict> = never,
    const I extends Inject<Dict> = never,
    T = never,
    U = unknown,
  >(
    component: Component.LegacyObject<
      Context.Inject<(keyof this & ServiceKeys) | InjectKeys<NoInfer<I>>, ProvideKeys<NoInfer<P>>>,
      T, U, I, P
    >,
    ...args: UseArgs<[T] extends [never] ? NoInfer<U> : NoInfer<T>>
  ): Fiber<void>
  use<F extends Component>(component: F, ...args: UseArgs<Component.Config<F>>): Fiber<Component.Instance<F>>
  use(component: Component, config?: any, options: Fiber.Options = {}) {
    const getStack = options.getStack ?? buildStack(Context.prototype.use)
    return this[symbols.components]._use(getUseSite(this), component, config, { ...options, getStack })
  }

  /**
   * Create a child context with an isolated realm for service `name`.
   *
   * - Reads, writes and provisions of `name` beneath the returned context resolve against `label` (a fresh unique symbol when omitted).
   * - Passing the same `label` to separate `isolate()` calls for the same service joins their realms.
   * - A `label` must not be reused for different service names within the same root context.
   */
  isolate<K extends string>(name: K, label?: symbol): Context & Omit<Pick<this, keyof this & ServiceKeys>, K> {
    const shadow = Object.create(this[symbols.isolate])
    shadow[name] = label ?? Symbol(name)
    return Context.extend(this, { [symbols.isolate]: shadow }) as any
  }

  /**
   * Create a child context that adds interception metadata for service `name`
   * for components instantiated beneath it, without mutating the parent.
   */
  intercept<K extends InjectKey>(name: K, config: Services[K] extends { [symbols.metadata]: infer T } ? T : never): this
  /** @hidden */
  intercept(name: string, config: any): this
  intercept(name: string, config: any) {
    const intercept = Object.create(this[symbols.intercept])
    intercept[name] = config
    return Context.extend(this, { [symbols.intercept]: intercept })
  }
}
