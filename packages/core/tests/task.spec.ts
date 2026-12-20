import { describe, expect, it } from 'vitest'
import { Context, FiberError, FiberState } from '../src/index.ts'
import { sleep } from './utils.ts'

describe('Fiber tasks', () => {
  it('runs the disposers after the tasks settle', async () => {
    const root = new Context()
    const gate = Promise.withResolvers<void>()
    const timeline: string[] = []
    const fiber = root.inject(['foo'], (ctx) => {
      ctx.effect(() => () => timeline.push('disposed'))
    })
    root.provide('foo', { value: 1 })
    await fiber
    const task = fiber.task(async () => {
      await gate.promise
      timeline.push(`task: ${fiber.ctx.foo.value}`)
    })
    const disposing = fiber.dispose()
    await sleep()
    expect(timeline).toEqual([])
    gate.resolve()
    await Promise.all([task, disposing])
    expect(timeline).toEqual(['task: 1', 'disposed'])
  })

  it('withdraws a required service after the tasks of a dependent settle', async () => {
    const root = new Context()
    const gate = Promise.withResolvers<void>()
    const timeline: string[] = []
    const provider = root.plugin((ctx) => {
      ctx.provide('foo', {
        async run() {
          await gate.promise
          timeline.push('run')
        },
      })
      ctx.effect(() => () => timeline.push('provider disposed'))
    })
    await provider
    const consumer = root.inject(['foo'], () => {})
    await consumer
    const task = consumer.task(() => consumer.ctx.foo.run())
    const disposing = provider.dispose()
    await sleep()
    expect(timeline).toEqual([])
    gate.resolve()
    await Promise.all([task, disposing])
    expect(timeline).toEqual(['run', 'provider disposed'])
  })

  it('aborts the signal after the fiber stops running', async () => {
    const root = new Context()
    const timeline: string[] = []
    const fiber = root.plugin((ctx) => {
      ctx.effect(() => () => timeline.push('disposed'))
    })
    await fiber
    const signal = fiber.signal
    expect(signal.aborted).toBe(false)
    let running: boolean | undefined
    let error: unknown
    let called = false
    signal.addEventListener('abort', () => {
      timeline.push('aborted')
      running = fiber.isRunning
      try {
        fiber.task(() => called = true)
      } catch (reason) {
        error = reason
      }
    })
    fiber.restart()
    await fiber
    expect(signal.aborted).toBe(true)
    expect(timeline).toEqual(['aborted', 'disposed'])
    expect(running).toBe(false)
    expect(error).to.be.instanceOf(FiberError).with.property('code', 'NOT_RUNNING')
    expect(called).toBe(false)
    const next = fiber.signal
    expect(next).not.toBe(signal)
    expect(next.aborted).toBe(false)
  })

  it('allows abort listeners to restart the fiber', async () => {
    const root = new Context()
    let count = 0
    const fiber = root.plugin(() => {
      count++
    })
    await fiber
    fiber.signal.addEventListener('abort', () => fiber.restart())
    fiber.restart()
    await fiber
    expect(fiber.state).toBe(FiberState.ACTIVE)
    expect(count).toBe(2)
  })

  it('allows abort listeners to dispose the fiber', async () => {
    const root = new Context()
    const fiber = root.plugin(() => {})
    await fiber
    fiber.signal.addEventListener('abort', () => fiber.dispose())
    fiber.restart()
    await sleep()
    await fiber.settle()
    expect(fiber.state).toBe(FiberState.DISPOSED)
  })

  it('keeps the signal during an in-place update', async () => {
    const root = new Context()
    const fiber = root.plugin((ctx, _config: { value: number }) => {
      ctx.fiber.on('update', () => {})
    }, { value: 1 })
    await fiber
    const signal = fiber.signal
    await fiber.update({ value: 2 })
    expect(fiber.signal).toBe(signal)
    expect(signal.aborted).toBe(false)
  })

  it('rejects tasks once the fiber stops running', async () => {
    const root = new Context()
    const gate = Promise.withResolvers<void>()
    const errors: unknown[] = []
    let called = false
    let callback!: () => void
    const fiber = root.plugin((ctx) => {
      callback = () => {
        try {
          ctx.fiber.task(() => called = true)
        } catch (error) {
          errors.push(error)
        }
      }
    })
    await fiber
    fiber.task(() => gate.promise)
    const disposing = fiber.dispose()
    // an asynchronous entry point, such as an event listener, may still be reached while unloading waits for the task
    callback()
    expect(errors).toHaveLength(1)
    expect(errors[0]).to.be.instanceOf(FiberError).with.property('code', 'NOT_RUNNING')
    expect(called).toBe(false)
    expect(fiber.signal.aborted).toBe(true)
    gate.resolve()
    await disposing
    expect(() => fiber.task(() => {})).to.throw(FiberError).with.property('code', 'NOT_RUNNING')
    expect(fiber.signal.aborted).toBe(true)
  })

  it('supports the root fiber before its first restart', async () => {
    const root = new Context()
    const gate = Promise.withResolvers<void>()
    const timeline: string[] = []
    root.effect(() => () => timeline.push('disposed'))
    const signal = root.fiber.signal
    const task = root.fiber.task(async () => {
      await gate.promise
      timeline.push('task')
    })
    const disposing = root.fiber.dispose()
    await sleep()
    expect(signal.aborted).toBe(true)
    expect(timeline).toEqual([])
    gate.resolve()
    await Promise.all([task, disposing])
    expect(timeline).toEqual(['task', 'disposed'])
    expect(root.fiber.signal.aborted).toBe(false)
  })

  it('passes the result and the error of a task to the caller', async () => {
    const root = new Context()
    const fiber = root.plugin(() => {})
    await fiber
    await expect(fiber.task(() => 1)).resolves.toBe(1)
    await expect(fiber.task(async () => 2)).resolves.toBe(2)
    expect(() => fiber.task(() => {
      throw new Error('sync')
    })).toThrow('sync')
    const failure = fiber.task(async () => {
      await sleep()
      throw new Error('async')
    })
    const disposing = fiber.dispose()
    await expect(failure).rejects.toThrow('async')
    await disposing
  })
})
