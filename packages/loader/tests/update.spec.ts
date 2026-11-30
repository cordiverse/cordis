import { expect, describe, it, beforeAll, beforeEach } from 'vitest'
import { Context, FiberState, LoggerLevel, Message, Service } from 'cordis'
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
  let gate = Promise.withResolvers<void>()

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
      ctx.on('internal/update', (_config, next) => {
        if (failing) throw new Error('handler failed')
        return next()
      })
    }), { inject: ['labeled'] })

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
    gate = Promise.withResolvers<void>()
  })

  const providers = [
    { id: 'a', name: 'labeled', config: { label: 'A' } },
    { id: 'b', name: 'labeled', config: { label: 'B' }, isolate: { labeled: 'b' } },
  ]

  it('applies an isolate change and a config change together', async () => {
    await loader.read([...providers, { id: 'foo', name: 'foo', config: { value: 1 } }])
    expect(seen).to.deep.equal([['A', 1]])

    await loader.update('foo', { isolate: { labeled: 'b' }, config: { value: 2 } })
    await loader.store.foo.innerFiber!.settle()
    expect(loader.store.foo.innerFiber!.state).to.equal(FiberState.ACTIVE)
    expect(seen.at(-1)).to.deep.equal(['B', 2])
  })

  it('completes the isolate change when the handler fails', async () => {
    await loader.read([...providers, { id: 'foo', name: 'foo', config: { value: 1 } }])

    // the update is accepted; the failure of the handler is reported by the fiber
    failing = true
    await loader.update('foo', { isolate: { labeled: 'b' }, config: { value: 2 } })
    await expect(loader.store.foo.innerFiber!.settle()).rejects.toThrow('handler failed')

    // the fiber was notified of the transfer, so its recovery uses the new service
    failing = false
    await loader.update('foo', { config: { value: 3 } })
    await loader.store.foo.innerFiber!.settle()
    expect(seen.at(-1)).to.deep.equal(['B', 3])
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
