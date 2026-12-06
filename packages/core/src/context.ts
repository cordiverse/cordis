import { Dict } from 'cosmokit'
import { EventsService } from './events.ts'
import { LoggerService } from './logger.ts'
import { ReflectService } from './reflect.ts'
import { InjectKey, RegistryService } from './registry.ts'
import { getTraceable, symbols } from './utils.ts'
import { Fiber } from './fiber.ts'

/**
 * The properties `N:foo` of `C`, as the properties `foo` of an object.
 * Properties whose remaining names contain a colon are excluded.
 */
export type Namespace<C, N extends string> = {
  [K in keyof C as K extends `${N}:${infer R}` ? R extends `${string}:${string}` ? never : R : never]: C[K]
}

export interface Context {
  /** The root context of the application, shared by all child contexts. */
  [symbols.root]: this
  /** Isolation map from service name to realm symbol. */
  [symbols.isolate]: Dict<symbol>
  /** Interception map from service name to interception metadata. */
  [symbols.intercept]: Dict
  /** Event bus service. */
  events: EventsService
  /** Logging service. */
  logger: LoggerService
  /** Reflection service backing the context proxy. */
  reflect: ReflectService
  /** Component registry service. */
  registry: RegistryService
  /** Namespace proxy exposing `std:*` services. */
  std: Namespace<this, 'std'>
}

/** The context through which a component interacts with its environment. */
export class Context {
  /** Symbol key for the root context (`ctx[Context.root]`). */
  static readonly root: unique symbol = symbols.root
  /**
   * Symbol key under which an effect disposer exposes its `EffectMeta` tree.
   * @experimental
   */
  static readonly effect: unique symbol = symbols.effect
  /**
   * Symbol key for a context's listener filter predicate consulted during event dispatch.
   * @experimental
   */
  static readonly filter: unique symbol = symbols.filter
  /** Symbol key for the service isolation map (`ctx[Context.isolate]`). */
  static readonly isolate: unique symbol = symbols.isolate
  /** Symbol key for the service interception map (`ctx[Context.intercept]`). */
  static readonly intercept: unique symbol = symbols.intercept

  /** Test whether `value` is a Cordis context, including across realms and separate copies of `cordis`. */
  static is(value: any): value is Context {
    return !!value?.[Context.is as any]
  }

  static {
    Context.is[Symbol.toPrimitive] = () => Symbol.for('cordis.is')
    Context.prototype[Context.is as any] = true
  }

  /** Create a root context with the built-in services installed. */
  constructor() {
    this[symbols.isolate] = Object.create(null)
    this[symbols.intercept] = Object.create(null)
    const self = new Proxy<this>(this, ReflectService['handler'])
    this[symbols.root] = self
    this.fiber = new Fiber(self, {}, Object.create(null), null)
    this.reflect = new ReflectService(self)
    this.registry = new RegistryService(self)
    this.events = new EventsService(self)
    this.logger = new LoggerService(self)
    this.reflect.namespace('std')
    this.fiber['_disposables'].drain()
    return self
  }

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
   * - Passing the same `label` to separate `isolate()` calls joins their realms.
   */
  isolate(name: string, label?: symbol) {
    const shadow = Object.create(this[symbols.isolate])
    shadow[name] = label ?? Symbol(name)
    return this.extend({ [symbols.isolate]: shadow })
  }

  /**
   * Create a child context that adds interception metadata for service `name`
   * for components instantiated beneath it, without mutating the parent.
   */
  intercept<K extends InjectKey>(name: K, config: Context[K] extends { [symbols.metadata]: infer T } ? T : never): this
  intercept(name: string, config: any): this
  intercept(name: string, config: any) {
    const intercept = Object.create(this[symbols.intercept])
    intercept[name] = config
    return this.extend({ [symbols.intercept]: intercept })
  }
}
