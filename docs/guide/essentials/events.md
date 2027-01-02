---
description: Define typed event emitters with EventEmitter, subscribe with automatic cleanup and dispatch across five execution modes.
---

# Events

`EventEmitter` provides typed event subscription and dispatch whose listeners are removed automatically when their owning component unloads. This page covers defining event emitters, subscribing to events, and choosing a dispatch mode.

## Defining Events

An `EventEmitter` takes an event map interface that types each event name (string or symbol), its parameters and its return value. You can instantiate an `EventEmitter` directly on a `Context` or expose subscription methods on a service class.

### Creating an Emitter

Create an `EventEmitter` scoped to a `Context` by passing `ctx` to `new EventEmitter<E>(ctx)`:

```ts twoslash
import { Context, EventEmitter } from 'cordis'

export interface AppEvents {
  'user/login'(userId: string): void
  'request/validate'(payload: unknown): Promise<string | undefined>
  'data/transform'(input: string, next: () => string): string
}

export default function app(ctx: Context) {
  const events = new EventEmitter<AppEvents>(ctx)
  events.emit('user/login', 'alice')
}
```

### Exposing Events on a Service

A service commonly keeps its `EventEmitter` private so only the service dispatches events, while forwarding subscription methods (such as `on` and `once`) onto the service class with `mixin()` and interface merging:

```ts twoslash
import { EventEmitter, mixin, Service } from 'cordis'

export interface BrokerEvents {
  message(topic: string, payload: string): void
}

export default interface Broker
  extends Pick<EventEmitter<BrokerEvents>, 'on' | 'once'> {}

export default class Broker extends Service.define({ provide: 'broker' }) {
  static {
    mixin<EventEmitter>(this.prototype, '_events', ['on', 'once'])
  }

  private _events = new EventEmitter<BrokerEvents>(this.ctx)

  publish(topic: string, payload: string) {
    this._events.emit('message', topic, payload)
  }
}
```

When a consumer subscribes through `ctx.broker.on('message', listener)`, the listener attaches to the consumer's component rather than the service itself, so the listener is removed automatically when the consumer unloads.

## Subscribing to Events

Register listeners with `on()` or `once()`. Every listener is registered as an effect on the calling component's context, so it is removed automatically when that component unloads, or earlier by calling the returned disposer:

```ts twoslash
import { EventEmitter } from 'cordis'
interface AppEvents {
  'user/login'(userId: string): void
}
declare const events: EventEmitter<AppEvents>
declare function onEarlyLogin(userId: string): void
// ---cut---
const dispose = events.on('user/login', (userId) => {
  console.log(`user ${userId} logged in`)
})

// Insert before existing listeners for the same event.
events.on('user/login', onEarlyLogin, { prepend: true })

// Fire at most once; unregisters itself upon its first invocation.
events.once('user/login', (userId) => {
  console.log(`first login: ${userId}`)
})

dispose()
```

## Dispatching Events

`EventEmitter` provides five dispatch methods, differing in whether listeners run synchronously or asynchronously and how their return values are handled.

### `emit()`

`emit()` runs all listeners synchronously in registration order. Synchronous throws and rejected promises from a listener are reported as `error` events on the listener's fiber (observable via `ctx[Context.events].on('error', (fiber, error) => ...)`), so remaining listeners still run without throwing to the caller:

```ts twoslash
import { EventEmitter } from 'cordis'
interface AppEvents {
  'user/login'(userId: string): void
}
declare const events: EventEmitter<AppEvents>
// ---cut---
events.emit('user/login', 'alice')
```

### `emitAsync()`

`emitAsync()` starts all listeners concurrently and returns a [`Promise`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise) that resolves once every listener settles. As with `emit()`, synchronous throws and rejected promises from listeners are reported on their fibers rather than rejecting the returned promise:

```ts twoslash
import { EventEmitter } from 'cordis'
interface AppEvents {
  'user/logout'(userId: string): Promise<void> | void
}
declare const events: EventEmitter<AppEvents>
// ---cut---
await events.emitAsync('user/logout', 'alice')
```

### `bail()`

`bail()` runs listeners synchronously in order and stops at the first listener that returns a non-nullish (`!== null && !== undefined`) value, returning that value (or `undefined` if no listener returns one). Errors thrown by a listener propagate directly to the caller:

```ts twoslash
import { EventEmitter } from 'cordis'
interface AppEvents {
  'route/match'(path: string): string | undefined
}
declare const events: EventEmitter<AppEvents>
// ---cut---
const handler = events.bail('route/match', '/health')
```

### `bailAsync()`

`bailAsync()` awaits each listener sequentially in order and stops at the first non-nullish return value, returning a [`Promise`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise) that resolves to that value (or `undefined` if no listener returns one). Errors thrown or rejected by a listener reject the returned promise:

```ts twoslash
import { EventEmitter } from 'cordis'
interface AppEvents {
  'request/validate'(payload: unknown): Promise<string | undefined>
}
declare const events: EventEmitter<AppEvents>
declare const payload: unknown
// ---cut---
const error = await events.bailAsync('request/validate', payload)
```

### `cascade()`

`cascade()` composes listeners as outermost-first middleware around a fallback function, passing a `next` continuation as the final argument. Calling `next()` invokes the rest of the chain (calling `next()` more than once throws an error), while omitting `next()` short-circuits the chain and returns the listener's value directly. Errors thrown or rejected by a listener propagate directly to the caller:

```ts twoslash
import { EventEmitter } from 'cordis'
interface AppEvents {
  'data/transform'(input: string, next: () => string): string
}
declare const events: EventEmitter<AppEvents>
// ---cut---
events.on('data/transform', (input, next) => {
  const result = next()
  return `[${result}]`
})

const output = events.cascade('data/transform', 'hello', () => 'hello'.toUpperCase())
// output === '[HELLO]'
```
