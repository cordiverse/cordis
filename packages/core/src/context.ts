import { Dict } from 'cosmokit'
import { EventEmitter, Events, forwardInternal } from './events.ts'
import { locate, ServiceKeys, ServiceRegistry, Services } from './reflect.ts'
import { Component, ComponentRegistry, ExactInject, Inject, InjectKey, InjectKeys, Provide, ProvideKeys } from './component.ts'
import { buildStack, getTraceable, symbols } from './utils.ts'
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

export interface Context {
  /**
   * The root context of the application, shared by all child contexts.
   * @experimental
   */
  [symbols.root]: Context
  /** Isolation map from service name to realm symbol. */
  [symbols.isolate]: Dict<symbol>
  /** Interception map from service name to interception metadata. */
  [symbols.intercept]: Dict
  /**
   * Event bus for context dispatch and subscription methods.
   * @experimental
   * @hidden
   */
  [symbols.events]: EventEmitter<Events>
  /**
   * Service registry.
   * @experimental
   */
  [symbols.services]: ServiceRegistry
  /**
   * Component registry.
   * @experimental
   */
  [symbols.components]: ComponentRegistry
  /** Standard services available to the accessing context. */
  readonly std: Namespace<this, 'std'>
}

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
   * @hidden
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

  static {
    Context.is[Symbol.toPrimitive] = () => Symbol.for('cordis.is')
    Context.prototype[Context.is as any] = true
    const std = Object.create(null)
    std[symbols.tracker] = { associate: 'std' }
    Object.defineProperty(this.prototype, 'std', { value: Object.freeze(std) })

    for (const [source, methods] of [
      ['fiber', ['effect']],
      [symbols.events, ['on', 'once', 'emit', 'parallel', 'bail', 'serial', 'waterfall']],
    ] as const) {
      for (const method of methods) {
        Object.defineProperty(this.prototype, method, {
          value(this: Context, ...args: any[]) {
            return this[source][method](...args)
          },
        })
      }
    }
  }

  /** Create a root context. */
  constructor() {
    this[symbols.isolate] = Object.create(null)
    this[symbols.intercept] = Object.create(null)
    const self = new Proxy<this>(this, ServiceRegistry._handler)
    this[symbols.root] = self
    this.fiber = new Fiber(self, {}, Object.create(null), [], null)
    this[symbols.services] = new ServiceRegistry(self)
    this[symbols.components] = new ComponentRegistry(self)
    this[symbols.events] = new EventEmitter(self, { register: forwardInternal })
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
    const impl = this[symbols.services]._getImpl(name, false)
    if (!impl) return
    if (!impl.ctx.fiber.isReady) {
      const defSite = this[symbols.shadow] ?? this
      if (locate(defSite, name)?.impl !== impl) return
    }
    return getTraceable(this, impl.value)
  }

  /**
   * Replace the value of a service provided by the current fiber.
   * Throws if `name` is not provided in the current realm or is provided by another fiber.
   * @experimental
   */
  set<K extends string & keyof Services>(name: K, value: undefined | Services[K]): boolean
  /** @hidden */
  set(name: string, value: any): boolean
  set(name: string, value: any) {
    const impl = this[symbols.services]._getImpl(name, false)
    if (!impl) {
      throw new Error(`cannot set property "${name}" without provide`)
    }
    if (impl.ctx.fiber !== this.fiber) {
      throw new Error(`cannot set property "${name}" in multiple fibers`)
    }
    impl.value = value
    return true
  }

  /**
   * Run `callback` as a child component whenever all services in `names` are
   * available, unloading and re-running it when a dependency changes.
   * Shorthand for `ctx.use({ inject: names, apply: callback })`.
   */
  inject<const T extends Inject>(
    names: T & ExactInject<T>,
    callback: (ctx: Context.Inject<(keyof this & ServiceKeys) | InjectKeys<T>>) => any,
  ): Fiber<void>
  inject(names: Inject<Dict>, callback: Component.Function<Context, void>): Fiber<void> {
    return this.use({ inject: names, apply: callback, name: callback.name })
  }

  /**
   * Run `callback` as a child component providing the services in `names`.
   * Shorthand for `ctx.use({ provide: names, apply: callback })`.
   * @experimental
   */
  provide<const P extends Provide>(
    names: P,
    callback: (ctx: Context.Inject<keyof this & ServiceKeys, ProvideKeys<P>>) => any,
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
    >,
    ...args: UseArgs<[T] extends [never] ? NoInfer<U> : NoInfer<T>>
  ): Fiber<void>
  use<F extends Component>(component: F, ...args: UseArgs<Component.Config<F>>): Fiber<Component.Instance<F>>
  use(component: Component, config?: any, options: Fiber.Options = {}) {
    const getStack = options.getStack ?? buildStack(Context.prototype.use)
    return this[symbols.components]._use(component, config, { ...options, getStack })
  }

  /**
   * Create a child context inheriting from this context with own properties of
   * `meta` shadowing inherited ones, without mutating the parent.
   */
  extend(meta = {}): this {
    const shadow = Reflect.getOwnPropertyDescriptor(this, symbols.shadow)?.value
    const self = Object.create(getTraceable(this, this))
    for (const prop of Reflect.ownKeys(meta)) {
      Object.defineProperty(self, prop, Reflect.getOwnPropertyDescriptor(meta, prop)!)
    }
    if (!shadow) return self
    return Object.assign(Object.create(self), { [symbols.shadow]: shadow })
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
    return this.extend({ [symbols.isolate]: shadow }) as any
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
    return this.extend({ [symbols.intercept]: intercept })
  }
}
