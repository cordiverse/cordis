---
description: Register side effects with ctx.effect(), control their disposal and failures, and understand how components run as effects.
---

# Effects

`ctx.effect()` is the single primitive for creating and managing side effects in Cordis. Every Cordis API that produces a side effect is built on `ctx.effect()`, ensuring that all side effects are tracked and reverted consistently. This page covers how to register effects, how to control their lifecycle and failures, and how effects relate to components.

## Registering Effects

`ctx.effect(setup)` runs `setup` immediately and collects any teardown functions that `setup` returns or yields, so the effect can be disposed either manually, or automatically when the component is disposed. `setup` can take various forms depending on whether the effect is synchronous or asynchronous, and whether it involves one step or several.

### Functions

In the simplest form, `setup` runs synchronously and returns a teardown function:

```ts twoslash
import { Context } from 'cordis'
declare const ctx: Context
// ---cut---
ctx.effect(() => {
  const timer = setInterval(() => {
    console.log('tick')
  }, 1000)
  return () => clearInterval(timer)
}, 'heartbeat')
```

### Async Functions

Both setup and teardown can be asynchronous. When `setup` returns a [`Promise`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise), Cordis waits for the promise to resolve before collecting the teardown function; if the teardown function itself returns a [`Promise`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise), Cordis awaits that promise during disposal:

```ts twoslash
import { Context } from 'cordis'
declare const ctx: Context
declare function openConnection(): Promise<{ close(): Promise<void> }>
// ---cut---
ctx.effect(async () => {
  const connection = await openConnection()
  return async () => {
    await connection.close()
  }
}, 'db-connection')
```

### Generators

When an effect acquires several resources in sequence, `setup` can be a generator function (or return any sync iterable) that yields each teardown function immediately after acquiring the corresponding resource. During disposal, Cordis runs the yielded teardown functions serially in reverse (LIFO) order:

```ts twoslash
import { Context } from 'cordis'
declare const ctx: Context
declare function acquireLock(): { release(): void }
declare function openFile(): { close(): void }
// ---cut---
ctx.effect(function* () {
  const lock = acquireLock()
  yield () => lock.release()

  const file = openFile()
  yield () => file.close()
}, 'locked-file')
```

### Async Generators

Asynchronous steps and multi-step sequences combine in an `async function*` generator (or any async iterable), mixing synchronous and asynchronous setup and teardown steps freely. If disposal begins before the iterator finishes, Cordis closes the iterator via `return()` and runs every teardown function yielded so far in reverse order:

```ts twoslash
import { Context } from 'cordis'
declare const ctx: Context
declare function acquireLock(): { release(): void }
declare function openConnection(): Promise<{ close(): Promise<void> }>
// ---cut---
ctx.effect(async function* () {
  const lock = acquireLock()
  yield () => lock.release()

  const connection = await openConnection()
  yield async () => await connection.close()
}, 'locked-connection')
```

## Controlling Effects

Every call to `ctx.effect()` returns a handle for controlling the effect: stopping it early, observing setup completion and failures, and inspecting suppressed errors when multiple teardown functions fail.

### Stopping an Effect

Calling the returned `dispose` function starts disposal immediately and detaches the effect from the component once disposal settles:

```ts twoslash
import { Context } from 'cordis'
declare const ctx: Context
// ---cut---
const dispose = ctx.effect(() => {
  const timer = setInterval(() => console.log('tick'), 1000)
  return () => clearInterval(timer)
})

dispose()
```

Disposal runs at most once even if `dispose()` is called multiple times. When setup or teardown is asynchronous, `dispose()` returns a [`Promise`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise) that settles once disposal finishes, and subsequent calls return the same promise so every caller can await the ongoing disposal.

If a teardown function fails, calling `dispose()` propagates the error to the caller, throwing synchronously when both setup and teardown are synchronous or rejecting the returned promise when either is asynchronous. During automatic component disposal, Cordis reports teardown errors through the `error` event of the component registry instead, so other effects on the component still revert.

### Observing Setup

How setup completion and setup failures are observed depends on whether `setup` is synchronous or asynchronous:

- **Synchronous setup**: runs immediately during `ctx.effect()`. If `setup` throws synchronously, `ctx.effect()` throws that error directly and does not register the effect. Any teardown functions yielded before the throw are rolled back in reverse order; rollback errors are logged, and any asynchronous rollback is still awaited when the component is disposed.
- **Asynchronous setup**: does not throw from `ctx.effect()`. Instead, the returned handle is also a [`Promise`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise). Awaiting the handle waits until setup settles, resolving to a `dispose` function sharing the same disposal on success, or rejecting with the setup error on failure after rolling back any teardown functions collected so far.

```ts twoslash
import { Context } from 'cordis'
declare const ctx: Context
declare function openConnection(): Promise<{ close(): Promise<void> }>
// ---cut---
const handle = ctx.effect(async () => {
  const connection = await openConnection()
  return () => connection.close()
})

const dispose = await handle
await dispose()
```

Calling `handle()` while asynchronous setup is still in flight waits for setup to finish and then disposes the effect. Calling `handle()` or `dispose()` propagates only teardown or rollback errors and does not rethrow setup errors.

### Suppressed Errors

When a teardown function fails, Cordis still runs every remaining teardown function in the effect. If multiple teardown functions fail during disposal, Cordis combines the errors into a [`SuppressedError`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/SuppressedError) chain, where `error` holds the newer failure and `suppressed` holds the earlier one:

```ts twoslash
import assert from 'node:assert'
import { Context } from 'cordis'
declare const ctx: Context
// ---cut---
const dispose = ctx.effect(function* () {
  yield () => { throw new Error('first') }
  yield () => { throw new Error('second') }
  yield () => { throw new Error('third') }
})

try {
  dispose()
} catch (e) {
  // Teardown functions run in reverse order.
  assert(e instanceof SuppressedError)
  assert.equal(e.error.message, 'first')
  assert(e.suppressed instanceof SuppressedError)
  assert.equal(e.suppressed.error.message, 'second')
  assert.equal(e.suppressed.suppressed.message, 'third')
}
```

## Effects and Components

Components build directly on the effect model: a component's body is itself an effect, and whether teardowns run concurrently or serially depends on whether they are yielded from an iterator.

### Components as Effects

A function component, an object component's `setup()` method, and a class component's `[Component.setup]()` method are all executed as effects. Any component can therefore return a teardown function, be `async`, or return a sync or async iterator, following the same setup, rollback and disposal semantics as `ctx.effect()`:

```ts twoslash
import { Context } from 'cordis'
declare function openDatabase(): Promise<{ close(): Promise<void> }>
declare function startServer(db: { close(): Promise<void> }): Promise<{ close(): Promise<void> }>
// ---cut---
export default async function* app(ctx: Context) {
  const db = await openDatabase()
  yield () => db.close()

  const server = await startServer(db)
  yield () => server.close()
}
```

Because a class constructor cannot run as an effect (it must be synchronous and constructs the instance rather than returning a teardown function or an iterator), a class component uses `[Component.setup]()` for effect-based setup and teardown. Cordis invokes `[Component.setup]()` immediately after construction and executes the method as an effect:

```ts twoslash
import { Component, Context } from 'cordis'
declare function openConnection(url: string): Promise<{ close(): Promise<void> }>
// ---cut---
export default class Worker {
  constructor(private ctx: Context, private config: { url: string }) {}

  async [Component.setup]() {
    const connection = await openConnection(this.config.url)
    return () => connection.close()
  }
}
```

### Concurrent and Serial Teardown

At the component level, effects registered through `ctx.effect()` are unordered with respect to one another; only teardown functions yielded from the same iterator have a guaranteed execution order:

- **Concurrent teardown**: effects attached directly to a component, whether created during initialization or later at runtime, run concurrently when the component is disposed without waiting for one another to finish.
- **Serial teardown**: teardown functions yielded from a single iterator effect run serially in reverse (LIFO) order, so each teardown finishes before the previous one starts.

To enforce serial teardown across separate `ctx.effect()` calls on the same component, yield each returned `dispose` function inside an iterator effect or a generator component. Yielding a `dispose` function moves that effect out of the component's concurrent disposal set into the enclosing iterator, so the inner effect runs serially with the iterator's other teardowns and reverts whenever the enclosing effect is stopped:

```ts twoslash
import { Context } from 'cordis'
declare const ctx: Context
declare function openDatabase(): { close(): Promise<void> }
declare function startWorker(): { drain(): Promise<void> }
// ---cut---
function connectDatabase(ctx: Context) {
  return ctx.effect(async () => {
    const db = await openDatabase()
    return () => db.close()
  })
}

function launchWorker(ctx: Context) {
  return ctx.effect(() => {
    const worker = startWorker()
    return async () => await worker.drain()
  })
}

// Ensures `worker.drain()` settles before `db.close()` starts.
const stop = ctx.effect(function* () {
  yield connectDatabase(ctx)
  yield launchWorker(ctx)
})

await stop()
```
