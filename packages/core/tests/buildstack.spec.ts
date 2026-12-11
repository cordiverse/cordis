import { buildStack } from '../src/index.ts'
import { expect, describe, it } from 'vitest'

describe('buildStack', () => {
  it('materializes the stack at capture time', () => {
    const original = Error.prepareStackTrace
    try {
      const getStack = buildStack()
      // Swapping the formatter after capture must not affect the frames:
      // a snapshot has already been taken, so nothing on the captured stack
      // (in particular each frame's receiver) can stay reachable.
      Error.prepareStackTrace = () => 'REPLACED'
      const frames = getStack()
      expect(frames.length).toBeGreaterThan(0)
      expect(frames[0]).not.toBe('REPLACED')
    } finally {
      Error.prepareStackTrace = original
    }
  })

  it('honours the offset argument', () => {
    const all = buildStack()()
    const shifted = buildStack(1)()
    expect(shifted).toEqual(all.slice(1))
  })
})
