import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from 'cordis'
import { Cli } from '../src/index.ts'

const hostKey = Symbol.for('cordis.spec.host')
const sleep = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))

describe('host settle auto-run', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('runs argv once across a reload and a restart', async () => {
    const spy = vi.spyOn(Cli.prototype, 'executeArgv').mockResolvedValue(undefined)
    const root = new Context()
    ;(root as any)[hostKey] = { settle: () => Promise.resolve() }
    const fiber = root.use(Cli)
    try {
      await fiber
      await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1))

      await fiber.update({ name: 'reloaded' })
      await fiber
      await sleep(20)
      expect(fiber.state).toBe('ACTIVE')
      expect(spy).toHaveBeenCalledTimes(1)

      fiber.restart()
      await fiber
      await sleep(20)
      expect(fiber.state).toBe('ACTIVE')
      expect(spy).toHaveBeenCalledTimes(1)
    } finally {
      await fiber.dispose()
    }
  })

  it('runs argv once when a new Cli replaces one disposed before settlement', async () => {
    const spy = vi.spyOn(Cli.prototype, 'executeArgv').mockResolvedValue(undefined)
    const gate = Promise.withResolvers<void>()
    const root = new Context()
    ;(root as any)[hostKey] = { settle: () => gate.promise }
    const first = root.use(Cli)
    await first
    await first.dispose()
    const second = root.use(Cli)
    try {
      await second
      gate.resolve()
      await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1))
      await sleep(20)
      expect(spy).toHaveBeenCalledTimes(1)
    } finally {
      await second.dispose()
    }
  })
})
