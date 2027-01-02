---
description: Write components as functions, objects or classes with configuration schemas, instantiate and dispose them with ctx.use(), and understand scoped ownership through Context.
---

# Components

A `Component` is the primary unit of modularity in Cordis. This page covers how to write components and validate their configuration, how to instantiate and dispose components with `ctx.use()`, and how `Context` organizes components into a tree and scopes their side effects.

## Writing Components

Cordis accepts three component shapes: a function, an object with an `apply` method, or a class. Each shape receives the component's `Context` and its `config` argument, and can declare a configuration schema to validate and normalize incoming configuration.

Exporting a component as a module's default export (`export default`) allows configuration files to load the component directly from a local file or published npm package.

### Function Components

A plain function taking `(ctx, config)` is the simplest shape:

```ts twoslash
import { Context } from 'cordis'

export default function greeter(ctx: Context, config: { prefix: string }) {
  console.log(`${config.prefix} ready`)
}
```

### Object Components

An object component defines an `apply(ctx, config)` method together with optional metadata such as `name`. Use `Component.define()` to define an object component:

```ts twoslash
import { Component } from 'cordis'

export default Component.define({
  name: 'greeter',
  apply(ctx, config: { prefix: string }) {
    console.log(`${config.prefix} ready`)
  },
})
```

### Class Components

Cordis distinguishes class components from function components by JavaScript `class` syntax and instantiates a class component with `new` when the component loads. Metadata properties such as `name` are declared as `static` fields on the class:

```ts twoslash
import { Context } from 'cordis'

export default class Worker {
  static name = 'worker'

  constructor(private ctx: Context, private config: { label: string }) {
    console.log(`${this.config.label} ready`)
  }

  status() {
    return `${this.config.label}: active`
  }
}
```

### Configuration Schema

A component can attach a `schema` property implementing [Standard Schema](https://standardschema.dev/) (supported by libraries such as [Schemastery](https://github.com/shigma/schemastery), [Zod](https://zod.dev/) and [Valibot](https://valibot.dev/)). Cordis validates and normalizes incoming configuration against `schema` before executing the component, and rejects initialization with a [`ValidationError`](api:cordis:ValidationError) if validation fails:

```ts twoslash
import { Component } from 'cordis'
import z from 'schemastery'

const schema = z.object({
  interval: z.number().min(100).default(5000),
})

export default Component.define({
  name: 'poller',
  schema,
  apply(ctx, config) {
    // `config.interval` is validated and defaulted to 5000.
    console.log(`polling every ${config.interval} ms`)
  },
})
```

While `Component.define()` infers `config` automatically from `schema`, the same `schema` property can also be declared as `static schema` on a class component or attached to a function component.

## Using Components

Instantiate a component on a context with `ctx.use(component, config)`, omitting `config` when the component requires no configuration. Every call to `ctx.use()` creates an independent instantiation, so the same component can be instantiated multiple times with different configurations.

`ctx.use()` returns a [`Fiber`](api:cordis:Fiber) representing the instantiation, which exposes two primary operations:

- **Awaiting the fiber (`await fiber`)**: waits for the component to finish loading, resolving to the created instance for a class component or `undefined` otherwise, and rejecting with a [`ValidationError`](api:cordis:ValidationError) if configuration validation fails or with the thrown error if loading fails.
- **Disposing the fiber (`await fiber.dispose()`)**: unloads the component and reverts every side effect registered through its context (such as timers, event listeners and child components), resolving once teardown completes.

```ts twoslash
import { Context } from 'cordis'
class Worker {
  constructor(private ctx: Context, private config: { label: string }) {}
  status() {
    return `${this.config.label}: active`
  }
}
// ---cut---
const ctx = new Context()

const fiber = ctx.use(Worker, { label: 'jobs' })
const worker = await fiber
console.log(worker.status())

await fiber.dispose()
```

If a component throws or rejects during loading, Cordis automatically reverts any side effects registered during that load.

When a component declares a `schema`, `ctx.use()` accepts the schema's input type (allowing `config` to be omitted when the input allows it) while the component receives the validated output type.

## Context

A `Context` is the object through which a component interacts with its environment. Starting from a root context created with `new Context()`, each call to `ctx.use()` derives a distinct child context for that component instantiation, forming a context tree that mirrors the component tree.

### Scoped Ownership

Because each component receives its own context, every side effect registered through a component's context (such as timers and event listeners) belongs to that component and is reverted automatically when the component unloads.

Always interact with Cordis through the `ctx` passed to the current component rather than reusing a parent context, the root context or another component's context. Mixing contexts across components misattributes ownership and scoping, causing side effects to outlive the component that created them or to be reverted when an unrelated component unloads.

### Composing Child Components

Instantiating a child component by calling `ctx.use()` inside a component is itself a side effect on the parent's context. Child components therefore belong to their parent and are disposed automatically when the parent unloads:

```ts twoslash
import { Component, Context } from 'cordis'
declare function greeter(ctx: Context, config: { prefix: string }): void
declare class Worker {
  constructor(ctx: Context, config: { label: string })
}
// ---cut---
export default Component.define({
  name: 'app',
  apply(ctx) {
    ctx.use(greeter, { prefix: 'Hello' })
    ctx.use(Worker, { label: 'jobs' })
  },
})
```
