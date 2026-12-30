import { Context, Fiber, FiberState, Component } from '../src/index.ts'
import { expect, describe, it } from 'vitest'
import { mock } from 'node:test'
import { captureErrors, schema, sleep } from './utils.ts'

describe('registry.replace()', () => {
  it('swaps the implementation behind a fiber in place', async () => {
    const root = new Context()
    const disposeOld = mock.fn()
    const old = mock.fn((ctx: Context, config: any) => () => disposeOld())
    const next = mock.fn()
    const fiber = root.use(old, { foo: 1 })
    await fiber
    const { id } = fiber

    const replaced = root[Context.components].replace(old, next)
    await Promise.all(replaced)

    expect(replaced).to.have.length(1)
    expect(disposeOld.mock.calls).to.have.length(1)
    expect(next.mock.calls).to.have.length(1)
    expect(next.mock.calls[0].arguments[1]).to.deep.equal({ foo: 1 })
    // the reference returned by `ctx.use()` stays valid
    expect(replaced[0]).to.equal(fiber)
    expect(fiber.id).to.equal(id)
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    expect(fiber.component).to.equal(next)
    expect([...root[Context.components].keys()]).to.deep.equal([next])
  })

  it('emits internal/replace for each moved fiber', async () => {
    const root = new Context()
    const old = () => {}
    const next = () => {}
    const components: Component[] = []
    root[Context.events].on('internal/replace', (fiber) => {
      components.push(fiber.component)
    })
    const a = root.use(old)
    await a
    const b = root.use(old)
    await b

    const replaced = root[Context.components].replace(old, next)
    expect(replaced).to.have.members([a, b])
    // listeners see the fiber with its new implementation
    expect(components).to.deep.equal([next, next])
  })

  it('emits internal/replace with the new dependencies and the previous state', async () => {
    const root = new Context()
    await root.provide(['available'], (ctx) => { ctx.available = {} })
    const old = { inject: ['missing'], apply: () => {} }
    const next = { inject: ['available', 'other'], apply: () => {} }
    const fiber = root.use(old)
    await fiber.settle()
    expect(fiber.state).to.equal(FiberState.PENDING)

    const snapshots: unknown[] = []
    root[Context.events].on('internal/replace', (fiber) => {
      snapshots.push(fiber.snapshot)
    })
    root[Context.components].replace(old, next)
    expect(snapshots).to.deep.equal([{ state: FiberState.PENDING, inject: ['other'], provide: [] }])
  })

  it('reports errors from internal/replace listeners without interrupting replacement', async () => {
    const root = new Context()
    const errors = captureErrors(root)
    const old = () => {}
    const next = mock.fn()
    root[Context.events].on('internal/replace', () => {
      throw new Error('replace boom')
    })

    const fiber = root.use(old)
    await fiber
    root[Context.components].replace(old, next)
    await fiber

    expect(fiber.state).to.equal(FiberState.ACTIVE)
    expect(next.mock.calls).to.have.length(1)
    expect(errors.map(e => ({ fiber: e.fiber, message: e.error.message }))).to.deep.equal([
      { fiber: root.fiber, message: 'replace boom' },
    ])
  })

  it('adopts the new metadata even when the apply function is unchanged', async () => {
    const root = new Context()
    const apply = mock.fn()
    const old = { name: 'old', apply, Config: schema((value: any) => ({ value: { ...value, version: 1 } })) }
    const next = { name: 'next', apply, schema: schema((value: any) => ({ value: { ...value, version: 2 } })) }
    const fiber = root.use(old, { foo: 1 })
    await fiber
    const other = root.use(apply)
    await other

    const replaced = root[Context.components].replace(old, next)
    expect(replaced).to.have.members([fiber])
    await fiber
    expect(fiber.component).toBe(next)
    expect(fiber.name).toBe('next')
    expect(other.component).toBe(apply)
    expect(apply.mock.calls.at(-1)!.arguments[1]).to.deep.equal({ foo: 1, version: 2 })
    const forwarded = root.use(old, {})
    await forwarded
    expect(forwarded.component).toBe(next)
  })

  it('keeps a pending request across replacement without passing old validator input to the new schema', async () => {
    const root = new Context()
    const gate = Promise.withResolvers<void>()
    const finished = Promise.withResolvers<void>()
    const old = { Config: schema(async value => ({ value })), apply() {} }
    const calls: unknown[] = []
    const applied: number[] = []
    const fiber = root.use(old, 0, {
      async config(raw, validate) {
        if (this.component !== old || raw !== 1) return validate(raw)
        await gate.promise
        const value = await validate(-1)
        finished.resolve()
        return value
      },
    })
    await fiber
    const pending = fiber.update(1)
    root[Context.components].replace(old, {
      Config: schema(async value => { calls.push(value); return { value: Number(value) + 10 } }),
      apply(_ctx: Context, value: number) { applied.push(value) },
    })
    await pending
    await fiber
    gate.resolve()
    await finished.promise
    expect(calls).toEqual([0, 1])
    expect(applied).toEqual([11])
    expect(fiber.config).toBe(1)
  })

  it('revalidates later requests after a synchronous rejection during replacement', async () => {
    const root = new Context()
    const old = { Config: schema(async value => ({ value })), apply(_ctx: Context, _value: number) {} }
    const fiber = root.use(old, 0)
    await fiber
    const first = fiber.update(1)
    const second = fiber.update(2)
    const applied: number[] = []
    root[Context.components].replace(old, {
      Config: schema(value => value === 1 ? { issues: [{ message: 'invalid' }] } : { value: Number(value) + 10 }),
      apply(_ctx: Context, value: number) { applied.push(value) },
    })
    await expect(first).rejects.toThrow('invalid')
    await second
    await fiber
    expect(applied).toEqual([12])
  })

  it('takes the dependencies of the new component', async () => {
    const root = new Context()
    const old = { apply() {} }
    const apply = mock.fn()
    const next = { inject: ['dep'], apply }
    const fiber = root.use(old)
    await fiber

    root[Context.components].replace(old, next)
    await fiber.settle()
    expect(Object.keys(fiber.inject)).to.deep.equal(['dep'])
    expect(fiber.state).to.equal(FiberState.PENDING)
    expect(apply.mock.calls).to.have.length(0)

    await root.provide(['dep'], (ctx) => { ctx.dep = {} })
    await fiber
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    expect(apply.mock.calls).to.have.length(1)
  })

  it('starts a pending fiber when the new component drops the missing dependency', async () => {
    const root = new Context()
    const old = { inject: ['missing'], apply() {} }
    const next = mock.fn()
    const fiber = root.use(old)
    await fiber.settle()
    expect(fiber.state).to.equal(FiberState.PENDING)

    root[Context.components].replace(old, next)
    await fiber
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    expect(next.mock.calls).to.have.length(1)
  })

  it('starts a pending fiber when the new component injects an available service', async () => {
    const root = new Context()
    await root.provide(['available'], (ctx) => { ctx.available = {} })
    const old = { inject: ['missing'], apply() {} }
    const apply = mock.fn()
    const fiber = root.use(old)
    await fiber.settle()
    expect(fiber.state).to.equal(FiberState.PENDING)

    root[Context.components].replace(old, { inject: ['available'], apply })
    await fiber
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    expect(apply.mock.calls).to.have.length(1)
  })

  it('stops depending on a dependency that the new component drops', async () => {
    const root = new Context()
    const provider = root.provide(['dep'], (ctx) => { ctx.dep = {} })
    await provider
    const old = { inject: ['dep'], apply() {} }
    const next = mock.fn()
    const fiber = root.use(old)
    await fiber

    root[Context.components].replace(old, next)
    await fiber
    // the provider does not wait for the fiber to unload, nor is the fiber reloaded
    await Promise.race([provider.restart(), sleep(1000).then(() => { throw new Error('not settled') })])
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    expect(next.mock.calls).to.have.length(1)
  })

  it('reloads a consumer of a replaced service', async () => {
    const root = new Context()
    const old = {
      provide: ['replaced'],
      apply(ctx: Context.Inject<never, 'replaced'>) { ctx.replaced = { value: 'old' } },
    }
    const next = {
      provide: ['replaced'],
      apply(ctx: Context.Inject<never, 'replaced'>) { ctx.replaced = { value: 'next' } },
    }
    const values: string[] = []
    await root.use(old)
    const consumer = root.use({
      inject: ['replaced'],
      apply: (ctx) => {
        values.push(ctx.replaced.value)
      },
    })
    await consumer

    const [fiber] = root[Context.components].replace(old, next)
    await fiber
    await consumer
    expect(values).to.deep.equal(['old', 'next'])
    expect(consumer.state).to.equal(FiberState.ACTIVE)
  })

  it('merges the fibers into a registered component', async () => {
    const root = new Context()
    const old = mock.fn()
    const next = mock.fn()
    const a = root.use(old, 'a')
    await a
    const b = root.use(next, 'b')
    await b

    root[Context.components].replace(old, next)
    await a

    expect([...root[Context.components].keys()]).to.have.length(1)
    expect(a.component).to.equal(b.component)
    expect([...root[Context.components].get(next)!]).to.have.members([a, b])
    // the fiber of `next` is not restarted
    expect(next.mock.calls.map(call => call.arguments[1])).to.deep.equal(['b', 'a'])
  })

  it('restarts a failed fiber', async () => {
    const root = new Context()
    const old = () => { throw new Error('failed') }
    const next = mock.fn()
    const fiber = root.use(old)
    await fiber.settle()
    expect(fiber.state).to.equal(FiberState.FAILED)

    root[Context.components].replace(old, next)
    await fiber
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    expect(next.mock.calls).to.have.length(1)
  })

  it('moves a failed fiber to PENDING when the replacement has missing dependencies', async () => {
    const root = new Context()
    const old = () => { throw new Error('failed') }
    const apply = mock.fn()
    const fiber = root.use(old)
    await fiber.settle()
    expect(fiber.state).to.equal(FiberState.FAILED)

    root[Context.components].replace(old, { inject: ['dep'], apply })
    expect(fiber.state).to.equal(FiberState.PENDING)
    expect(apply.mock.calls).to.have.length(0)

    await root.provide(['dep'], (ctx) => { ctx.dep = {} })
    await fiber
    expect(fiber.state).to.equal(FiberState.ACTIVE)
    expect(apply.mock.calls).to.have.length(1)
  })

  it('leaves a fiber failed when the new component fails to apply', async () => {
    const root = new Context()
    const old = () => {}
    const fiber = root.use(old)
    await fiber

    root[Context.components].replace(old, () => { throw new Error('failed') })
    await expect(fiber).rejects.toThrow('failed')
    expect(fiber.state).to.equal(FiberState.FAILED)
  })

  it('forwards the old component to the new one', async () => {
    const root = new Context()
    const old = mock.fn()
    const apply = mock.fn()
    const next = { inject: ['dep'], apply }
    await root.use(old)
    root[Context.components].replace(old, next)

    const fiber = root.use(old)
    expect(Object.keys(fiber.inject)).to.deep.equal(['dep'])
    expect(fiber.component).to.equal(next)
    expect(root[Context.components].get(old)).to.equal(root[Context.components].get(next))
    // the alias is not a registered component
    expect([...root[Context.components].keys()]).to.deep.equal([next])

    await root.provide(['dep'], (ctx) => { ctx.dep = {} })
    await sleep()
    expect(old.mock.calls).to.have.length(1)
    expect(apply.mock.calls).to.have.length(2)
  })

  it('forwards a component that is not registered', async () => {
    const root = new Context()
    const old = mock.fn()
    const next = mock.fn()
    expect(root[Context.components].replace(old, next)).to.deep.equal([])
    expect([...root[Context.components].keys()]).to.have.length(0)

    await root.use(old)
    expect(old.mock.calls).to.have.length(0)
    expect(next.mock.calls).to.have.length(1)
  })

  it('follows a chain of replacements', async () => {
    const root = new Context()
    const a = mock.fn()
    const b = mock.fn()
    const c = mock.fn()
    const fiber = root.use(a)
    await fiber
    root[Context.components].replace(a, b)
    root[Context.components].replace(a, c)
    await fiber

    expect(fiber.component).to.equal(c)
    expect([...root[Context.components].keys()]).to.deep.equal([c])
  })

  it('switches back to a replaced component', async () => {
    const root = new Context()
    const a = mock.fn()
    const b = mock.fn()
    const fiber = root.use(a)
    await fiber
    root[Context.components].replace(a, b)
    root[Context.components].replace(b, a)
    await fiber

    expect(fiber.component).to.equal(a)
    expect([...root[Context.components].keys()]).to.deep.equal([a])
    expect(a.mock.calls).to.have.length(2)
  })

  it('unregisters the new component when its last fiber is disposed', async () => {
    const root = new Context()
    const old = () => {}
    const next = () => {}
    const fiber = root.use(old)
    await fiber
    root[Context.components].replace(old, next)
    await fiber

    await fiber.dispose()
    expect([...root[Context.components].keys()]).to.have.length(0)
    expect(root[Context.components].has(next)).to.equal(false)
  })
})

describe('service access during a replacement', () => {
  it('resolves the services of the old execution while it unloads', async () => {
    const root = new Context()
    await root.provide(['foo'], (ctx) => { ctx.foo = 42 })
    const values: unknown[] = []
    const old = (ctx: Context.Inject<'foo'>) => {
      values.push(ctx.foo)
      return () => values.push(ctx.foo)
    }
    let fiber!: Fiber
    await root.inject(['foo'], (ctx) => {
      fiber = ctx.use(old)
    })
    await fiber

    // the old execution does not declare `foo`, but its parent does
    const errors = captureErrors(root)
    root[Context.components].replace(old, { inject: ['foo'], apply: old })
    await fiber
    expect(errors).to.deep.equal([])
    expect(values).to.deep.equal([42, 42, 42])
  })
})
