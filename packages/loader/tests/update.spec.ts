import { expect, describe, it, beforeAll, beforeEach } from 'vitest'
import { Context, FiberState, LoggerLevel, Message, Service } from 'cordis'
import { accessGlobal } from '../src/index.ts'
import MockLoader from './utils.ts'

declare module 'cordis' {
  interface Context {
    labeled: { label: string }
  }
}

describe('Loader: config update', () => {
  const root = new Context()
  const errors: Message[] = []
  root.logger.exporter({
    levels: { default: LoggerLevel.DEBUG },
    export: message => message.type === 'error' && errors.push(message),
  })

  let loader!: MockLoader
  let failing = false
  let seen: [string, number][] = []
  let handled: number[] = []
  let echoed: any[] = []
  let gate = Promise.withResolvers<void>()
  let relayed: Promise<void> | undefined

  const Config: any = {
    '~standard': {
      version: 1,
      vendor: 'test',
      validate: (value: any) => typeof value?.value === 'number' ? { value } : { issues: [{ message: 'value must be a number' }] },
    },
  }

  beforeAll(async () => {
    await root.use(MockLoader)
    loader = root.loader as any

    loader.mock('labeled', class Labeled extends Service {
      label: string

      constructor(ctx: Context, config: { label: string }) {
        super(ctx, 'labeled')
        this.label = config.label
      }
    })

    Object.assign(loader.mock('foo', (ctx: Context, config: { value: number }) => {
      seen.push([ctx.labeled.label, config.value])
      ctx.on('internal/update', async (config: { value: number }, next) => {
        handled.push(config.value)
        if (!failing) return next()
        await gate.promise
        throw new Error('handler failed')
      })
    }), { inject: ['labeled'] })

    // a provider that moves itself on to the isolation named by `next`
    loader.mock('relay', class Relay extends Service {
      label: string

      constructor(ctx: Context, config: { label: string }) {
        super(ctx, 'labeled')
        this.label = config.label
        ctx.on('internal/update', (config: { next?: string }) => {
          if (config.next) relayed = loader.update('p', { isolate: { labeled: config.next } })
        })
      }
    })

    loader.mock('echo', (_ctx: Context, config: any) => {
      echoed.push(config)
    })

    Object.assign(loader.mock('schema', (_ctx: Context, config: { value: number }) => {
      seen.push(['schema', config.value])
    }), { Config })

    loader.mock('waiter', async (_ctx: Context, config: { value: number }) => {
      if (config.value === 2) await gate.promise
    })

  })

  beforeEach(async () => {
    await loader.read([])
    errors.length = 0
    failing = false
    seen = []
    handled = []
    echoed = []
    gate = Promise.withResolvers<void>()
    relayed = undefined
  })

  const providers = [
    { id: 'a', name: 'labeled', config: { label: 'A' } },
    { id: 'b', name: 'labeled', config: { label: 'B' }, isolate: { labeled: 'b' } },
  ]

  it('loads once with both an isolate change and a config change', async () => {
    await loader.read([...providers, { id: 'foo', name: 'foo', config: { value: 1 } }])

    await loader.update('foo', { isolate: { labeled: 'b' }, config: { value: 2 } })
    await loader.store.foo.innerFiber!.settle()
    // the execution bound to the old service does not handle the new config
    expect(handled).to.deep.equal([])
    expect(seen).to.deep.equal([['A', 1], ['B', 2]])
  })

  it('evaluates the config of an entry with the services of its new isolation', async () => {
    const config = (n: number) => ({ label: { __jsExpr: 'labeled.label' }, n })
    await loader.read([...providers, { id: 'e', name: 'echo', inject: ['labeled'], config: config(1) }])
    expect(echoed).to.deep.equal([{ label: 'A', n: 1 }])

    await loader.update('e', { isolate: { labeled: 'b' }, config: config(2) })
    await loader.await()
    expect(echoed).to.deep.equal([{ label: 'A', n: 1 }, { label: 'B', n: 2 }])
  })

  it.each(['in turn', 'from a handler'])('transfers a service through consecutive isolate changes (%s)', async (mode) => {
    await loader.read([
      { id: 'p', name: 'relay', config: { label: 'P' }, isolate: { labeled: 'a' } },
      { id: 'q', name: 'foo', config: { value: 1 }, isolate: { labeled: 'c' } },
    ])
    expect(seen).to.deep.equal([])

    if (mode === 'in turn') {
      await Promise.all([
        loader.update('p', { isolate: { labeled: 'b' } }),
        loader.update('p', { isolate: { labeled: 'c' } }),
      ])
    } else {
      // the handler starts the second change while the first one is being reconciled
      await loader.update('p', { isolate: { labeled: 'b' }, config: { label: 'P', next: 'c' } })
      await relayed
    }
    await loader.await()

    const { store } = root.reflect
    expect(store[accessGlobal('labeled', 'a')]).to.be.undefined
    expect(store[accessGlobal('labeled', 'b')]).to.be.undefined
    expect(store[accessGlobal('labeled', 'c')]).to.be.ok
    expect(seen).to.deep.equal([['P', 1]])
  })

  it('logs the failure of a handler that an isolate change supersedes', async () => {
    await loader.read([...providers, { id: 'foo', name: 'foo', config: { value: 1 } }])

    // the handler of this update is held, then fails
    failing = true
    await loader.update('foo', { config: { value: 2 } })
    failing = false
    // accepted only after the held handler ends
    const updating = loader.update('foo', { isolate: { labeled: 'b' }, config: { value: 3 } })
    gate.resolve()
    await updating

    await loader.store.foo.innerFiber!.settle()
    expect(seen.at(-1)).to.deep.equal(['B', 3])
    expect(errors.map(m => String(m.args[0]))).to.satisfy((lines: string[]) => {
      return lines.length === 1 && lines[0].includes('handler failed')
    })
  })

  it('reports an invalid config of a nested entry only to a direct update', async () => {
    const children = (c: any, d: number) => [
      { id: 'c', name: 'schema', config: { value: c } },
      { id: 'd', name: 'schema', config: { value: d } },
    ]
    await loader.read([{ id: 'g', name: '@cordisjs/group', config: children(1, 1) }])

    await expect(loader.update('c', { config: { value: 'x' } })).rejects.toThrow('value must be a number')
    expect(loader.store.c.innerFiber!.config).to.deep.equal({ value: 1 })
    expect(errors).to.have.length(0)

    // through the group, the error is logged and the other entries are updated
    await loader.update('g', { config: children('y', 2) })
    await loader.await()
    expect(errors.map(m => m.args[0]?.message)).to.deep.equal(['invalid config:\n  - value must be a number'])
    expect(seen.at(-1)).to.deep.equal(['schema', 2])
    expect(loader.store.c.innerFiber!.state).to.equal(FiberState.ACTIVE)
  })

  it('does not wait for the loads of nested entries', async () => {
    await loader.read([{ id: 'g', name: '@cordisjs/group', config: [{ id: 'w', name: 'waiter', config: { value: 1 } }] }])

    // the load of `w` waits for a promise that is resolved only after the update returns
    await loader.update('g', { config: [{ id: 'w', name: 'waiter', config: { value: 2 } }] })
    gate.resolve()
    await loader.await()
    expect(loader.store.w.innerFiber!.state).to.equal(FiberState.ACTIVE)
  })
})
