import type { StandardSchemaV1 } from '@standard-schema/spec'
import { Component, Context, Fiber, Service } from '../src/index.ts'

interface AlphaIntercept {
  prefix?: string
}

interface AlphaService extends Service<Context, AlphaIntercept> {
  ping(): string
}

interface BetaService {
  count: number
}

interface GammaIntercept {
  level?: number
}

interface GammaService extends Service<Context, GammaIntercept> {
  run(): void
}

declare module '../src/index.ts' {
  interface Services {
    alpha: AlphaService
    'std:beta': BetaService
    gamma: GammaService
  }
}

declare const portSchema: StandardSchemaV1<{ port?: number }, { port: number }>
declare const requiredPortSchema: StandardSchemaV1<{ port: number }, { port: number }>
declare const interceptSchema: StandardSchemaV1<{ prefix?: string }, { prefix: string }>

// 1. Minimal Context
export function checkMinimalContext() {
  const root = new Context()

  // @ts-expect-error services are not directly accessible on minimal Context
  void root.alpha
  // @ts-expect-error std services are not directly accessible on minimal Context
  void root.std.beta

  const a: AlphaService | undefined = root.get('alpha')
  const b: BetaService | undefined = root.get('std:beta')
  void a
  void b

  root.intercept('alpha', { prefix: 'ok' })
}

// 2. Context.Inject, ctx.inject(), ctx.provide() and ctx.isolate()
export function checkInject(
  both: Context.Inject<'alpha' | 'std:beta'>,
) {
  both.alpha.ping().toUpperCase()
  both.std.beta.count.toFixed()
  // @ts-expect-error undeclared service is not accessible on Context.Inject
  void both.gamma

  const isoBeta = both.isolate('std:beta')
  isoBeta.alpha.ping()
  // @ts-expect-error isolated std service is removed from both ctx and ctx.std
  void isoBeta.std.beta
  // @ts-expect-error injected alpha stays readonly after isolate
  isoBeta.alpha = both.alpha

  const isoAlpha = both.isolate('alpha')
  isoAlpha.std.beta.count.toFixed()
  // @ts-expect-error isolated service is removed
  void isoAlpha.alpha
  // @ts-expect-error injected std.beta stays readonly after isolate
  isoAlpha.std.beta = both.std.beta

  const dynName: string = 'alpha'
  const isoDyn = both.isolate(dynName)
  Context.extend(isoDyn)
  // @ts-expect-error dynamic isolate strips all injected services
  void isoDyn.alpha

  // Read/write capability transitions across child contexts
  const mixed = null as unknown as Context.Inject<'alpha', 'std:beta'>

  // Context.extend() preserves (I, P)
  const extended = Context.extend(mixed)
  extended.alpha.ping()
  extended.std.beta = mixed.std.beta
  // @ts-expect-error extend keeps injected service readonly
  extended.alpha = mixed.alpha

  // intercept() preserves (I, P)
  const intercepted = mixed.intercept('alpha', { prefix: 'x' })
  intercepted.alpha.ping()
  intercepted.std.beta = mixed.std.beta
  // @ts-expect-error intercept keeps injected service readonly
  intercepted.alpha = mixed.alpha

  // isolate(K) preserves (I - K, P - K)
  const isoReadonly = mixed.isolate('alpha')
  isoReadonly.std.beta = mixed.std.beta
  // @ts-expect-error isolated readonly key is removed
  void isoReadonly.alpha
  const isoWritable = mixed.isolate('std:beta')
  isoWritable.alpha.ping()
  // @ts-expect-error isolated writable key is removed
  void isoWritable.std.beta
  // @ts-expect-error surviving injected key remains readonly
  isoWritable.alpha = mixed.alpha

  // [Context.root] resets to (empty, empty)
  const rootRef = mixed[Context.root]
  // @ts-expect-error root does not inherit injected services
  void rootRef.alpha
  // @ts-expect-error root does not inherit provided services
  void rootRef.std.beta

  // inject(D) produces (I U P U D, empty): provided keys lose write access across fiber boundary
  mixed.inject(['gamma'], (child) => {
    child.alpha.ping()
    child.std.beta.count.toFixed()
    child.gamma.run()
    // @ts-expect-error injected key stays readonly
    child.alpha = mixed.alpha
    // @ts-expect-error parent provided key is demoted to readonly across inject()
    child.std.beta = mixed.std.beta
    // @ts-expect-error newly injected key is readonly
    child.gamma = child.gamma
  })

  // provide(Q) produces ((I U P) - Q, Q)
  const provider: Fiber<void> = mixed.provide(['gamma'], (child) => {
    child.alpha.ping()
    child.std.beta.count.toFixed()
    child.gamma = child.gamma
    // @ts-expect-error inherited injections remain readonly
    child.alpha = mixed.alpha
    // @ts-expect-error inherited provisions are readonly across provide()
    child.std.beta = mixed.std.beta
  })
  void provider

  // use() without provide demotes parent provided keys to readonly
  mixed.use((child) => {
    child.alpha.ping()
    child.std.beta.count.toFixed()
    // @ts-expect-error parent provided key is demoted to readonly across use()
    child.std.beta = mixed.std.beta
  })

  // use({ inject: D, provide: Q }) produces ((I U P U D) - Q, Q)
  mixed.use({
    inject: ['gamma'],
    provide: ['alpha'],
    apply(child) {
      child.alpha = mixed.alpha
      child.std.beta.count.toFixed()
      child.gamma.run()
      // @ts-expect-error parent provided key not in Q is demoted to readonly
      child.std.beta = mixed.std.beta
      // @ts-expect-error injected key D is readonly
      child.gamma = child.gamma
    },
  })

  const root = new Context()
  root.inject(['alpha'], (ctx) => {
    ctx.alpha.ping()
    // @ts-expect-error injected service is readonly
    ctx.alpha = both.alpha
    // @ts-expect-error std:beta was not injected in outer scope
    void ctx.std.beta

    ctx.inject(['std:beta'], (inner) => {
      inner.alpha.ping()
      inner.std.beta.count.toFixed()
      // @ts-expect-error outer injected service stays readonly
      inner.alpha = both.alpha
      // @ts-expect-error inner injected std service is readonly
      inner.std.beta = both.std.beta
      // @ts-expect-error gamma was not injected in either scope
      void inner.gamma
    })
  })

  root.inject({ alpha: { prefix: 'x' }, 'std:beta': null }, (ctx) => {
    ctx.alpha.ping()
    ctx.std.beta.count.toFixed()
  })

  // @ts-expect-error inject map metadata must match service metadata type
  root.inject({ alpha: { prefix: 123 } }, () => {})

  // @ts-expect-error unknown key in object inject is rejected
  root.inject({ alpha: null, nonexistent: null }, () => {})

  // @ts-expect-error unknown service name is rejected
  root.inject(['nonexistent'], () => {})
  // @ts-expect-error mixed valid and invalid service names are rejected
  root.inject(['alpha', 'nonexistent'], () => {})

  const dynamicDeps: string[] = ['alpha']
  // @ts-expect-error unnarrowed string[] is rejected by ctx.inject
  root.inject(dynamicDeps, () => {})

  // @ts-expect-error even a single provision requires an array
  root.provide('alpha', () => {})
  // @ts-expect-error component metadata requires an array
  root.use({ provide: 'alpha', apply() {} })
  // @ts-expect-error all provided service names must be known
  root.provide(['alpha', 'nonexistent'], () => {})
  // @ts-expect-error unnarrowed string[] is rejected by ctx.provide
  root.provide(dynamicDeps, () => {})
  // @ts-expect-error a callback is required
  root.provide(['alpha'])
  // @ts-expect-error ctx.provide does not accept a raw service value
  root.provide(['std:beta'], { count: 1 })
}

// 3. Component.define
export function checkComponentDefine() {
  const root = new Context()

  const noConfigOneArg = Component.define({
    inject: ['alpha'],
    apply(ctx) {
      ctx.alpha.ping()
      // @ts-expect-error uninjected service is denied in Component.define
      void ctx.gamma
    },
  })
  root.use(noConfigOneArg)
  root.use(noConfigOneArg, { anything: true })

  const noConfigTwoArg = Component.define({
    apply(_ctx, config) {
      const check: unknown = config
      void check
    },
  })
  root.use(noConfigTwoArg)
  root.use(noConfigTwoArg, 42)

  const annotatedConfig = Component.define({
    inject: ['alpha'],
    apply(ctx, config: { host: string }) {
      ctx.alpha.ping()
      config.host.toUpperCase()
    },
  })
  root.use(annotatedConfig, { host: 'localhost' })
  // @ts-expect-error missing required annotated config
  root.use(annotatedConfig)
  // @ts-expect-error wrong annotated config property type
  root.use(annotatedConfig, { host: 123 })

  const schemaComponent = Component.define({
    inject: ['alpha'],
    schema: portSchema,
    apply(ctx, config) {
      ctx.alpha.ping()
      const port: number = config.port
      port.toFixed()
    },
  })
  root.use(schemaComponent)
  root.use(schemaComponent, {})
  root.use(schemaComponent, { port: 8080 })
  // @ts-expect-error schema input type rejects non-number port
  root.use(schemaComponent, { port: '8080' })

  const requiredSchemaComponent = Component.define({
    schema: requiredPortSchema,
    apply(_ctx, config) {
      config.port.toFixed()
    },
  })
  root.use(requiredSchemaComponent, { port: 8080 })
  // @ts-expect-error required schema config cannot be omitted
  root.use(requiredSchemaComponent)

  const schemaOneArg = Component.define({
    schema: portSchema,
    apply(_ctx) {},
  })
  root.use(schemaOneArg)
  root.use(schemaOneArg, {})
  // @ts-expect-error the schema constrains input even when the callback only takes a context
  root.use(schemaOneArg, { port: 'bad' })

  // @ts-expect-error Component.define requires an array even for one service
  Component.define({ provide: 'alpha', apply() {} })

  const singleProvide = Component.define({
    provide: ['alpha'],
    inject: ['std:beta'],
    apply(ctx) {
      ctx.alpha.ping()
      ctx.alpha = ctx.alpha
      ctx.std.beta.count.toFixed()
      // @ts-expect-error injected service is readonly while provided service is writable
      ctx.std.beta = { count: 1 }
      // @ts-expect-error unprovided and uninjected service is denied
      void ctx.gamma
    },
  })
  root.use(singleProvide)
  // @ts-expect-error Component.define makes the callback readonly
  singleProvide.apply = () => {}

  const multiProvide = Component.define({
    provide: ['alpha', 'std:beta'],
    apply(ctx) {
      ctx.alpha.ping()
      ctx.std.beta.count.toFixed()
      ctx.std.beta = { count: 2 }
      // @ts-expect-error unprovided service is denied
      void ctx.gamma
    },
  })
  root.use(multiProvide)

  Component.define({
    provide: ['alpha'],
    // @ts-expect-error array inject cannot request the provided service
    inject: ['alpha'],
    apply() {},
  })

  Component.define({
    provide: ['alpha'],
    // @ts-expect-error map inject cannot include a provided key alongside valid keys
    inject: { gamma: null, alpha: null },
    apply() {},
  })

  Component.define({
    provide: ['alpha', 'std:beta'],
    // @ts-expect-error array inject must exclude every provided key
    inject: ['gamma', 'std:beta'],
    apply() {},
  })

  Component.define({
    provide: ['alpha', 'std:beta'],
    // @ts-expect-error map inject must exclude every provided key
    inject: { gamma: null, 'std:beta': null },
    apply() {},
  })

  Component.define({
    // @ts-expect-error unknown service name in provide is rejected
    provide: ['nonexistent'],
    apply() {},
  })

  Component.define({
    // @ts-expect-error unknown key in Component.define object inject is rejected
    inject: { alpha: null, nonexistent: null },
    apply() {},
  })

  // @ts-expect-error schema output must match the annotated config parameter
  Component.define({
    schema: portSchema,
    apply(_ctx, config: { wrong: string }) {
      void config.wrong
    },
  })

  Component.define({
    name: 'this-check',
    apply(_ctx) {
      // @ts-expect-error the callback has this: void because it is invoked detached
      void this.name
    },
  })

  // @ts-expect-error excess property typo is rejected
  Component.define({
    config: portSchema,
    apply() {},
  })

  // @ts-expect-error deprecated Config is rejected on Component.define
  Component.define({
    Config: portSchema,
    apply() {},
  })

  // Nested root.use(Component.define(...)) keeps ctx narrow
  root.use(Component.define({
    inject: ['alpha'],
    apply(ctx, config: { host: string }) {
      ctx.alpha.ping()
      config.host.toUpperCase()
      // @ts-expect-error uninjected service is denied in nested Component.define
      void ctx.gamma
    },
  }), { host: 'localhost' })
}

export function checkComponentSetup() {
  const root = new Context()
  const plugin = Component.define({
    inject: ['alpha'],
    provide: ['std:beta'],
    schema: requiredPortSchema,
    setup(ctx, config) {
      ctx.alpha.ping()
      ctx.std.beta = { count: config.port }
      // @ts-expect-error setup only sees declared services
      void ctx.gamma
      return config.port
    },
  })
  const result: ReturnType<typeof plugin.setup> = 1
  void result
  root.use(plugin, { port: 1 })
  // @ts-expect-error required schema input
  root.use(plugin)
  root.use({
    inject: ['gamma'],
    setup(ctx) {
      ctx.gamma.run()
      // @ts-expect-error setup context is narrowed
      void ctx.alpha
    },
  })

  const dual = {
    apply(_ctx: Context, config: number) {},
    setup(_ctx: Context, config: string) {},
  }
  root.use(dual, 1)
  // @ts-expect-error the legacy entry determines the configuration even when setup is present
  root.use(dual, 'wrong')

  abstract class Parent extends Component.define({ inject: ['alpha'] }) {
    protected ping() {
      return this.ctx.alpha.ping()
    }
  }
  const Base = Parent.define({ provide: ['std:beta'], schema: requiredPortSchema })
  class Child extends Base.define({ inject: { gamma: { level: 1 } } }) {
    [Component.setup]() {
      this.ping().toUpperCase()
      this.ctx.alpha.ping()
      this.ctx.gamma.run()
      this.ctx.std.beta = { count: this.config.port }
      // @ts-expect-error inherited injected services remain readonly
      this.ctx.alpha = this.ctx.alpha
      // @ts-expect-error inherited schema output is preserved
      this.config.port.toUpperCase()
    }
  }
  const fiber: Fiber<Child> = root.use(Child, { port: 1 })
  void fiber
  // @ts-expect-error inherited schema requires a config
  root.use(Child)
  // @ts-expect-error cannot provide an inherited dependency
  Parent.define({ provide: ['alpha'] })
  // @ts-expect-error cannot inject an inherited provision
  Base.define({ inject: ['std:beta'] })
  // @ts-expect-error child schema must preserve the parent output
  Base.define({ schema: interceptSchema })
  // @ts-expect-error base class declarations omit name because subclasses override it
  Component.define({ name: 'ignored', inject: ['alpha'] })
}

// 4. Context.use contextual typing
export function checkContextUse() {
  const root = new Context()

  root.use((ctx) => {
    // @ts-expect-error inline function on minimal Context denies uninjected services
    void ctx.alpha
  })

  root.inject(['alpha'], (ctx) => {
    ctx.use((child) => {
      child.alpha.ping()
      // @ts-expect-error inline child function inherits outer ctx only
      void child.gamma
    })

    ctx.use({
      inject: ['std:beta'],
      schema: portSchema,
      apply(child, config) {
        child.alpha.ping()
        child.std.beta.count.toFixed()
        const port: number = config.port
        port.toFixed()
        // @ts-expect-error gamma was not injected
        void child.gamma
      },
    })

    // Deprecated Config remains supported on Context.use
    ctx.use({
      inject: ['std:beta'],
      Config: portSchema,
      apply(child, config) {
        child.alpha.ping()
        child.std.beta.count.toFixed()
        const port: number = config.port
        port.toFixed()
      },
    })
  })

  // Inline object with unknown inject key stays narrow and does not leak Context & Services
  root.use({
    inject: ['nonexistent'],
    apply(ctx) {
      // @ts-expect-error alpha is not leaked on unknown inject key
      void ctx.alpha
    },
  })

  // Widened object inject (Record<string, any>) does not leak all ServiceKeys
  const dynamicInjectMap: Record<string, any> = { alpha: null }
  root.use({
    inject: dynamicInjectMap,
    apply(ctx) {
      // @ts-expect-error widened inject object does not leak services
      void ctx.alpha
    },
  })

  // Inline function and object preserve contextual typing and config checks when options are passed
  root.use((ctx) => {
    // @ts-expect-error minimal ctx with options
    void ctx.alpha
  }, undefined, { commit() {} })

  root.use({
    inject: ['alpha'],
    schema: requiredPortSchema,
    apply(ctx, config) {
      ctx.alpha.ping()
      config.port.toFixed()
      // @ts-expect-error gamma was not injected
      void ctx.gamma
    },
  }, { port: 8080 }, { commit() {} })

  // Function with manual schema and deprecated Config property
  function fnWithSchema(_ctx: Context, config: { port: number }) {
    config.port.toFixed()
  }
  fnWithSchema.schema = portSchema
  root.use(fnWithSchema)
  root.use(fnWithSchema, {})
  root.use(fnWithSchema, { port: 8080 }, { commit() {} })
  // @ts-expect-error manual function schema input type is enforced
  root.use(fnWithSchema, { port: 'bad' })

  function fnWithLegacyConfig(_ctx: Context, config: { port: number }) {
    config.port.toFixed()
  }
  fnWithLegacyConfig.Config = portSchema
  root.use(fnWithLegacyConfig)
  root.use(fnWithLegacyConfig, {})
  // @ts-expect-error manual function legacy Config input type is enforced
  root.use(fnWithLegacyConfig, { port: 'bad' })

  // Function and class with non-const inject fall through to Component overload without being hijacked by Object
  function fnNonConst(ctx: Context.Inject<'alpha'>, config: { port: number }) {
    ctx.alpha.ping()
    config.port.toFixed()
  }
  fnNonConst.inject = ['alpha']
  const fnFiber: Fiber<void> = root.use(fnNonConst, { port: 8080 })
  void fnFiber
  // @ts-expect-error missing required config on non-const inject function
  root.use(fnNonConst)
  // @ts-expect-error wrong config type on non-const inject function
  root.use(fnNonConst, { port: 'bad' })

  class ClsNonConst {
    static inject = ['alpha']
    constructor(ctx: Context.Inject<'alpha'>, config: { port: number }) {
      ctx.alpha.ping()
      config.port.toFixed()
    }
  }
  const clsFiber: Fiber<ClsNonConst> = root.use(ClsNonConst, { port: 8080 }, { commit() {} })
  void clsFiber
  // @ts-expect-error missing required config on non-const inject class
  root.use(ClsNonConst)
  // @ts-expect-error wrong config type on non-const inject class
  root.use(ClsNonConst, { port: 'bad' })

  // Weak and strong Component variables
  const weakComp = null as unknown as Component
  root.use(weakComp)
  root.use(weakComp, { anything: true }, { commit() {} })

  const strongComp = null as unknown as Component<Context.Inject<'alpha'>, { port: number }>
  root.use(strongComp, { port: 8080 })
  // @ts-expect-error missing required config on strong Component
  root.use(strongComp)
  // @ts-expect-error wrong config type on strong Component
  root.use(strongComp, { port: 'bad' })

  const strongSchemaComp = null as unknown as Component<Context.Inject<'alpha'>, { port?: number }, { port: number }>
  root.use(strongSchemaComp)
  root.use(strongSchemaComp, {})
  // @ts-expect-error schema input type S is enforced on Component<C, S, T>
  root.use(strongSchemaComp, { port: 'bad' })

  // Inherited function properties do not make unrelated functions or classes valid components.
  // @ts-expect-error arbitrary function is not a Component
  root.use((x: number) => x + 1)
  class BadClass {
    constructor(public x: number) {}
  }
  // @ts-expect-error arbitrary class is not a Component
  root.use(BadClass)
}

// 5. Service<C, T> and Service.define
export function checkServiceDefine() {
  const root = new Context()

  class AlphaImpl extends Service.define({
    provide: 'alpha',
    inject: ['std:beta'],
    schema: portSchema,
    interceptSchema,
  }) {
    ping() {
      const port: number = this.config.port
      const count: number = this.ctx.std.beta.count
      const intercept: { prefix: string } = this[Service.resolveIntercept]()
      // @ts-expect-error uninjected service is denied in Service.define subclass
      void this.ctx.gamma
      return `${intercept.prefix}:${port}:${count}`
    }
  }

  const fiber: Fiber<AlphaImpl> = root.use(AlphaImpl)
  void fiber
  const provideAlpha: readonly ['alpha'] = AlphaImpl.provide
  const injectBeta: readonly ['std:beta'] = AlphaImpl.inject
  void provideAlpha
  void injectBeta
  root.use(AlphaImpl, {})
  root.use(AlphaImpl, { port: 3000 })
  // @ts-expect-error Service.define schema input type is enforced
  root.use(AlphaImpl, { port: 'bad' })
  // @ts-expect-error interceptSchema is not exposed on the returned constructor
  void AlphaImpl.interceptSchema

  Service.define({
    provide: 'alpha',
    // @ts-expect-error deprecated Config is rejected on Service.define
    Config: portSchema,
  })

  const checkProtected = (instance: AlphaImpl) => {
    // @ts-expect-error config is protected on Service.Defined
    void instance.config
  }
  void checkProtected

  class GammaImpl extends Service.define({
    provide: 'gamma',
  })<GammaIntercept> {
    constructor(ctx: Context.Inject<never, 'gamma'>, config?: unknown) {
      super(ctx, config)
    }

    run() {
      const meta: GammaIntercept = this[Service.resolveIntercept]()
      const cfg: unknown = this.config
      // @ts-expect-error uninjected service is denied
      void this.ctx.alpha
      void meta
      void cfg
    }
  }

  root.use(GammaImpl)
  root.use(GammaImpl, { extra: 1 })

  class ManualService extends Service<Context.Inject<'alpha'>, AlphaIntercept> {
    constructor(ctx: Context.Inject<'alpha'>) {
      super(ctx, 'gamma')
    }

    check() {
      this.ctx.alpha.ping()
      const meta: AlphaIntercept = this[Service.resolveIntercept]()
      // @ts-expect-error uninjected service is denied in Service<C, T>
      void this.ctx.gamma
      void meta
    }
  }
  void ManualService

  // Service.define rejects object inject overlapping with provide
  Service.define({
    provide: 'alpha',
    // @ts-expect-error object inject cannot overlap with provide
    inject: { alpha: null },
  })

  // Service.define with widened string provide does not leak all ServiceKeys onto this.ctx
  const dynamicProvide: string = 'alpha'
  class DynamicService extends Service.define({ provide: dynamicProvide }) {
    check() {
      // @ts-expect-error widened provide string does not grant service access
      void this.ctx.alpha
    }
  }
  void DynamicService
}
