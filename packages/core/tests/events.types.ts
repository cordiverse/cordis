import { EventEmitter } from '../src/index.ts'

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
