import { Context } from '../src/index.ts'
import { expect, describe, it, vi } from 'vitest'
import { mock } from 'node:test'
import { sleep, withTimers } from './utils.ts'

describe('Effects', () => {
  it('dispose by component', async () => {
    const root = new Context()
    const dispose = mock.fn()
    const fiber = root.use((ctx) => {
      ctx.effect(() => dispose, 'test')
    })
    await fiber
    expect(fiber.getEffects()).to.deep.equal([
      { label: 'test', children: [] },
    ])
    expect(dispose.mock.calls).to.have.length(0)
    await fiber.dispose()
    expect(dispose.mock.calls).to.have.length(1)
    await fiber.dispose()
    expect(dispose.mock.calls).to.have.length(1)
  })

  it('dispose manually', async () => {
    const root = new Context()
    const dispose1 = mock.fn()
    const dispose2 = root.effect(() => dispose1)
    expect(root.fiber.getEffects()).to.deep.equal([
      { label: 'anonymous', children: [] },
    ])
    expect(dispose1.mock.calls).to.have.length(0)
    dispose2()
    expect(dispose1.mock.calls).to.have.length(1)
    dispose2()
    expect(dispose1.mock.calls).to.have.length(1)
  })

  it('yield dispose', async () => {
    const root = new Context()
    const seq: number[] = []
    const dispose1 = mock.fn(() => seq.push(1))
    const dispose2 = mock.fn(() => seq.push(2))
    const dispose3 = mock.fn(() => seq.push(3))
    const dispose = root.effect(function* () {
      yield dispose1
      yield root.on('custom-event', () => {})
      yield dispose2
      yield root.effect(function* () {
        yield root.on('custom-event', () => {})
        yield dispose3
      })
    })
    root.on('custom-event', () => {})
    expect(root.fiber.getEffects()).to.deep.equal([
      {
        label: 'anonymous',
        children: [
          // only root level anonymous effects are included
          { label: 'ctx.on("custom-event")', children: [] },
          {
            label: 'anonymous',
            children: [
              { label: 'ctx.on("custom-event")', children: [] },
            ],
          },
        ],
      },
      { label: 'ctx.on("custom-event")', children: [] },
    ])
    expect(seq).to.deep.equal([])
    dispose()
    expect(seq).to.deep.equal([3, 2, 1])
    dispose()
    expect(seq).to.deep.equal([3, 2, 1])
  })

  it('async return 1', withTimers(async (root) => {
    const seq: number[] = []
    const dispose = root.effect(async () => {
      await sleep(100)
      seq.push(1)
      return () => seq.push(2)
    })
    expect(seq).to.deep.equal([])
    await vi.advanceTimersByTimeAsync(100)
    expect(seq).to.deep.equal([1])
    await dispose()
    expect(seq).to.deep.equal([1, 2])
  }))

  it('async return 2', withTimers(async (root) => {
    const seq: number[] = []
    const dispose = root.effect(async () => {
      await sleep(100)
      seq.push(1)
      return () => seq.push(2)
    })
    dispose()
    expect(seq).to.deep.equal([])
    await vi.advanceTimersByTimeAsync(100)
    expect(seq).to.deep.equal([1, 2])
  }))

  it('async yield 1', withTimers(async (root) => {
    const seq: number[] = []
    const dispose = root.effect(async function* () {
      await sleep(100)
      seq.push(1)
      yield () => seq.push(2)
      await sleep(100)
      seq.push(3)
      yield () => seq.push(4)
      await sleep(100)
      seq.push(5)
      yield () => seq.push(6)
    })
    expect(seq).to.deep.equal([])
    await vi.advanceTimersByTimeAsync(300)
    expect(seq).to.deep.equal([1, 3, 5])
    await dispose()
    expect(seq).to.deep.equal([1, 3, 5, 6, 4, 2])
  }))

  it('async yield 2 (aborted)', withTimers(async (root) => {
    const seq: number[] = []
    const dispose = root.effect(async function* () {
      await sleep(100)
      seq.push(1)
      yield () => seq.push(2)
      await sleep(100)
      seq.push(3)
      yield () => seq.push(4)
      await sleep(100)
      seq.push(5)
      yield () => seq.push(6)
    })
    await vi.advanceTimersByTimeAsync(50)
    dispose()
    expect(seq).to.deep.equal([])
    await vi.advanceTimersByTimeAsync(300)
    expect(seq).to.deep.equal([1, 2])
  }))

  it('async yield 3 (aborted)', withTimers(async (root) => {
    const seq: number[] = []
    const dispose = root.effect(async function* () {
      await sleep(100)
      seq.push(1)
      yield () => seq.push(2)
      await sleep(100)
      seq.push(3)
      yield () => seq.push(4)
      await sleep(100)
      seq.push(5)
      yield () => seq.push(6)
    })
    expect(seq).to.deep.equal([])
    await vi.advanceTimersByTimeAsync(100)
    expect(seq).to.deep.equal([1])
    dispose()
    expect(seq).to.deep.equal([1])
    await vi.advanceTimersByTimeAsync(200)
    expect(seq).to.deep.equal([1, 3, 4, 2])
  }))

  it('async yield (aborted, finally)', withTimers(async (root) => {
    const seq: number[] = []
    const dispose = root.effect(async function* () {
      try {
        yield () => seq.push(1)
        await sleep(100)
        yield () => seq.push(2)
        await sleep(100)
        yield () => seq.push(3)
      } finally {
        seq.push(0)
      }
    })
    await vi.advanceTimersByTimeAsync(50)
    const disposing = dispose()
    await vi.advanceTimersByTimeAsync(100)
    await disposing
    expect(seq).to.deep.equal([0, 2, 1])
  }))

  it('async yield 4 (await dispose)', withTimers(async (root) => {
    const seq: number[] = []
    const dispose = root.effect(async function* () {
      await sleep(100)
      seq.push(1)
      yield () => seq.push(2)
      await sleep(100)
      seq.push(3)
      yield () => seq.push(4)
      await sleep(100)
      seq.push(5)
      yield () => seq.push(6)
    })
    expect(seq).to.deep.equal([])
    const [dispose2] = await Promise.all([dispose, vi.advanceTimersByTimeAsync(300)])
    expect(seq).to.deep.equal([1, 3, 5])
    await dispose2()
    expect(seq).to.deep.equal([1, 3, 5, 6, 4, 2])
  }))

  it('waits for an in-progress teardown on repeated dispose and fiber unload', withTimers(async (root) => {
    const seq: number[] = []
    let second!: Promise<void>
    const fiber = root.use((ctx) => {
      const dispose = ctx.effect(() => async () => {
        await sleep(100)
        seq.push(1)
      })
      dispose()
      second = Promise.resolve(dispose()).then(() => {
        seq.push(2)
      })
    })
    await fiber
    expect(fiber.getEffects()).to.have.length(1)
    const unloading = fiber.dispose().then(() => {
      seq.push(3)
    })
    await vi.advanceTimersByTimeAsync(50)
    expect(seq).to.deep.equal([])
    await vi.advanceTimersByTimeAsync(50)
    await Promise.all([second, unloading])
    expect(seq[0]).to.equal(1)
    expect(seq).to.have.length(3)
    expect(fiber.getEffects()).to.deep.equal([])
  }))

  it('shares teardown between the returned and awaited disposers', withTimers(async (root) => {
    const seq: number[] = []
    const dispose = root.effect(async () => {
      await sleep(100)
      return async () => {
        await sleep(100)
        seq.push(1)
      }
    })
    const [dispose2] = await Promise.all([dispose, vi.advanceTimersByTimeAsync(100)])
    dispose2()
    const disposing = Promise.resolve(dispose()).then(() => seq.push(2))
    await vi.advanceTimersByTimeAsync(100)
    await disposing
    expect(seq).to.deep.equal([1, 2])
    expect(root.fiber.getEffects()).to.deep.equal([])
  }))

  it('dispose during a failing setup waits for the rollback', withTimers(async (root) => {
    const seq: number[] = []
    const dispose = root.effect(async function* () {
      yield async () => {
        await sleep(100)
        seq.push(1)
      }
      await sleep(100)
      throw new Error('test')
    })
    await vi.advanceTimersByTimeAsync(0)
    const disposing = Promise.resolve(dispose()).then(() => seq.push(2))
    await vi.advanceTimersByTimeAsync(200)
    await disposing
    await expect(Promise.resolve(dispose)).rejects.toThrow('test')
    expect(seq).to.deep.equal([1, 2])
    expect(root.fiber.getEffects()).to.deep.equal([])
  }))

  it('fiber unload waits for the rollback of a failed async effect', withTimers(async (root) => {
    const seq: number[] = []
    let setup!: PromiseLike<unknown>
    const fiber = root.use((ctx) => {
      setup = ctx.effect(async function* () {
        yield async () => {
          await sleep(100)
          seq.push(1)
        }
        throw new Error('test')
      })
    })
    await fiber
    await expect(Promise.resolve(setup)).rejects.toThrow('test')
    expect(fiber.getEffects()).to.have.length(1)
    const unloading = fiber.dispose().then(() => seq.push(2))
    await vi.advanceTimersByTimeAsync(100)
    await unloading
    expect(seq).to.deep.equal([1, 2])
    expect(fiber.getEffects()).to.deep.equal([])
  }))

  it('dispose during a failing setup rejects with the rollback error', withTimers(async (root) => {
    const dispose = root.effect(async function* () {
      yield async () => {
        throw new Error('rollback')
      }
      await sleep(100)
      throw new Error('setup')
    })
    await vi.advanceTimersByTimeAsync(0)
    const disposing = Promise.resolve(dispose()).then(() => {}, (reason) => reason)
    await vi.advanceTimersByTimeAsync(100)
    expect(await disposing).to.have.property('message', 'rollback')
    await expect(Promise.resolve(dispose)).rejects.toThrow('setup')
    expect(root.fiber.getEffects()).to.deep.equal([])
  }))

  it('dispose after a failing setup rejects with the rollback error', async () => {
    const root = new Context()
    ;(root.logger as any).error = () => {}
    const dispose = root.effect(async function* () {
      yield () => {
        throw new Error('rollback')
      }
      throw new Error('setup')
    })
    await expect(Promise.resolve(dispose)).rejects.toThrow('setup')
    await expect(dispose()).rejects.toThrow('rollback')
    expect(root.fiber.getEffects()).to.deep.equal([])
  })

  it('removes an effect whose cleanup throws', () => {
    const root = new Context()
    const dispose = root.effect(() => () => {
      throw new Error('test')
    })
    expect(() => dispose()).to.throw('test')
    expect(root.fiber.getEffects()).to.deep.equal([])
  })

  it('return with error', async () => {
    const root = new Context()
    const seq: number[] = []
    expect(() => {
      root.effect(() => {
        throw new Error('test')
        return () => seq.push(1)
      })
    }).to.throw('test')
    expect(seq).to.deep.equal([])
  })

  it('yield with error', async () => {
    const root = new Context()
    const seq: number[] = []
    expect(() => {
      root.effect(function* () {
        yield () => seq.push(1)
        throw new Error('test')
        yield () => seq.push(2)
      })
    }).to.throw('test')
    expect(seq).to.deep.equal([1])
  })

  it('async return with error', async () => {
    const root = new Context()
    const seq: number[] = []
    const dispose = root.effect(async () => {
      throw new Error('test')
      return () => seq.push(1)
    })
    expect(seq).to.deep.equal([])
    await expect(Promise.resolve(dispose)).rejects.toThrow()
    expect(seq).to.deep.equal([])
  })

  it('async yield with error', async () => {
    const root = new Context()
    const seq: number[] = []
    const dispose = root.effect(async function* () {
      yield () => seq.push(1)
      throw new Error('test')
      yield () => seq.push(2)
    })
    expect(seq).to.deep.equal([])
    let caught: unknown
    try {
      await dispose
    } catch (e) {
      caught = e
    }
    expect(caught).to.be.instanceOf(Error)
    expect(seq).to.deep.equal([1])
    expect(root.fiber.getEffects()).to.deep.equal([])
  })

  it('async yield invalid effect', async () => {
    const root = new Context()
    const seq: number[] = []
    const dispose = root.effect(async function* () {
      try {
        yield () => seq.push(1)
        yield 1 as never
      } finally {
        seq.push(0)
      }
    })
    let caught: unknown
    try {
      await dispose
    } catch (e) {
      caught = e
    }
    expect(caught).to.be.instanceOf(TypeError)
    expect(seq).to.deep.equal([0, 1])
  })
})
