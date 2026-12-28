import { Context, Fiber, FiberState } from 'cordis'
import Fs from '@cordisjs/fs'
import NodeFs from '@cordisjs/fs-node'
import Include from '@cordisjs/include'
import Logger from '@cordisjs/logger'
import LoggerConsole from '@cordisjs/logger-console'
import { cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { expect, describe, it, beforeAll, afterAll, afterEach, beforeEach } from 'vitest'
import { fileURLToPath, pathToFileURL } from 'node:url'
import Hmr from '../src/index.ts'
import { ModuleLoader } from '../src/runtime/index.ts'
import { EventService } from './utils.ts'

const testDir = dirname(fileURLToPath(import.meta.url))
const templateDir = resolve(testDir, 'fixtures')
const fixtureDir = resolve(testDir, '__index__')

// Each group works on its own copy of the fixtures, so that the files in the
// repository are never modified.
function copyFixtures(group: string) {
  const dir = resolve(fixtureDir, group)
  cpSync(templateDir, dir, { recursive: true })
  return dir
}

// A file of a group's copy. `restore()` writes back the template.
function fixture(group: string, filename: string) {
  const path = resolve(fixtureDir, group, filename)
  const original = readFileSync(resolve(templateDir, filename), 'utf-8')
  return {
    path,
    original,
    modify(replaceFn: (content: string) => string) {
      writeFileSync(path, replaceFn(original))
    },
    write(content: string) {
      writeFileSync(path, content)
    },
    restore() {
      writeFileSync(path, original)
    },
  }
}

// Helper: wait for a condition
function waitFor(condFn: () => boolean | any, timeout = 8000, interval = 100): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const check = setInterval(() => {
      if (condFn()) {
        clearInterval(check)
        clearTimeout(timer)
        resolve()
      }
    }, interval)
    const timer = setTimeout(() => {
      clearInterval(check)
      reject(new Error('waitFor timed out'))
    }, timeout)
  })
}

async function createContext(group: string, configFile: string): Promise<{ ctx: Context.Inject<'events' | 'std:fs' | 'std:hmr'>; fiber: Fiber; include: Include }> {
  const dir = copyFixtures(group)
  const ctx = new Context() as Context.Inject<'events' | 'std:fs' | 'std:hmr'>
  await ctx.use(EventService)
  await ctx.use(Logger)
  await ctx.use(LoggerConsole)
  await ctx.use(Fs)
  await ctx.use(NodeFs)
  const fiber = ctx.use(Include, {
    path: pathToFileURL(resolve(dir, configFile)).href,
  })
  const include = (await fiber)!
  await include.settle()
  await waitFor(() => ctx.get('std:hmr'), 5000)
  return { ctx, fiber, include }
}

interface Gate {
  acquired: number
  applies: number
  fibers: Fiber[]
  hold?: Promise<void>
  entered?: () => void
  release?: () => void
  timer?: NodeJS.Timeout
}

function installGate(): Gate {
  const gate: Gate = { acquired: 0, applies: 0, fibers: [] }
  ;(globalThis as any).__hmrGate = gate
  return gate
}

function arm(gate: Gate, timeout = 8000) {
  let release!: () => void
  let entered!: () => void
  gate.hold = new Promise<void>((resolve) => {
    release = resolve
  })
  gate.release = release
  const inside = new Promise<void>((resolve, reject) => {
    gate.timer = setTimeout(() => reject(new Error('unload barrier timed out')), timeout)
    entered = () => {
      clearTimeout(gate.timer)
      resolve()
    }
  })
  gate.entered = entered
  return inside
}

// Also called when a test fails between `arm()` and awaiting its barrier,
// whose timer would otherwise reject with nobody to handle it.
function disarm(gate: Gate | undefined) {
  if (!gate) return
  clearTimeout(gate.timer)
  gate.hold = undefined
  gate.entered = undefined
  gate.release?.()
}

// the instances of component-nested.ts that have been applied and not disposed
function liveNested(stats: any) {
  return (stats.nestedApplied ?? 0) - (stats.nestedDisposed ?? 0)
}

function liveIds(gate: Gate) {
  return gate.fibers.filter(fiber => fiber.runtime!.fibers.has(fiber)).map(fiber => fiber.id)
}

function dropCached(name: string) {
  const cache = ModuleLoader.fromInternal()?.loadCache
  if (!cache) return
  for (const key of [...Map.prototype.keys.call(cache) as Iterable<string>]) {
    if (key.includes(name)) Map.prototype.delete.call(cache, key)
  }
}

describe('HMR', () => {
  beforeAll(() => {
    rmSync(fixtureDir, { recursive: true, force: true })
  })

  afterAll(() => {
    rmSync(fixtureDir, { recursive: true, force: true })
  })

  describe('nested entry tree', () => {
    let ctx: Context.Inject<'events' | 'std:fs' | 'std:hmr'>
    let fiber: Fiber
    const treeDep = fixture('nested', 'tree-dep.ts')

    beforeAll(async () => {
      const result = await createContext('nested', 'cordis-nested.yml')
      ctx = result.ctx
      fiber = result.fiber
    }, 10000)

    afterEach(async () => {
      treeDep.restore()
      await ctx.std.hmr.reconcile(() => [treeDep.path])
    })

    afterAll(async () => {
      fiber?.dispose()
      await new Promise(r => setTimeout(r, 200))
    })

    it('should keep a single nested entry when its host reloads too', async () => {
      const stats = (globalThis as any).__hmrTest
      await waitFor(() => ctx.events.bail('hmr-test/get-nested') === 'tree-v1')

      // one change, two entries in the batch: the tree host and the entry
      // nested two fiber levels below it
      treeDep.modify(c => c.replace("version = 'tree-v1'", "version = 'tree-v2'"))
      const result = await ctx.std.hmr.reconcile(() => [treeDep.path])
      expect(result.settled.map(fiber => fiber.state)).to.not.include(FiberState.FAILED)

      expect(ctx.events.bail('hmr-test/get-tree')).to.equal('tree-v2')
      expect(ctx.events.bail('hmr-test/get-nested')).to.equal('tree-v2')
      // the host rebuilds its subtree, which disposes the nested entry, even
      // if the nested entry has been restarted in place before
      expect(liveNested(stats)).to.equal(1)
    }, 15000)

    it('should keep a single nested entry across a batch queued behind a stalled host', async () => {
      const stats = (globalThis as any).__hmrTest
      await waitFor(() => ctx.events.bail('hmr-test/get-nested') === 'tree-v1')

      // batch 1: the host registers its subtree and then stalls inside init,
      // which defers its own unload and keeps the intermediate fiber active
      stats.stallTreeInit = 3000
      treeDep.modify(c => c.replace("version = 'tree-v1'", "version = 'tree-v2'"))
      const first = ctx.std.hmr.reconcile(() => [treeDep.path])
      await waitFor(() => ctx.events.bail('hmr-test/get-nested') === 'tree-v2')

      // Batch 2 arrives while the host is still stalled. Batch 1 waits for the
      // host to finish initializing, so batch 2 is queued behind it; this pins
      // that the queue keeps the two from overlapping.
      stats.stallTreeInit = 0
      treeDep.write(treeDep.original.replace("version = 'tree-v1'", "version = 'tree-v3'"))
      const results = await Promise.all([first, ctx.std.hmr.reconcile(() => [treeDep.path])])
      expect(results.flatMap(result => result.settled).map(fiber => fiber.state)).to.not.include(FiberState.FAILED)

      expect(ctx.events.bail('hmr-test/get-tree')).to.equal('tree-v3')

      expect(ctx.events.bail('hmr-test/get-nested')).to.equal('tree-v3')
      expect(liveNested(stats)).to.equal(1)
    }, 30000)
  })

  describe('resource handoff on reload', () => {
    let ctx: Context.Inject<'events' | 'std:fs' | 'std:hmr'>
    let fiber: Fiber
    const drainDep = fixture('drain', 'drain-dep.ts')

    beforeAll(async () => {
      const result = await createContext('drain', 'cordis-drain.yml')
      ctx = result.ctx
      fiber = result.fiber
    }, 10000)

    afterEach(async () => {
      drainDep.restore()
      await ctx.std.hmr.reconcile(() => [drainDep.path])
    })

    afterAll(async () => {
      fiber?.dispose()
      await new Promise(r => setTimeout(r, 500))
    })

    it('should not start the new instance before the old one released', async () => {
      const stats = (globalThis as any).__hmrTest
      await waitFor(() => ctx.events.bail('hmr-test/get-slow') === 'drain-v1')
      const overlaps = stats.slowOverlaps ?? 0

      drainDep.modify(c => c.replace("version = 'drain-v1'", "version = 'drain-v2'"))
      await ctx.std.hmr.reconcile(() => [drainDep.path])
      expect(ctx.events.bail('hmr-test/get-slow')).to.equal('drain-v2')

      expect((stats.slowOverlaps ?? 0) - overlaps).to.equal(0)
    }, 15000)

    it('should not delay an unrelated component behind a slow one', async () => {
      const stats = (globalThis as any).__hmrTest
      await waitFor(() => ctx.events.bail('hmr-test/get-fast') === 'drain-v1')

      drainDep.modify(c => c.replace("version = 'drain-v1'", "version = 'drain-v3'"))
      const reloaded = ctx.std.hmr.reconcile(() => [drainDep.path])
      await waitFor(() => ctx.events.bail('hmr-test/get-fast') === 'drain-v3')
      const fastAppliedAt = stats.fastAppliedAt
      await reloaded

      // component-fast must come back inside the window during which component-slow
      // is still draining: waiting for the whole batch to drain would push it
      // past `slowReleasedAt`.
      expect(fastAppliedAt).to.be.greaterThanOrEqual(stats.slowDisposeStartedAt)
      expect(fastAppliedAt).to.be.lessThan(stats.slowReleasedAt)
    }, 15000)
  })

  describe('component with multiple entries', () => {
    let ctx: Context.Inject<'events' | 'std:fs' | 'std:hmr'>
    let fiber: Fiber
    const componentMulti = fixture('multi', 'component-multi.ts')

    beforeAll(async () => {
      const result = await createContext('multi', 'cordis-multi-entry.yml')
      ctx = result.ctx
      fiber = result.fiber
    }, 10000)

    afterEach(async () => {
      componentMulti.restore()
      await ctx.std.hmr.reconcile(() => [componentMulti.path])
    })

    afterAll(async () => {
      fiber?.dispose()
      await new Promise(r => setTimeout(r, 200))
    })

    it('should rebuild every fiber, each keeping its own config', async () => {
      const stats = (globalThis as any).__hmrTest
      // both entries resolve to the same file, so one runtime holds two fibers
      await waitFor(() => ctx.events.bail('hmr-test/get-multi', 'a') === 'multi-v1')
      expect(ctx.events.bail('hmr-test/get-multi', 'b')).to.equal('multi-v1')

      stats.multiApplies = []
      componentMulti.modify(c => c.replace("version = 'multi-v1'", "version = 'multi-v2'"))
      const result = await ctx.std.hmr.reconcile(() => [componentMulti.path])

      expect(result.settled).to.have.length(2)
      // exactly one new instance per entry, each with its own config intact
      expect([...stats.multiApplies].sort()).to.deep.equal(['a:multi-v2', 'b:multi-v2'])
    }, 15000)
  })

  describe('entry changed during unload', () => {
    const component = fixture('disabled', 'component-disabled-hmr.ts')
    let ctx: Context.Inject<'events' | 'std:fs' | 'std:hmr'>
    let root: Fiber
    let include: Include
    let gate: Gate

    beforeAll(async () => {
      gate = installGate()
      const started = await createContext('disabled', 'cordis-disabled.yml')
      ctx = started.ctx
      root = started.fiber
      include = started.include
      await waitFor(() => gate.acquired === 1 && ctx.events.bail('hmr-test/get-value') === 'initial')
    }, 20000)

    beforeEach(() => {
      for (let i = gate.fibers.length - 1; i >= 0; i--) {
        const fiber = gate.fibers[i]
        if (!fiber.runtime!.fibers.has(fiber)) gate.fibers.splice(i, 1)
      }
      gate.acquired = gate.fibers.length
      gate.applies = 0
    })

    afterEach(async () => {
      // The next reload must not stop on this test's barrier.
      disarm(gate)
      const spec = include.resolve('live')
      component.restore()
      const reloaded = ctx.std.hmr.reconcile(() => [component.path])
      await reloaded
      if (!spec) {
        // The reload above does not reimport a component that is no longer mounted.
        dropCached('component-disabled-hmr')
        include.create({ id: 'live', name: './component-disabled-hmr' })
      } else if (spec.config.disabled) {
        include.update('live', { disabled: false })
      }
      await include.settle()
      await waitFor(() => ctx.events.bail('hmr-test/get-value') === 'initial')
    }, 20000)

    afterAll(async () => {
      disarm(gate)
      delete (globalThis as any).__hmrGate
      await root?.dispose()
    })

    it('does not rebuild an entry disabled during unload', async () => {
      const spec = include.resolve('live')!
      const previous = spec['_innerFiber']!
      const inside = arm(gate)
      component.modify(content => content.replace("value = 'initial'", "value = 'should-not-live'"))
      const reloaded = ctx.std.hmr.reconcile(() => [component.path])
      await inside

      include.update('live', { disabled: true })
      gate.release?.()
      await reloaded
      await include.settle()

      expect(spec.config.disabled).to.equal(true)
      expect(previous.state).to.equal(FiberState.DISPOSED)
      expect(ctx.events.bail('hmr-test/get-value')).to.equal(undefined)
      expect(gate.applies).to.equal(0)
      expect(liveIds(gate)).to.deep.equal([])
    }, 15000)

    it('does not rebuild an entry removed during unload', async () => {
      const spec = include.resolve('live')!
      const previous = spec['_innerFiber']!
      const inside = arm(gate)
      component.modify(content => content.replace("value = 'initial'", "value = 'removed-value'"))
      const reloaded = ctx.std.hmr.reconcile(() => [component.path])
      await inside

      include.remove('live')
      gate.release?.()
      await reloaded
      await include.settle()

      expect(previous.state).to.equal(FiberState.DISPOSED)
      expect(ctx.events.bail('hmr-test/get-value')).to.equal(undefined)
      expect(gate.applies).to.equal(0)
      expect(liveIds(gate)).to.deep.equal([])
    }, 15000)

    it('does not duplicate an entry disabled and re-enabled during unload', async () => {
      const spec = include.resolve('live')!
      const previous = spec['_innerFiber']!
      const inside = arm(gate)
      component.modify(content => content.replace("value = 'initial'", "value = 'second-init'"))
      const reloaded = ctx.std.hmr.reconcile(() => [component.path])
      await inside

      include.update('live', { disabled: true })
      await waitFor(() => spec.config.disabled === true)
      include.update('live', { disabled: false })
      gate.release?.()
      await reloaded
      await include.settle()

      expect(previous.state).to.equal(FiberState.DISPOSED)
      expect(ctx.events.bail('hmr-test/get-value')).to.equal('second-init')
      expect(gate.applies).to.equal(1)
      expect(liveIds(gate)).to.deep.equal([spec['_innerFiber']!.id])
    }, 15000)

    it('rebuilds a child of an active host that reused the component', async () => {
      const spec = include.resolve('live')!
      const previous = spec['_innerFiber']!
      include.create({ id: 'host', name: './component-host' })
      await include.settle()
      const host = include.resolve('host')!
      const hostRoot = host['_innerFiber']!
      try {
        await waitFor(() => liveIds(gate).length === 2)
        const appliesBefore = gate.applies

        const inside = arm(gate)
        component.modify(content => content.replace("value = 'initial'", "value = 'from-host'"))
        const reloaded = ctx.std.hmr.reconcile(() => [component.path])
        await inside
        await waitFor(() => gate.acquired === 0)
        gate.release?.()
        await reloaded
        await waitFor(() => ctx.events.bail('hmr-test/get-value') === 'from-host')

        // both the spec root and the child of the host are rebuilt in place
        expect(gate.applies - appliesBefore).to.equal(2)
        expect(spec['_innerFiber']).to.equal(previous)
        expect(liveIds(gate)).to.have.length(2)
        // rebuilding the child does not take over the host's spec root
        expect(host['_innerFiber']).to.equal(hostRoot)

        include.update('host', { disabled: true })
        await include.settle()
        expect(hostRoot.state).to.equal(FiberState.DISPOSED)
        expect(liveIds(gate)).to.deep.equal([spec['_innerFiber']!.id])
      } finally {
        include.remove('host')
        await include.settle()
      }
    }, 15000)

    it('skips a child whose host is replaced during unload', async () => {
      const warnings: string[] = []
      const dispose = ctx.get('std:logger')!.exporter({
        export(message) {
          if (message.type === 'warn') warnings.push(message.args[0])
        },
      })
      try {
        include.create({ id: 'host', name: './component-host' })
        await include.settle()
        const host = include.resolve('host')!
        const hostRoot = host['_innerFiber']!
        await waitFor(() => liveIds(gate).length === 2)

        const inside = arm(gate)
        component.modify(content => content.replace("value = 'initial'", "value = 'host-replaced'"))
        const reloaded = ctx.std.hmr.reconcile(() => [component.path])
        await inside
        await waitFor(() => gate.acquired === 0)

        include.update('host', { disabled: true })
        await waitFor(() => !hostRoot.runtime!.fibers.has(hostRoot))
        include.update('host', { disabled: false })

        gate.release?.()
        await reloaded
        await include.settle()

        // the stale child would be rebuilt under the disposed host and throw
        expect(warnings.filter(w => w.includes('failed to reload'))).to.deep.equal([])
        // the spec root and the child mounted by the new host
        expect(liveIds(gate).length).to.equal(2)
      } finally {
        dispose()
        include.remove('host')
        await include.settle()
      }
    }, 15000)
  })
})
