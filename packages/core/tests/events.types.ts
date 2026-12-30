import { EventEmitter, mixin } from '../src/index.ts'

declare const ready: unique symbol
declare const emitter: EventEmitter<{
  [ready](count: number): string
}>

emitter.bail(ready, 1).toUpperCase()
emitter.on(ready, count => count.toFixed())

// @ts-expect-error registered symbol events retain their declared parameters
emitter.bail(ready, 'wrong')
// @ts-expect-error registered symbol listeners retain their declared parameters
emitter.on(ready, (count: string) => count.length)

type Counter = { count: number, reset(): void }
mixin<Counter>({}, ready, ['reset'])
// @ts-expect-error data properties cannot be forwarded as methods
mixin<Counter>({}, ready, ['count'])
// @ts-expect-error the method must belong to the specified type
mixin<EventEmitter>({}, '_events', ['reset'])
