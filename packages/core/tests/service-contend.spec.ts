import { setImmediate } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import { Context, FiberState } from '../src/index.ts'

async function settle(rounds = 10) {
  for (let i = 0; i < rounds; i++) await setImmediate()
}

function provider(tag: string) {
  return {
    name: `provider-${tag}`,
    apply(ctx: Context) {
      ctx.provide('svc', { owner: tag })
    },
  }
}

describe('Service key contention', () => {
  it('fails the second provider of a key while the first holds it', async () => {
    const root = new Context()
    const first = root.plugin(provider('A'))
    await settle()
    const second = root.plugin(provider('B'))
    await settle()

    expect(first.state).to.equal(FiberState.ACTIVE)
    expect(second.state).to.equal(FiberState.FAILED)
    expect(String((second.snapshot as any).error)).to.include('has been registered at <provider-A>')
    expect(root.get('svc')).to.have.property('owner', 'A')

    await root.fiber.dispose()
  })

  it('retries the failed contender once the holder withdraws the key', async () => {
    const root = new Context()
    const first = root.plugin(provider('A'))
    await settle()
    const second = root.plugin(provider('B'))
    await settle()
    expect(second.state).to.equal(FiberState.FAILED)

    first.dispose()
    await settle()

    expect(second.state).to.equal(FiberState.ACTIVE)
    expect(root.get('svc')).to.have.property('owner', 'B')

    await root.fiber.dispose()
  })

  it('does not depend on load order once the key is free', async () => {
    for (const order of [['A', 'B'], ['B', 'A']]) {
      const root = new Context()
      const fibers = order.map(tag => root.plugin(provider(tag)))
      await settle()
      const [winner, loser] = fibers
      expect(winner.state).to.equal(FiberState.ACTIVE)
      expect(loser.state).to.equal(FiberState.FAILED)

      winner.dispose()
      await settle()
      expect(loser.state).to.equal(FiberState.ACTIVE)
      expect(root.get('svc')).to.have.property('owner', order[1])

      await root.fiber.dispose()
    }
  })

  it('ignores contenders that were disposed before the key was released', async () => {
    const root = new Context()
    const first = root.plugin(provider('A'))
    await settle()
    const second = root.plugin(provider('B'))
    await settle()
    expect(second.state).to.equal(FiberState.FAILED)

    second.dispose()
    await settle()
    first.dispose()
    await settle()

    expect(second.state).to.equal(FiberState.DISPOSED)
    expect(root.get('svc')).to.equal(undefined)

    await root.fiber.dispose()
  })

  it('leaves a contender alone when it has already recovered by other means', async () => {
    const root = new Context()
    const first = root.plugin(provider('A'))
    await settle()
    const second = root.plugin(provider('B'))
    await settle()
    expect(second.state).to.equal(FiberState.FAILED)

    // The key is still held, so a manual restart fails again and re-registers the contender.
    second.restart()
    await settle()
    expect(second.state).to.equal(FiberState.FAILED)

    first.dispose()
    await settle()
    expect(second.state).to.equal(FiberState.ACTIVE)
    expect(root.get('svc')).to.have.property('owner', 'B')

    await root.fiber.dispose()
  })
})
