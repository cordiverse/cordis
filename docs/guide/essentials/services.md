---
description: Inject typed service dependencies, provide shared capabilities with Service.define() and provide, and understand service availability invariants.
---

# Services

A **service** is a named capability registered on `Context` and consumed reactively by components that declare it as a dependency. This page covers injecting services, providing custom services, and the availability invariants Cordis maintains across providers and consumers.

## Injecting Services

Services are not accessible directly on a plain `Context`. To read a service property on `ctx`, declare it as a dependency through `inject` or `ctx.inject()`; to inspect a service without declaring a dependency, use `ctx.get()`.

### Component-Level `inject`

Declare required service names in `Component.define({ inject })` or as `static inject` on a class component. `Component.define()` narrows `ctx` so declared `inject` services are exposed as read-only properties, while accessing an undeclared service is rejected by TypeScript and at runtime:

```ts twoslash
import { Component } from 'cordis'
declare class Cache {
  get(key: string): string | undefined
  set(key: string, value: string): void
}
declare module 'cordis' {
  interface Services {
    cache: Cache
  }
}
// ---cut---
export default Component.define({
  name: 'consumer',
  inject: ['cache'],
  setup(ctx) {
    ctx.cache.set('greeting', 'hello')
  },
})
```

Child components instantiated inside a parent inherit read-only access to the services declared by their ancestors.

### Scoped Injection

When only part of a component depends on an optional service, call `ctx.inject(names, callback)` (shorthand for `ctx.use({ inject: names, setup: callback })`). The callback runs as a child component whenever all listed services are ready, and its side effects revert automatically whenever any listed service becomes unavailable or the parent component unloads:

```ts twoslash
import { Context } from 'cordis'
declare class Cache {
  get(key: string): string | undefined
  set(key: string, value: string): void
}
declare module 'cordis' {
  interface Services {
    cache: Cache
  }
}
declare const ctx: Context
// ---cut---
ctx.inject(['cache'], (ctx) => {
  console.log('cache ready:', ctx.cache.get('greeting'))
  return () => console.log('cleaning up cache integration')
})
```

### Optional Reads

To read a service without declaring a dependency (for example, on a root context or inside optional logic), call `ctx.get(name)`. `ctx.get(name)` returns the service value when its provider is ready, or `undefined` otherwise:

```ts twoslash
import { Context } from 'cordis'
declare class Cache {
  get(key: string): string | undefined
  set(key: string, value: string): void
}
declare module 'cordis' {
  interface Services {
    cache: Cache
  }
}
declare const ctx: Context
// ---cut---
const cache = ctx.get('cache')
```

Unlike `inject`, `ctx.get()` performs a point-in-time read rather than establishing a reactive dependency. It does not wait for the service to initialize, does not re-run the caller when the service changes, and does not keep the service available during the caller's teardown.

## Providing Services

Cordis maps service names to their types in the `Services` interface exported by `'cordis'`. In TypeScript, each service registers its name and type in that map through [module augmentation](https://www.typescriptlang.org/docs/handbook/declaration-merging.html#module-augmentation) (`declare module 'cordis'`), enabling type checking and `ctx` property completion for `provide`, `inject` and `ctx.get()` in every component that imports the service.

A service can be provided by subclassing `Service.define()` or by declaring `provide` on any component.

### Service Classes

Extend the base class returned by `Service.define({ provide, inject?, schema? })` to implement a class-based service. `Service.define()` registers the instance automatically under the declared `provide` name and exposes typed `this.ctx` (with writable `provide` and read-only `inject` services) and `this.config` properties without requiring a custom constructor:

```ts twoslash
import { Service } from 'cordis'

declare module 'cordis' {
  interface Services {
    cache: Cache
  }
}

export default class Cache extends Service.define({
  provide: 'cache',
}) {
  private entries = new Map<string, string>()

  get(key: string) {
    return this.entries.get(key)
  }

  set(key: string, value: string) {
    this.entries.set(key, value)
  }
}
```

When a service requires setup or teardown effects (such as opening and closing a connection), define `[Component.setup]()` as described in [Components as Effects](./effects.md#components-as-effects).

### Providing Values

Any component can declare `provide` in its metadata and assign values to the declared properties on `ctx` during initialization. `Component.define()` narrows `ctx` so declared `provide` services are writable; a component cannot declare the same service in both `inject` and `provide`:

```ts twoslash
import { Component } from 'cordis'

declare module 'cordis' {
  interface Services {
    env: Record<string, string | undefined>
  }
}

export default Component.define({
  name: 'env',
  provide: ['env'],
  setup(ctx) {
    ctx.env = Object.freeze({ ...process.env })
  },
})
```

For inline provision inside an existing component, `ctx.provide(names, callback)` is shorthand for `ctx.use({ provide: names, setup: callback })`:

```ts twoslash
import { Context } from 'cordis'
declare module 'cordis' {
  interface Services {
    env: Record<string, string | undefined>
  }
}
declare const ctx: Context
// ---cut---
ctx.provide(['env'], (ctx) => {
  ctx.env = Object.freeze({ ...process.env })
})
```

### Callable Services <Badge type="warning" text="experimental" />

A `Service` subclass that defines `[Service.invoke]()` becomes directly callable as a function while retaining its methods:

```ts twoslash
import { Service } from 'cordis'

declare module 'cordis' {
  interface Services {
    formatter: Formatter
  }
}

export default interface Formatter {
  (input: string): string
}

export default class Formatter extends Service.define({
  provide: 'formatter',
}) {
  [Service.invoke](input: string) {
    return input.trim()
  }

  upper(input: string) {
    return this[Service.invoke](input).toUpperCase()
  }
}
```

Consumers that inject `formatter` can invoke `ctx.formatter` directly as a function or call its methods:

```ts twoslash
import { Component } from 'cordis'
declare interface Formatter {
  (input: string): string
  upper(input: string): string
}
declare module 'cordis' {
  interface Services {
    formatter: Formatter
  }
}
// ---cut---
export default Component.define({
  name: 'printer',
  inject: ['formatter'],
  setup(ctx) {
    console.log(ctx.formatter(' hello '))       // 'hello'
    console.log(ctx.formatter.upper(' hello ')) // 'HELLO'
  },
})
```

## Availability Invariants

Declaring services through `provide` and `inject` lets Cordis maintain four availability invariants across providers and consumers, freeing application code from manual startup ordering and teardown coordination:

- **Readiness before publication**: a service is not exposed to consumers until its providing component finishes loading (including any `[Component.setup]()` setup), at which point the provider's fiber is ready (`fiber.isReady === true`). Inside a consumer, every injected service on `ctx` is guaranteed to be initialized before the consumer runs.
- **Order-independent instantiation**: components can be instantiated in any order. A consumer instantiated before its provider waits until every required service becomes ready and then activates automatically.
- **Exclusive ownership**: at most one active provider owns a given service name in a scope. Another component declaring the same `provide` name waits until the current provider is disposed.
- **Usability through teardown and reactive reload**: every injected service remains usable on `ctx` throughout a dependent's teardown. When a provider restarts or is replaced by another provider, dependent components automatically unload and re-run against the new service instance.
