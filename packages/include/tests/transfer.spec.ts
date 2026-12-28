import { describe, expect, it } from 'vitest'
import { Context, FiberState } from 'cordis'
import { getImporter, setImporter } from '@cordisjs/spec'
import { dump, group, harness } from './utils.ts'

declare module 'cordis' {
  interface Services {
    svc: { tag: string }
  }
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

const Provider = {
  name: 'provider',
  provide: ['svc'],
  apply(ctx: Context) { ctx.provide('svc', { tag: 'A' }) },
}
const OtherProvider = {
  name: 'other-provider',
  provide: ['svc'],
  apply(ctx: Context) { ctx.provide('svc', { tag: 'B' }) },
}
const SlowConsumer = {
  name: 'consumer',
  inject: ['svc'],
  apply(ctx: Context) {
    ctx.effect(() => async () => { await sleep(60) })
  },
}
const provider = (id = 'p') => ({ id, name: './provider.mjs', config: {} })
const consumer = { id: 'c', name: './consumer.mjs', config: {} }

describe('transfers with services', () => {
  const { setup } = harness()

  async function start(initial: any[]) {
    const app = await setup('tmp-transfer-services.yml', '[]\n')
    const base = getImporter()
    setImporter(async (specifier, parent, attributes) => {
      if (specifier === './provider.mjs') return { default: Provider }
      if (specifier === './other.mjs') return { default: OtherProvider }
      if (specifier === './consumer.mjs') return { default: SlowConsumer }
      return base!(specifier, parent, attributes)
    })
    await app.write(dump(initial))
    await app.settle()
    return app
  }

  function expectRunning(app: Awaited<ReturnType<typeof start>>, id = 'p') {
    expect(app.logs('error')).toEqual([])
    expect(app.ctx.get('svc')?.tag).toBe('A')
    expect(app.include().resolve(id)?.state).toBe(FiberState.ACTIVE)
    expect(app.include().resolve('c')?.state).toBe(FiberState.ACTIVE)
  }

  it('does not wait for a provider that is not being disposed', async () => {
    const app = await start([provider(), { id: 'o', name: './other.mjs', config: {} }])
    expect(app.include().resolve('p')?.state).toBe(FiberState.ACTIVE)
    expect(app.include().resolve('o')?.state).toBe(FiberState.FAILED)
    expect(app.logs('error')[0]).toContain('has been registered')
  }, 10000)

  it('moves a provider into a group without overlapping its previous instance', async () => {
    const app = await start([group('g', []), provider(), consumer])
    app.update('p', {}, 'g')
    await app.settle()
    expectRunning(app, 'p')
  }, 10000)

  it('moves a provider out of a group without overlapping its previous instance', async () => {
    const app = await start([group('g', [provider()]), consumer])
    app.update('p', {}, null)
    await app.settle()
    expectRunning(app, 'p')
  }, 10000)

  it('moves a provider between groups without overlapping its previous instance', async () => {
    const app = await start([group('g2', []), group('g1', [provider()]), consumer])
    app.update('p', {}, 'g2')
    await app.settle()
    expectRunning(app, 'p')
    expect(app.include().resolve('g1')?.state).toBe(FiberState.ACTIVE)
    expect(app.include().resolve('g2')?.state).toBe(FiberState.ACTIVE)
  }, 10000)

  it('renames a provider declaration without overlapping its previous instance', async () => {
    const app = await start([provider(), consumer])
    await app.write(dump([provider('p2'), consumer]))
    await app.settle()
    expectRunning(app, 'p2')
  }, 10000)
})
