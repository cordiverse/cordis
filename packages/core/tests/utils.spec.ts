import { buildStack, DisposableList } from '../src/index.ts'
import { expect, describe, it } from 'vitest'

describe('DisposableList', () => {
  const a = { name: 'a' }
  const b = { name: 'b' }
  const c = { name: 'c' }
  const d = { name: 'd' }

  it('iterates unshifted entries before pushed ones', () => {
    const list = new DisposableList()
    list.push(a)
    list.unshift(b)
    list.push(c)
    list.unshift(d)
    expect([...list]).to.deep.equal([d, b, a, c])
    expect(list.length).to.equal(4)
  })

  it('disposer removes its own entry after a later push', () => {
    const list = new DisposableList()
    const disposeA = list.push(a)
    const disposeB = list.push(b)

    disposeA()
    expect([...list]).to.deep.equal([b])

    disposeB()
    expect([...list]).to.deep.equal([])
  })

  it('disposer removes its own entry after a later unshift', () => {
    const list = new DisposableList()
    const disposeA = list.unshift(a)
    const disposeB = list.unshift(b)

    disposeA()
    expect([...list]).to.deep.equal([b])

    disposeB()
    expect([...list]).to.deep.equal([])
  })

  it('delete removes the entry it was given', () => {
    const list = new DisposableList()
    list.push(a)
    list.push(b)

    list.delete(a)
    expect([...list]).to.deep.equal([b])
    list.delete(a)
    expect([...list]).to.deep.equal([b])
  })

  it('delete removes an unshifted entry', () => {
    const list = new DisposableList()
    list.push(a)
    list.unshift(b)

    list.delete(b)
    expect([...list]).to.deep.equal([a])
    list.delete(b)
    expect([...list]).to.deep.equal([a])
  })

  it('drain removes every entry and returns them in order', () => {
    const list = new DisposableList()
    list.push(a)
    list.unshift(b)

    expect(list.drain()).to.deep.equal([b, a])
    expect([...list]).to.deep.equal([])
    expect(list.length).to.equal(0)
  })
})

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