import type { StandardSchemaV1 } from '@standard-schema/spec'
import { vi } from 'vitest'
import { Context, EventEmitter, Fiber, mixin, Service } from '../src/index.ts'
import { Awaitable } from 'cosmokit'

export function schema(validate: StandardSchemaV1['~standard']['validate']): StandardSchemaV1 {
  return { '~standard': { version: 1, vendor: 'test', validate } }
}

export function withTimers(fn: (ctx: Context) => Awaitable<void>, config?: { now?: number | Date }) {
  return async () => {
    const ctx = new Context()
    vi.useFakeTimers(config)
    try {
      await fn(ctx)
    } finally {
      vi.useRealTimers()
    }
  }
}

/** Collect the errors that the component registry of `ctx` reports. */
export function captureErrors(ctx: Context) {
  const errors: { fiber: Fiber; error: any }[] = []
  ctx[Context.components].on('error', (fiber, error) => {
    errors.push({ fiber, error })
  })
  return errors
}

export function sleep(ms = 0) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms))
}

export const event = 'custom-event'

export class Session {
  constructor(public flag: boolean) {}

  [Context.filter](context: Context) {
    if (!context.filter) return true
    return context.filter(this)
  }
}

export class Filter {
  constructor(private flag: boolean) {}

  filter = (session: Session) => {
    // basic parity check
    return session.flag === this.flag
  }
}

// the events of the test service `ctx.events`, unrelated to the deprecated global `Events`
export interface Events {
  [event](): void
  'test/value'(value: number): number
  'test/cascade'(value: number, next: () => number): number
  'test/async-cascade'(value: number, next: () => number): Promise<number>
  '__proto__'(): void
  'toString'(): void
  'constructor'(): void
}

export interface EventService extends Pick<EventEmitter<Events>, EventEmitter.Method> {}

/** Test service that hosts `Events` through the methods of an `EventEmitter`. */
export class EventService extends Service {
  private _events: EventEmitter<Events>

  static {
    mixin<EventEmitter>(this.prototype, '_events', ['on', 'once', 'emit', 'emitAsync', 'bail', 'bailAsync', 'cascade'])
  }

  constructor(ctx: Context) {
    super(ctx, 'events')
    this._events = new EventEmitter(ctx)
  }
}

// global events, which only the deprecated event methods of `Context` dispatch
declare module '../src/events.ts' {
  interface Events {
    [event](): void
    'test/value'(value: number): number
    'test/cascade'(value: number, next: () => number): number
  }
}

export class Counter {
  [Service.tracker] = {
    associate: 'counter',
    property: 'ctx',
  }

  value = 0

  constructor(public ctx: Context) {}

  increase() {
    return this.ctx.effect(() => {
      this.value++
      return () => this.value--
    })
  }
}

declare module '../src/reflect.ts' {
  interface Services {
    foo: any
    bar: any
    baz: any
    qux: any
    dep: any
    svc: any
    other: any
    available: any
    replaced: any
    rooted: any
    probe: any
    outer: any
    server: any
    loader: any
    a: any
    b: any
    missing: any
    'never-provided': any
    'foo:bar': any
    'foo:baz': any
    'foo:qux': any
    counter: Counter
    events: EventService
    session: any
    'session:answer': number
  }
}

declare module '../src/context.ts' {
  interface Context {
    filter(session: Session): boolean
  }
}
