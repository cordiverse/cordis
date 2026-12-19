import type { StandardSchemaV1 } from '@standard-schema/spec'
import { vi } from 'vitest'
import { Context, Fiber, Service } from '../src/index.ts'
import { Awaitable, Dict } from 'cosmokit'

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

declare module '../src/events.ts' {
  interface Events {
    [event](): void
    'test/value'(value: number): number
    'test/cascade'(value: number, next: () => number): number
    'test/async-cascade'(value: number, next: () => number): Promise<number>
    '__proto__'(): void
    'toString'(): void
    'constructor'(): void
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

declare module '../src/context.ts' {
  interface Context {
    foo: any
    bar: any
    baz: any
    qux: any
    counter: Counter
    session: any
    filter(session: Session): boolean
  }

  interface Intercept {
    foo: any
  }
}

export function getHookSnapshot(ctx: Context) {
  const result: Dict<number> = {}
  // `Reflect.ownKeys` rather than `Object.entries`, so that symbol-named events are visible to the leak checks
  for (const name of Reflect.ownKeys(ctx[Context.events]['_hooks'])) {
    const callbacks = ctx[Context.events]['_hooks'][name]
    if (callbacks.length) result[name.toString()] = callbacks.length
  }
  return result
}
