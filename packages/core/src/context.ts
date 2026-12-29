import { Dict } from 'cosmokit'
import { EventEmitter, Events, forwardInternal } from './events.ts'
import { ServiceKeys, ServiceRegistry, Services } from './reflect.ts'
import { ComponentRegistry, InjectKey } from './component.ts'
import { getTraceable, symbols } from './utils.ts'
import { Fiber } from './fiber.ts'

/**
 * The properties `N:foo` of `C`, as the properties `foo` of an object.
 * Properties whose remaining names contain a colon are excluded.
 */
export type Namespace<C, N extends string> = {
  [K in keyof C as K extends `${N}:${infer R}` ? R extends `${string}:${string}` ? never : R : never]: C[K]
}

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
   * Event bus, whose dispatch and subscription methods are mixed onto the context.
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
  /** Namespace proxy exposing `std:*` services. */
  std: Namespace<this, 'std'>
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
    this[symbols.services].namespace('std')
    this.fiber['_disposables'].clear()
    return self
  }

  /** @hidden */
  [Symbol.for('nodejs.util.inspect.custom')]() {
    return `Context <${this.fiber.name}>`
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
