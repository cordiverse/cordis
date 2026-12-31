import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context, Fiber, FiberState, ValidationError } from 'cordis'
import Logger, { LoggerLevel, Message } from '@cordisjs/logger'
import Fs from '@cordisjs/fs'
import { getImporter, setImporter, Spec, SpecConfig } from '@cordisjs/spec'
import { Group } from '../src/index.ts'

declare module 'cordis' {
  interface Services {
    foo: { value: number }
  }
}

describe('Group', () => {
  const initialImporter = getImporter()
  let root!: Context
  let hosted!: Context
  let errors: Message[]
  let modules: Record<string, any>
  let blocked: Record<string, Promise<void>>
  /** the inner fiber of each spec, by `id` */
  let inner: Map<string, Fiber>
  /** the calls of `host.commit` */
  let commits: [id: string, patch: Partial<SpecConfig>][]
  /** the applications and disposals of the components, with the name and config */
  let events: [type: 'apply' | 'dispose', name: string, config?: any][]

  /** Wait for the microtasks of all pending loads. */
  const tick = () => new Promise(resolve => setTimeout(resolve, 0))

  const record = (name: string) => (ctx: Context, config: any) => {
    events.push(['apply', name, config])
    return () => { events.push(['dispose', name]) }
  }

  const applied = (name: string) => events.filter(([type, n]) => type === 'apply' && n === name).map(([, , config]) => config)
  const disposed = (name: string) => events.filter(([type, n]) => type === 'dispose' && n === name).length

  beforeEach(async () => {
    root = new Context()
    errors = []
    modules = Object.create(null)
    blocked = Object.create(null)
    inner = new Map()
    commits = []
    events = []
    await root.use(Logger)
    root.get('std:logger')!.exporter({
      levels: { default: LoggerLevel.DEBUG },
      export: message => message.type === 'error' && errors.push(message),
    })
    await root.use(Fs, { baseUrl: 'file:///app/' })
    setImporter(async (specifier) => {
      await blocked[specifier]
      if (specifier in modules) return { default: modules[specifier] }
      throw Object.assign(new Error(`Cannot find module '${specifier}'`), { code: 'ERR_MODULE_NOT_FOUND' })
    })
    modules.group = Group
    for (const name of ['a', 'b', 'c']) modules[name] = record(name)
    hosted = Context.extend(root, {
      [Spec.hostKey]: {
        ctx: root,
        report(type, fiber, spec) {
          const id = spec.config.id ?? spec.config.name
          if (type === 'apply') inner.set(id, fiber)
          if (type === 'unload' && inner.get(id) === fiber) inner.delete(id)
        },
        commit(spec, patch) {
          commits.push([spec.config.id!, patch])
        },
      },
    })
  })

  afterEach(async () => {
    setImporter(initialImporter)
    await root.fiber.dispose()
  })

  describe('validation', () => {
    it('rejects an update with an invalid child and keeps the running children', async () => {
      const fiber = hosted.use(Group, [{ id: 'a', name: 'a', config: { v: 1 } }])
      await tick()
      expect(applied('a')).toEqual([{ v: 1 }])

      await expect(fiber.update({})).rejects.toBeInstanceOf(ValidationError)
      await expect(fiber.update([{ name: 'a' }])).rejects.toBeInstanceOf(ValidationError)
      await expect(fiber.update([{ id: '', name: 'a' }])).rejects.toBeInstanceOf(ValidationError)
      await expect(fiber.update([
        { id: 'a', name: 'a', config: { v: 2 } },
        { id: 'b', name: 123 },
      ])).rejects.toBeInstanceOf(ValidationError)
      await tick()
      expect(applied('a')).toEqual([{ v: 1 }])
      expect(disposed('a')).toBe(0)
      expect(inner.has('b')).toBe(false)
    })

    it('reports every occurrence of a duplicate id', async () => {
      const fiber = hosted.use(Group, [])
      await fiber
      const error = await fiber.update([
        { id: 'a', name: 'a' },
        { id: 'b', name: 'b' },
        { id: 'a', name: 'c' },
      ]).catch(error => error)
      expect(error).toBeInstanceOf(ValidationError)
      const paths = error.issues.map((issue: any) => issue.path)
      expect(paths).toHaveLength(2)
      expect(paths).toEqual(expect.arrayContaining([[0, 'id'], [2, 'id']]))
    })
  })

  describe('host', () => {
    it('fails without a host on the context', async () => {
      await expect(root.use(Group, [])).rejects.toBeInstanceOf(TypeError)
    })

    it('runs when the group isolates std:fs', async () => {
      hosted.isolate('spec').use(Spec, {
        id: 'g',
        name: 'group',
        isolate: { 'std:fs': true },
        config: [{ id: 'a', name: 'a', config: { v: 1 } }],
      })
      await tick()
      expect(inner.get('g')?.state).toBe(FiberState.ACTIVE)
      expect(applied('a')).toEqual([{ v: 1 }])
    })
  })

  describe('reconciliation', () => {
    it('adds, removes, updates and reorders only the corresponding children', async () => {
      const fiber = hosted.use(Group, [
        { id: 'a', name: 'a', config: { v: 1 } },
        { id: 'b', name: 'b', config: { v: 1 } },
      ])
      await tick()
      expect(applied('a')).toEqual([{ v: 1 }])
      expect(applied('b')).toEqual([{ v: 1 }])

      // update `a`, add `c`
      await fiber.update([
        { id: 'a', name: 'a', config: { v: 2 } },
        { id: 'b', name: 'b', config: { v: 1 } },
        { id: 'c', name: 'c' },
      ])
      await tick()
      expect(applied('a').at(-1)).toEqual({ v: 2 })
      expect(applied('b')).toEqual([{ v: 1 }])
      expect(applied('c')).toEqual([undefined])

      // reorder, remove `a`
      await fiber.update([
        { id: 'c', name: 'c' },
        { id: 'b', name: 'b', config: { v: 1 } },
      ])
      await tick()
      expect(inner.has('a')).toBe(false)
      expect(applied('b')).toEqual([{ v: 1 }])
      expect(applied('c')).toEqual([undefined])
      expect(disposed('b') + disposed('c')).toBe(0)
    })

    it('does not wait for the children to load', async () => {
      const release = Promise.withResolvers<void>()
      blocked.c = release.promise
      const fiber = hosted.use(Group, [{ id: 'c', name: 'c' }])
      await fiber
      await fiber.update([{ id: 'c', name: 'c' }, { id: 'b', name: 'b' }])
      // the update is fulfilled before the `update` event, so the group fiber is awaited
      await fiber
      expect(applied('c')).toEqual([])
      await tick()
      expect(applied('b')).toEqual([undefined])
      expect(applied('c')).toEqual([])

      release.resolve()
      await tick()
      expect(applied('c')).toEqual([undefined])
    })
  })

  describe('write-back', () => {
    it('writes back a child update submitted during attachment', async () => {
      const decl = { id: 'a', name: 'a', disabled: true }
      const next = { ...decl, config: { v: 2 } }
      let update!: Promise<void>
      hosted[Spec.hostKey]!.attach = spec => { update = spec.update(next) }
      const fiber = hosted.use(Group, [decl])
      await update
      expect(fiber.config).toEqual([next])
    })

    it('notifies the host of self-updates and self-disposals, but not of top-down updates', async () => {
      const fiber = hosted.use(Group, [
        { id: 'a', name: 'a', config: { v: 1 } },
        { id: 'h', name: 'group', config: [{ id: 'c', name: 'c', config: { v: 1 } }] },
      ])
      await tick()

      // self-update
      await inner.get('a')!.update({ v: 2 })
      expect(commits).toEqual([['a', { config: { v: 2 } }]])

      // self-update in a nested group
      await inner.get('c')!.update({ v: 2 })
      expect(commits[1]).toEqual(['c', { config: { v: 2 } }])

      // self-disposal
      await inner.get('a')!.dispose()
      expect(commits[2]).toEqual(['a', { disabled: true }])

      // a top-down update is not written back
      await fiber.update([{ id: 'a', name: 'a', config: { v: 3 } }])
      await tick()
      expect(commits).toHaveLength(3)
      expect(applied('a').at(-1)).toEqual({ v: 3 })
    })
  })

  describe('raw values', () => {
    it('keeps the expressions of the children from the outer evaluation after a write-back', async () => {
      await root.provide(['foo'], (ctx) => { ctx.foo = { value: 1 } })
      await root.isolate('foo', Symbol.for('cordis.isolate.foo@x')).provide(['foo'], (ctx) => { ctx.foo = { value: 2 } })
      // `foo` evaluates to 2 in the child, and to 1 in the context of the group
      const b = { id: 'b', name: 'b', inject: ['foo'], isolate: { foo: 'x' }, config: { v: { __jsExpr: 'foo.value' } } }
      hosted.isolate('spec').use(Spec, {
        id: 'g',
        name: 'group',
        config: { __rawValue: [{ id: 'a', name: 'a', config: { v: 1 } }, b] },
      })
      await tick()
      expect(applied('b')).toEqual([{ v: 2 }])

      await inner.get('a')!.update({ v: 2 })
      await tick()
      const count = applied('a').length
      inner.get('g')!.restart()
      await tick()
      expect(errors).toEqual([])
      expect(applied('a').slice(count)).toEqual([{ v: 2 }])
      expect(applied('b')).toEqual([{ v: 2 }, { v: 2 }])
    })

    it('re-evaluates sibling expressions only on replacement after a write-back', async () => {
      const foo = { value: 1 }
      await root.provide(['foo'], (ctx) => { ctx.foo = foo })
      hosted.isolate('spec').use(Spec, {
        id: 'g', name: 'group', inject: ['foo'], config: [
          { id: 'a', name: 'a', config: { v: 1 } },
          { id: 'b', name: 'b', config: { v: { __jsExpr: 'foo.value' } } },
        ],
      })
      await tick()
      await inner.get('a')!.update({ v: 2 })
      await tick()
      foo.value = 3
      inner.get('g')!.restart()
      await tick()
      expect(applied('b')).toEqual([{ v: 1 }, { v: 1 }])

      root[Context.components].replace(Group, class extends Group {})
      await tick()
      expect(applied('a').at(-1)).toEqual({ v: 2 })
      expect(applied('b').at(-1)).toEqual({ v: 3 })
    })

    it('restarts a group whose raw config is an array with the written-back children', async () => {
      const members = [{ id: 'a', name: 'a', config: { v: 1 } }]
      const fiber = hosted.use(Group, members)
      await tick()
      await inner.get('a')!.update({ v: 2 })
      expect(members[0].config).toEqual({ v: 1 })
      await tick()
      const count = applied('a').length
      fiber.restart()
      await tick()
      expect(applied('a').slice(count)).toEqual([{ v: 2 }])
    })
  })

  describe('disabling', () => {
    it('releases all children of a disabled group and nested groups, and recreates them on re-enabling', async () => {
      const decl: SpecConfig = {
        id: 'g',
        name: 'group',
        config: [
          { id: 'a', name: 'a' },
          { id: 'h', name: 'group', config: [{ id: 'c', name: 'c' }] },
        ],
      }
      const fiber = hosted.isolate('spec').use(Spec, decl)
      await tick()
      const spec = fiber.ctx[Spec.key]!

      await spec.update({ ...decl, disabled: true })
      await tick()
      expect(disposed('a')).toBe(1)
      expect(disposed('c')).toBe(1)

      await spec.update(decl)
      await tick()
      expect(applied('a')).toHaveLength(2)
      expect(applied('c')).toHaveLength(2)
    })
  })

  describe('isolation and interception', () => {
    it('applies isolate and intercept of a group to all children through nested groups', async () => {
      await root.provide(['foo'], (ctx) => { ctx.foo = { value: 1 } })
      const seen: Record<string, [any, any]> = {}
      const probe = (name: string) => (ctx: Context) => {
        const { x, y } = ctx[Context.intercept]
        seen[name] = [ctx.get('foo'), { x, y }]
      }
      modules.a = probe('a')
      modules.c = probe('c')
      modules.b = probe('b')
      hosted.isolate('spec').use(Spec, {
        id: 'g',
        name: 'group',
        isolate: { foo: true },
        intercept: { x: 1 },
        config: [
          { id: 'a', name: 'a' },
          { id: 'h', name: 'group', intercept: { y: 2 }, config: [{ id: 'c', name: 'c' }] },
        ],
      })
      hosted.isolate('spec').use(Spec, { id: 'b', name: 'b' })
      await tick()
      expect(seen.a).toEqual([undefined, { x: 1, y: undefined }])
      expect(seen.c).toEqual([undefined, { x: 1, y: 2 }])
      expect(seen.b[0]).toEqual({ value: 1 })
    })
  })

  describe('moving', () => {
    it('releases and recreates a child moved to another group', async () => {
      const fiber = hosted.use(Group, [
        { id: 'g1', name: 'group', config: [{ id: 'a', name: 'a' }] },
        { id: 'g2', name: 'group', config: [] },
      ])
      await tick()
      await fiber.update([
        { id: 'g1', name: 'group', config: [] },
        { id: 'g2', name: 'group', config: [{ id: 'a', name: 'a' }] },
      ])
      await tick()
      expect(disposed('a')).toBe(1)
      expect(applied('a')).toHaveLength(2)
    })
  })

  describe('settle', () => {
    /** A component whose disposal waits for the returned resolvers. */
    function holding() {
      const unload = Promise.withResolvers<void>()
      return { unload, component: () => () => unload.promise }
    }

    /** Whether `promise` has settled; the promise itself is awaited to observe its result. */
    function track(promise: Promise<unknown>) {
      const state = { done: false, promise }
      promise.then(() => { state.done = true }, () => { state.done = true })
      return state
    }

    it('waits for the children to load, including those added meanwhile', async () => {
      const releaseA = Promise.withResolvers<void>()
      const releaseC = Promise.withResolvers<void>()
      blocked.a = releaseA.promise
      blocked.c = releaseC.promise
      const fiber = hosted.use(Group, [{ id: 'a', name: 'a' }])
      const group = (await fiber)!
      const settled = track(group.settle())

      await fiber.update([{ id: 'a', name: 'a' }, { id: 'c', name: 'c' }])
      releaseA.resolve()
      await tick()
      expect(settled.done).toBe(false)

      releaseC.resolve()
      await settled.promise
      expect(applied('a')).toHaveLength(1)
      expect(applied('c')).toHaveLength(1)
    })

    it('waits for the removed children to unload', async () => {
      const { unload, component } = holding()
      modules.a = component
      const fiber = hosted.use(Group, [{ id: 'a', name: 'a' }])
      const group = (await fiber)!
      await tick()

      await fiber.update([])
      const settled = track(group.settle())
      await tick()
      expect(settled.done).toBe(false)

      unload.resolve()
      await settled.promise
    })

    it('rejects with the failures of the present children', async () => {
      modules.x = () => { throw new Error('x') }
      modules.y = () => { throw new Error('y') }
      const release = Promise.withResolvers<void>()
      blocked.c = release.promise
      const fiber = hosted.use(Group, [
        { id: 'a', name: 'a' },
        { id: 'x', name: 'x' },
        { id: 'y', name: 'y' },
      ])
      const group = (await fiber)!
      const error = await group.settle().catch(error => error)
      expect(error).toBeInstanceOf(AggregateError)
      expect(error.errors.map((error: Error) => error.message).sort()).toEqual(['x', 'y'])

      // `x` fails within the round, and is removed before it ends
      await fiber.update([{ id: 'x', name: 'x' }, { id: 'y', name: 'y' }, { id: 'c', name: 'c' }])
      const settled = group.settle().catch(error => error)
      await tick()
      await fiber.update([{ id: 'y', name: 'y' }, { id: 'c', name: 'c' }])
      release.resolve()
      const error2 = await settled
      expect(error2.errors.map((error: Error) => error.message)).toEqual(['y'])

      await fiber.update([{ id: 'c', name: 'c' }])
      await expect(group.settle()).resolves.toBeUndefined()
    })

    it('reports the result of a child updated meanwhile', async () => {
      modules.bad = () => { throw new Error('bad') }
      const release = Promise.withResolvers<void>()
      blocked.c = release.promise
      const fiber = hosted.use(Group, [{ id: 'a', name: 'bad' }, { id: 'c', name: 'c' }])
      const group = (await fiber)!
      const settled = group.settle()
      await tick()

      // `a` recovers while `c` is loading
      await fiber.update([{ id: 'a', name: 'a' }, { id: 'c', name: 'c' }])
      await tick()
      release.resolve()
      await expect(settled).resolves.toBeUndefined()
    })

    it('reports the result of a child written back meanwhile', async () => {
      modules.a = (_ctx: Context, config: any) => {
        if (config?.fail) throw new Error('fail')
      }
      const release = Promise.withResolvers<void>()
      blocked.c = release.promise
      const fiber = hosted.use(Group, [{ id: 'a', name: 'a' }, { id: 'c', name: 'c' }])
      const group = (await fiber)!
      await tick()
      const settled = group.settle().catch(error => error)
      // the round has observed `a` and waits for `c`
      await tick()

      // `a` fails after a self-update while `c` is loading
      await inner.get('a')!.update({ fail: true })
      await tick()
      release.resolve()
      const error = await settled
      expect(error).toBeInstanceOf(AggregateError)
      expect(error.errors.map((error: Error) => error.message)).toEqual(['fail'])
    })

    it('waits for a child removed and re-added with the same declarations meanwhile', async () => {
      const { unload, component } = holding()
      modules.a = component
      const release = Promise.withResolvers<void>()
      blocked.c = release.promise
      const first = [{ id: 'a', name: 'a' }, { id: 'c', name: 'c' }]
      const fiber = hosted.use(Group, first)
      const group = (await fiber)!
      await tick()
      const settled = track(group.settle())
      // the round has observed `a` and waits for `c`
      await tick()

      await fiber.update([{ id: 'c', name: 'c' }])
      await fiber.update(first)
      release.resolve()
      await tick()
      expect(settled.done).toBe(false)

      unload.resolve()
      await settled.promise
      expect(inner.get('a')?.state).toBe(FiberState.ACTIVE)
    })

    it('waits for the removed children when the group is disposed', async () => {
      const { unload, component } = holding()
      modules.a = component
      const fiber = hosted.use(Group, [{ id: 'a', name: 'a' }])
      await fiber
      await tick()

      await fiber.update([])
      const disposed = track(fiber.dispose())
      await tick()
      expect(disposed.done).toBe(false)

      unload.resolve()
      await disposed.promise
    })
  })
})
