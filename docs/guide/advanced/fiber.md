---
description: Control component instantiations through fiber lifecycle states, dynamic configuration updates and graceful shutdown.
---

# Fiber

Every call to `ctx.use()` returns a `Fiber`, which represents one instantiation of a component. This page covers fiber lifecycle states, configuration updates and graceful shutdown.

## Lifecycle

A fiber operates as a state machine with eight `FiberState` values:

| State | Settled | `isLive` | `isReady` | Meaning |
| --- | --- | --- | --- | --- |
| `PENDING` | Yes | No | No | Waiting for required services to become available or for other providers to release slots. |
| `VALIDATING` | No | No | No | Waiting for asynchronous configuration validation before loading. |
| `LOADING` | No | Yes | No | Executing the component and its initialization effect. |
| `ACTIVE` | Yes | Yes | Yes | Loaded and providing its services. |
| `UPDATING` | No | Yes | Yes | Validating or applying a configuration update while continuing to provide its services. |
| `UNLOADING` | No | No | No | Waiting for dependent fibers and active tasks, and then reverting registered effects. |
| `FAILED` | Yes | No | No | Configuration validation, loading or updating failed. |
| `DISPOSED` | Yes | No | No | Permanently disposed. |

The diagram below illustrates the transitions between these states. Two groups of transitions are omitted:

- `DISPOSED`: calling `fiber.dispose()` transitions `PENDING`, `VALIDATING` and `FAILED` directly to `DISPOSED`, and transitions any other non-disposed state to `DISPOSED` through `UNLOADING`.
- Bypassing `VALIDATING`: when configuration validation completes synchronously (including when no `schema` is declared) or has already completed, transitions from `PENDING`, `FAILED` or `UNLOADING` enter `LOADING` directly.

<svg viewBox="0 0 680 220" role="img" aria-label="Fiber lifecycle state transitions" style="width: 100%; max-width: 680px; height: auto; display: block; margin: 1.5rem auto;">
  <defs>
    <marker id="fiber-arrow" viewBox="0 0 8 8" refX="2" refY="4" markerWidth="8" markerHeight="8" markerUnits="userSpaceOnUse" orient="auto-start-reverse">
      <path d="M 0 1 L 8 4 L 0 7 z" fill="var(--vp-c-text-2)" />
    </marker>
  </defs>
  <g fill="none" stroke="var(--vp-c-text-2)" stroke-width="1.5">
    <path d="M 76 84 V 48 Q 76 36 88 36 H 196" marker-start="url(#fiber-arrow)" marker-end="url(#fiber-arrow)" />
    <line x1="224" y1="62" x2="224" y2="84" marker-start="url(#fiber-arrow)" marker-end="url(#fiber-arrow)" />
    <line x1="140" y1="110" x2="160" y2="110" marker-start="url(#fiber-arrow)" marker-end="url(#fiber-arrow)" />
    <line x1="316" y1="36" x2="356" y2="36" marker-end="url(#fiber-arrow)" />
    <line x1="300" y1="166" x2="300" y2="62" marker-end="url(#fiber-arrow)" />
    <line x1="380" y1="54" x2="380" y2="158" marker-end="url(#fiber-arrow)" />
    <path d="M 476 36 H 592 Q 604 36 604 48 V 84" marker-end="url(#fiber-arrow)" />
    <line x1="520" y1="110" x2="540" y2="110" marker-start="url(#fiber-arrow)" marker-end="url(#fiber-arrow)" />
    <path d="M 604 128 V 172 Q 604 184 592 184 H 404" marker-end="url(#fiber-arrow)" />
    <path d="M 456 128 V 172 Q 456 184 444 184" />
    <path d="M 284 184 H 88 Q 76 184 76 172 V 136" marker-end="url(#fiber-arrow)" />
    <path d="M 236 184 Q 224 184 224 172 V 136" marker-end="url(#fiber-arrow)" />
  </g>
  <g font-family="var(--vp-font-family-mono)" font-size="12" font-weight="600" text-anchor="middle" dominant-baseline="central">
    <rect x="204" y="18" width="112" height="36" rx="8" fill="var(--vp-c-bg-soft)" stroke="var(--vp-c-border)" stroke-width="1.5" stroke-dasharray="4 3" />
    <text x="260" y="36" fill="var(--vp-c-text-1)">VALIDATING</text>
    <rect x="364" y="18" width="112" height="36" rx="8" fill="var(--vp-c-bg-soft)" stroke="var(--vp-c-border)" stroke-width="1.5" stroke-dasharray="4 3" />
    <text x="420" y="36" fill="var(--vp-c-text-1)">LOADING</text>
    <rect x="20" y="92" width="112" height="36" rx="8" fill="var(--vp-c-bg-soft)" stroke="var(--vp-c-border)" stroke-width="1.5" />
    <text x="76" y="110" fill="var(--vp-c-text-1)">PENDING</text>
    <rect x="168" y="92" width="112" height="36" rx="8" fill="var(--vp-c-bg-soft)" stroke="var(--vp-c-border)" stroke-width="1.5" />
    <text x="224" y="110" fill="var(--vp-c-text-1)">FAILED</text>
    <rect x="400" y="92" width="112" height="36" rx="8" fill="var(--vp-c-bg-soft)" stroke="var(--vp-c-border)" stroke-width="1.5" stroke-dasharray="4 3" />
    <text x="456" y="110" fill="var(--vp-c-text-1)">UPDATING</text>
    <rect x="548" y="92" width="112" height="36" rx="8" fill="var(--vp-c-bg-soft)" stroke="var(--vp-c-border)" stroke-width="1.5" />
    <text x="604" y="110" fill="var(--vp-c-text-1)">ACTIVE</text>
    <rect x="284" y="166" width="112" height="36" rx="8" fill="var(--vp-c-bg-soft)" stroke="var(--vp-c-border)" stroke-width="1.5" stroke-dasharray="4 3" />
    <text x="340" y="184" fill="var(--vp-c-text-1)">UNLOADING</text>
  </g>
</svg>

### Settled and Inertial States

The states divide into **settled** states (solid borders in the diagram above) and **inertial** states (dashed borders). A settled fiber has no lifecycle transition in progress, whereas an inertial fiber is actively transitioning and may move directly into another inertial state before settling.

Use `await fiber` to wait for the fiber to settle when you need the component to be active:

```ts twoslash
import { Context, Service } from 'cordis'
class MyService extends Service {
  constructor(ctx: Context, config: { port: number }) {
    super(ctx, 'myService')
  }
}
declare const ctx: Context
// ---cut---
const fiber = ctx.use(MyService, { port: 8080 })
const instance = await fiber
```

Use `await fiber.settle()` instead to wait for the fiber to settle and inspect the returned snapshot, which includes the data associated with that state. The table below compares the two operations across the settled states:

| State | `await fiber` | `await fiber.settle()` |
| --- | --- | --- |
| `ACTIVE` | Resolves to the class instance or `undefined` for a non-class component | `{ state, value }` |
| `PENDING` | Rejects with a `FiberError` with code `PENDING` and the same `inject` and `provide` lists as the snapshot | `{ state, inject, provide }` |
| `FAILED` | Rejects with the original failure reason | `{ state, reason }` |
| `DISPOSED` | Rejects with a `FiberError` with code `DISPOSED` | `{ state }` |

If the class instance is thenable, `await fiber` unwraps it, while the snapshot retains the instance itself in `value`.

### Liveness and Readiness

Two boolean properties summarize what a fiber can do in its current state:

- **Liveness** (`fiber.isLive`): `true` in `LOADING`, `ACTIVE` and `UPDATING`. Registering new effects or starting new tasks requires the fiber to be live and throws a `FiberError` with code `NOT_LIVE` otherwise.
- **Readiness** (`fiber.isReady`): `true` in `ACTIVE` and `UPDATING`, indicating that services provided by the fiber are available to consumers through `inject` and `ctx.get()`.

## Configuration Updates <Badge type="warning" text="experimental" />

A fiber's configuration can be updated dynamically through `fiber.update()`. By default, an update restarts the fiber with the new configuration, while components can opt into in-place reconciliation through the `update` event of the fiber.

### Triggering an Update

Call `fiber.update(config)` to submit a new configuration to an existing fiber:

```ts twoslash
import { Fiber } from 'cordis'
declare const fiber: Fiber
// ---cut---
await fiber.update({ port: 9090 })
```

Each call starts validating `config` upon submission—synchronously or asynchronously depending on the component's `schema`—and returns a promise that resolves when the request is accepted and rejects on validation failure, superseding or disposal. A failed validation leaves the current configuration intact and does not fail the fiber; await the returned promise to observe the error.

- **Immediate vs. pending requests**: when validation completes synchronously (including when no `schema` is declared), an invalid request rejects immediately, and a valid request is accepted immediately unless the fiber is `LOADING`, `UNLOADING`, or running `update` listeners in `UPDATING`. Otherwise, the request stays pending until validation finishes and the fiber can accept it.
- **Superseding**: among pending requests, the latest valid one wins. A newer valid request can be accepted without waiting for an earlier validation to finish, whereas an earlier valid request waits for newer pending requests to finish validating and remains eligible if they fail; superseded requests reject with an `UpdateSupersededError`.
- **Disposal**: once disposal starts, pending and subsequent requests reject with a `FiberError` with code `DISPOSED`.

Before disposal, how a fiber handles an update depends on its state:

- `VALIDATING`: a valid request can replace the pending configuration before loading begins.
- `ACTIVE`: an accepted request or an asynchronous validation starts `UPDATING` while the current configuration and services remain available; a request that fails validation synchronously is rejected without leaving `ACTIVE`.
- `UPDATING`: only an accepted request dispatches `update`; if all pending requests fail validation, the fiber returns to `ACTIVE` without dispatching `update`. Requests submitted while listeners are running are validated immediately, but acceptance waits for the listeners to finish.
- `LOADING`: validation starts immediately, but acceptance waits until the fiber finishes loading and publishes its services in `ACTIVE`.
- `UNLOADING`: validation starts immediately, but acceptance waits for unloading to finish.
- `PENDING`: validation runs without leaving `PENDING`; an accepted configuration is stored until all service requirements are met.
- `FAILED`: an asynchronous validation transitions the fiber to `VALIDATING` when all service requirements are met; a request that fails validation synchronously is rejected without leaving `FAILED`. Accepting a request clears the failure and moves the fiber to `LOADING` or `PENDING`, depending on whether all service requirements are met.

### Reconciling an Update

Components that can reconcile configuration changes without unloading can listen for the `update` event on their fibers. For example, [`@cordisjs/server-proxy`](https://github.com/cordiverse/cordis/blob/main/packages/server/proxy/src/index.ts) compiles its configuration into a policy object and swaps it in place so registered routes remain mounted across updates:

```ts twoslash
import type { Request } from '@cordisjs/server'
import { Component } from 'cordis'
interface ProxyConfig { target: string }
interface Policy { target: string }
declare function createPolicy(config: ProxyConfig): Policy
declare function forward(req: Request, policy: Policy): Promise<Response>
// ---cut---
export const Proxy = Component.define({
  name: 'server:proxy',
  inject: ['std:server'],
  apply(ctx, config: ProxyConfig) {
    let policy = createPolicy(config)
    ctx.fiber.on('update', (nextConfig: ProxyConfig) => {
      policy = createPolicy(nextConfig)
    })
    ctx.std.server.all('{/*path}', (req) => {
      return forward(req, policy)
    })
  },
})
```

Whether the listener calls `next()` determines how the update completes:

- Omitting `next()`: applies the update in place while the fiber remains ready, keeping dependent components running.
- Calling `next()`: opts out of in-place handling and falls back to a full restart.

## Graceful Shutdown <Badge type="warning" text="experimental" />

When a fiber unloads, asynchronous callbacks registered through effects (such as event listeners or route handlers) may still be in flight. Cordis provides `fiber.task()` to wait for active work to settle and `fiber.signal` to cancel work cooperatively before reverting the fiber's effects.

### Tasks

`fiber.task(callback)` runs `callback` as a task on a live fiber and returns its result. During unloading, Cordis waits for every active task to settle before reverting the fiber's effects:

```ts twoslash
import { Context, EventEmitter } from 'cordis'
declare const ctx: Context
declare function save(data: unknown): Promise<void>
interface Archive extends Pick<EventEmitter<{ sync(url: string): void }>, 'on'> {}
declare module 'cordis' {
  interface Context {
    archive: Archive
  }
}
// ---cut---
ctx.archive.on('sync', async (url) => {
  if (!ctx.fiber.isLive) return
  await ctx.fiber.task(async () => {
    const response = await fetch(url)
    await save(await response.json())
  })
})
```

Caveats:

- Check `ctx.fiber.isLive` before calling `fiber.task()` from asynchronous entry points; calling `fiber.task()` when the fiber is not live throws a `FiberError` with code `NOT_LIVE`.
- A task must not wait for its own fiber to unload or for any cleanup run during unloading; otherwise unloading deadlocks.

### Abort Signal

`fiber.signal` is an [`AbortSignal`](https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal) created each time the fiber enters `LOADING` (and already aborted when the fiber is not live). It aborts synchronously when the fiber starts unloading, or earlier if a restart or disposal interrupts an in-flight load or update.

Cancellation is cooperative: unloading waits for active tasks to settle before reverting effects, and an aborted load or update finishes before unloading begins. Pass `ctx.fiber.signal` to cancellable operations or check `signal.aborted` at checkpoints to stop work early:

```ts twoslash
import { Context, EventEmitter } from 'cordis'
declare const ctx: Context
declare function save(data: unknown): Promise<void>
interface Archive extends Pick<EventEmitter<{ sync(url: string): void }>, 'on'> {}
declare module 'cordis' {
  interface Context {
    archive: Archive
  }
}
// ---cut---
ctx.archive.on('sync', async (url) => {
  if (!ctx.fiber.isLive) return
  await ctx.fiber.task(async () => {
    const { signal } = ctx.fiber
    try {
      const response = await fetch(url, { signal })
      await save(await response.json())
    } catch (error) {
      if (error !== signal.reason) throw error
    }
  })
})
```

During loading or updating, throwing or rejecting with `signal.reason` (for example, via `signal.throwIfAborted()`) is treated as cancellation rather than an error. Because `signal` aborts synchronously during lifecycle transitions, abort listeners must not change the fiber's state (for example, by calling `fiber.restart()` or `fiber.dispose()`).
