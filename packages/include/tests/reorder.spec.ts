import { expect, describe, it } from 'vitest'
import { harness, component, group } from './utils.ts'

const ids = (list: { id?: string }[]) => list.map(options => options.id)

describe('Include reorder', () => {
  const { setup } = harness()

  it('persists a position change inside the same parent', async () => {
    const app = await setup('tmp-reorder-same-parent.yml', [
      component('a', 1), component('b', 1), component('c', 1),
    ])

    app.include().update('b', {}, null, 2)
    await app.settle()

    expect(ids(await app.read())).toEqual(['a', 'c', 'b'])
    expect(ids(app.include()['_applied']!.tree)).toEqual(['a', 'c', 'b'])
  }, 10000)

  it('still transfers an entry to another parent', async () => {
    const app = await setup('tmp-reorder-across-parents.yml', [
      component('a', 1), group('g', [component('b', 1)]),
    ])

    app.include().update('a', {}, 'g', 0)
    await app.settle()

    const [g] = await app.read()
    expect(ids([g])).toEqual(['g'])
    expect(ids(g.config.__rawValue)).toEqual(['a', 'b'])
    expect(ids(app.include()['_applied']!.tree)).toEqual(['g'])
  }, 10000)
})
