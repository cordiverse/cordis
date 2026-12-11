import { Context } from 'cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Fs from '../src/index.ts'

describe('file read stream ownership', () => {
  let ctx: Context

  beforeEach(async () => {
    ctx = new Context()
    await ctx.use(Fs)
  })

  afterEach(async () => {
    await ctx.fiber.dispose()
  })

  it.each([
    [undefined, undefined, '012345'],
    [1, 3, '12'],
    [-2, undefined, '45'],
    [0, 0, ''],
  ] as const)('releases the provider stream after reading slice(%s, %s)', async (start, end, expected) => {
    const source = new Blob(['012345']).stream()
    ctx.std.fs.mount('mem:', { read: async () => ({ stream: source }) })
    const file = ctx.std.fs.file('mem://file.txt')

    expect(await file.slice(start, end).text()).to.equal(expected)
    expect(source.locked).to.equal(false)
    expect(() => source.getReader().releaseLock()).not.to.throw()
  })

  it('releases a prefix source without waiting for its cancellation to settle', async () => {
    const cancel = vi.fn(() => new Promise<void>(() => {}))
    const source = new ReadableStream<Uint8Array>({
      pull: controller => controller.enqueue(new TextEncoder().encode('012345')),
      cancel,
    }, { highWaterMark: 0 })
    ctx.std.fs.mount('mem:', { read: async () => ({ stream: source }) })

    expect(await ctx.std.fs.file('mem://file.txt').slice(0, 1).text()).to.equal('0')
    expect(cancel).toHaveBeenCalledOnce()
    expect(source.locked).to.equal(false)
  })

  it('releases the provider stream and preserves a source read error', async () => {
    const error = new Error('read failed')
    const source = new ReadableStream<Uint8Array>({
      pull: controller => controller.error(error),
    }, { highWaterMark: 0 })
    ctx.std.fs.mount('mem:', { read: async () => ({ stream: source }) })

    await expect(ctx.std.fs.file('mem://file.txt').slice(-2).bytes()).rejects.toBe(error)
    expect(source.locked).to.equal(false)
  })

  it('releases the provider stream when cancellation rejects and forwards the reason', async () => {
    const error = new Error('cancel failed')
    const cancel = vi.fn(() => Promise.reject(error))
    const source = new ReadableStream<Uint8Array>({
      pull: controller => controller.enqueue(new Uint8Array([1, 2])),
      cancel,
    }, { highWaterMark: 0 })
    ctx.std.fs.mount('mem:', { read: async () => ({ stream: source }) })
    const reader = ctx.std.fs.file('mem://file.txt').slice(1).stream().getReader()
    await reader.read()

    await expect(reader.cancel('stop')).rejects.toBe(error)
    expect(cancel).toHaveBeenCalledWith('stop')
    expect(source.locked).to.equal(false)
    reader.releaseLock()
  })

  it.each([false, true])('releases the stream consumed by bytes() after an error: %s', async (fail) => {
    const error = new Error('read failed')
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        if (fail) controller.error(error)
        else controller.close()
      },
    })
    const file = ctx.std.fs.file('mem://file.txt')
    vi.spyOn(file, 'stream').mockReturnValue(source)

    if (fail) await expect(file.bytes()).rejects.toBe(error)
    else expect(await file.bytes()).to.deep.equal(new Uint8Array())
    expect(source.locked).to.equal(false)
  })
})
