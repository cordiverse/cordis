import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ModuleCaches, ModuleLoader } from '../src/runtime/index.ts'

const loader = ModuleLoader.fromInternal()!
const modules = new ModuleCaches(loader)
const importModule = (specifier: string, parentURL: string) => loader.import(specifier, parentURL, {})

// Evaluations are counted on `globalThis`, which every instance of a module shares.
const counts: Record<string, number> = (globalThis as any).__hmrRuntimeModules = {}

let dir: string

function fixture(name: string, content: string) {
  const path = join(dir, name)
  writeFileSync(path, content)
  return pathToFileURL(path).href
}

function counted(name: string, body = '') {
  return `globalThis.__hmrRuntimeModules[${JSON.stringify(name)}] = (globalThis.__hmrRuntimeModules[${JSON.stringify(name)}] ?? 0) + 1\n${body}`
}

describe('ModuleCaches', () => {
  beforeAll(() => {
    // module URLs are real paths, e.g. /private/var on macOS
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'hmr-runtime-modules-')))
  })

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('lists the modules of both caches', async () => {
    const esm = fixture('list.mjs', 'export const value = 1')
    const cjs = fixture('list.cjs', 'module.exports = 1')
    await importModule(esm, import.meta.url)
    createRequire(import.meta.url)(fileURLToPath(cjs))
    expect(modules.urls()).to.include(esm).and.include(cjs)
    expect(modules.has(esm)).to.be.true
    expect(modules.has(cjs)).to.be.true
    expect(modules.has(fixture('list-unloaded.mjs', ''))).to.be.false
  })

  it('reports static imports and CommonJS children as edges', async () => {
    const leaf = fixture('edges-leaf.mjs', 'export default 1')
    const child = fixture('edges-child.cjs', 'module.exports = 1')
    const parent = fixture('edges-parent.cjs', `require('./edges-child.cjs')`)
    const root = fixture('edges-root.mjs', `import './edges-leaf.mjs'\nimport './edges-parent.cjs'`)
    await importModule(root, import.meta.url)
    expect([...await modules.edges(root)]).to.have.members([leaf, parent])
    expect([...await modules.edges(parent)]).to.have.members([child])
  })

  it('reads the namespace of an evaluated module only', async () => {
    const ok = fixture('namespace-ok.mjs', 'export const value = 1')
    const broken = fixture('namespace-broken.mjs', 'export const value = 1\nthrow new Error("broken")')
    await importModule(ok, import.meta.url)
    await expect(importModule(broken, import.meta.url)).rejects.toThrow('broken')
    expect(modules.namespace(ok)).to.have.property('value', 1)
    expect(modules.namespace(broken)).to.be.undefined
    expect(modules.namespace(fixture('namespace-unloaded.mjs', ''))).to.be.undefined
  })

  it('does not read the namespace of a module that is instantiated but not evaluated', async () => {
    await importModule(fixture('namespace-skipped-dep.mjs', 'export const value = 1'), import.meta.url)
    fixture('namespace-skipped-before.mjs', 'throw new Error("before")')
    const skipped = fixture('namespace-skipped.mjs', `export { value } from './namespace-skipped-dep.mjs'`)
    const root = fixture('namespace-skipped-root.mjs', `import './namespace-skipped-before.mjs'\nimport './namespace-skipped.mjs'`)
    await expect(importModule(root, import.meta.url)).rejects.toThrow('before')
    expect(modules.namespace(skipped)).to.be.undefined
  })

  it('reads the exports of a CommonJS module that has finished loading only', () => {
    let early: unknown = 'unread'
    const url = fixture('exports.cjs', 'exports.value = 1\nglobalThis.__hmrReadExports()')
    ;(globalThis as any).__hmrReadExports = () => early = modules.exports(url)
    createRequire(import.meta.url)(fileURLToPath(url))
    expect(early).to.be.undefined
    expect(modules.exports(url)).to.have.property('value', 1)
    expect(modules.exports(fixture('exports-unloaded.cjs', ''))).to.be.undefined
  })

  it('evaluates an evicted module again on its next import', async () => {
    const url = fixture('evict.mjs', counted('evict', 'export const value = 1'))
    const cjs = fixture('evict.cjs', counted('evict.cjs', 'module.exports = 1'))
    await importModule(url, import.meta.url)
    await importModule(cjs, import.meta.url)
    modules.evict([url, cjs])
    expect(modules.has(url)).to.be.false
    expect(modules.has(cjs)).to.be.false
    await importModule(url, import.meta.url)
    await importModule(cjs, import.meta.url)
    expect(counts.evict).to.equal(2)
    expect(counts['evict.cjs']).to.equal(2)
  })

  it('restores the evicted instances', async () => {
    const url = fixture('restore.mjs', 'export const value = {}')
    const before = await importModule(url, import.meta.url)
    const backup = modules.evict([url])
    const replaced = await importModule(url, import.meta.url)
    expect(replaced.value).not.to.equal(before.value)
    backup.restore([url])
    expect((await importModule(url, import.meta.url)).value).to.equal(before.value)
  })

  it('removes a module on restore that was not loaded when evicted', async () => {
    const url = fixture('restore-unloaded.mjs', 'export const value = 1')
    const backup = modules.evict([url])
    await importModule(url, import.meta.url)
    backup.restore([url])
    expect(modules.has(url)).to.be.false
  })

  it('lets a module that failed to load be imported again after a sweep', async () => {
    const url = fixture('sweep.json', '{"value":')
    await expect(loader.import(url, import.meta.url, { type: 'json' })).rejects.toThrow()
    fixture('sweep.json', '{"value":1}')
    await modules.sweep()
    expect(await loader.import(url, import.meta.url, { type: 'json' })).to.have.nested.property('default.value', 1)
  })

  it('lets a module that failed to evaluate be imported again after a sweep', async () => {
    const url = fixture('sweep.mjs', 'throw new Error("broken")')
    await expect(importModule(url, import.meta.url)).rejects.toThrow('broken')
    fixture('sweep.mjs', 'export const value = 1')
    await modules.sweep()
    expect(await importModule(url, import.meta.url)).to.have.property('value', 1)
  })

  it('lets a module that failed to link be imported again after a sweep', async () => {
    const url = fixture('sweep-link.mjs', `import { missing } from './sweep-link-dep.mjs'\nexport const value = missing`)
    fixture('sweep-link-dep.mjs', 'export const other = 1')
    await expect(importModule(url, import.meta.url)).rejects.toThrow(SyntaxError)
    fixture('sweep-link.mjs', `import { other } from './sweep-link-dep.mjs'\nexport const value = other`)
    await modules.sweep()
    expect(await importModule(url, import.meta.url)).to.have.property('value', 1)
  })

  it('keeps the jobs that have not failed through a sweep', async () => {
    const url = fixture('sweep-kept.mjs', counted('sweep-kept'))
    await importModule(url, import.meta.url)
    // a job in progress has not failed either
    const pendingURL = fixture('sweep-pending.mjs', counted('sweep-pending', 'export const state = {}'))
    const pending = importModule(pendingURL, import.meta.url)
    await modules.sweep()
    await importModule(url, import.meta.url)
    expect(counts['sweep-kept']).to.equal(1)
    expect((await importModule(pendingURL, import.meta.url)).state).to.equal((await pending).state)
    expect(counts['sweep-pending']).to.equal(1)
  })
})
