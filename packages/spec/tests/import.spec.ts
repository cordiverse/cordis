import { afterEach, describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import Fs from '@cordisjs/fs'
import NodeFs from '@cordisjs/fs-node'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { getImporter, importModule, ModuleNotFoundError, setImporter, unwrapExports } from '../src/import.ts'

describe('importModule()', () => {
  const baseUrl = new URL('./fixtures/', import.meta.url).href
  const frames = () => ['    at a (/app/components.yml:1:3)']
  const initialImporter = getImporter()
  const roots: string[] = []
  const contexts: Context[] = []

  afterEach(async () => {
    setImporter(initialImporter)
    await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
  })

  /** A file system on the local disk, whose base URL defaults to the working directory. */
  async function createFs(baseUrl?: string) {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.use(Fs, { baseUrl })
    await ctx.use(NodeFs)
    return ctx.std.fs
  }

  function setup(message: string) {
    setImporter(async () => {
      throw Object.assign(new Error(message), { code: 'ERR_MODULE_NOT_FOUND' })
    })
  }

  it('keeps the hints of Node after the first line', async () => {
    setup([
      `Cannot find module '/app/component' imported from ${fileURLToPath(baseUrl)}`,
      'Did you mean to import "./component.js"?',
    ].join('\n'))

    const error = await importModule('./component', await createFs(baseUrl), frames).catch(error => error)
    expect(error).toBeInstanceOf(ModuleNotFoundError)
    expect(error.specifier).toBe('./component')
    expect(error.message).toBe(`Cannot find module '/app/component'\nDid you mean to import "./component.js"?`)
    expect(error.stack).toBe([
      `ModuleNotFoundError: Cannot find module '/app/component'`,
      'Did you mean to import "./component.js"?',
      '    at a (/app/components.yml:1:3)',
    ].join('\n'))
  })

  it('leaves a module imported by another one to Node', async () => {
    const message = [
      `Cannot find module '/app/dependency' imported from /app/component.js`,
      'Did you mean to import "./dependency.js"?',
    ].join('\n')
    setup(message)

    const error = await importModule('./component', await createFs(baseUrl), frames).catch(error => error)
    expect(error).not.toBeInstanceOf(ModuleNotFoundError)
    expect(error.message).toBe(message)
  })

  it('unwraps default and __esModule interop exports', () => {
    const fn = () => {}
    expect(unwrapExports(null)).toBe(null)
    expect(unwrapExports(undefined)).toBe(undefined)
    expect(unwrapExports({ default: fn })).toBe(fn)
    expect(unwrapExports({ default: { __esModule: true, default: fn } })).toBe(fn)
    expect(unwrapExports(fn)).toBe(fn)
  })

  it('resolves bare specifiers against baseUrl when internal importer is absent', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cordis-spec-import-'))
    roots.push(root)
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'fixture-app', type: 'module' }))
    const dep = join(root, 'node_modules', 'fixture-spec-dep')
    await mkdir(dep, { recursive: true })
    await writeFile(join(dep, 'package.json'), JSON.stringify({
      name: 'fixture-spec-dep',
      type: 'module',
      exports: { '.': { import: './index.js' } },
    }))
    await writeFile(join(dep, 'index.js'), 'export const tag = "bare-dep"\n')
    await mkdir(join(root, 'sub'))

    setImporter(undefined)
    const dirUrl = pathToFileURL(join(root, 'sub')).href + '/'
    const mod = await importModule('fixture-spec-dep', await createFs(dirUrl))
    expect(mod.tag).toBe('bare-dep')
  })

  it.for(['fallback', 'internal'] as const)(
    'resolves bare and missing specifiers consistently against the default base URL (%s)',
    async (mode, ctx) => {
      if (mode === 'internal' && !initialImporter) ctx.skip()
      const root = await mkdtemp(join(tmpdir(), 'cordis-spec-cwd-'))
      roots.push(root)
      await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'cwd-fixture', type: 'module' }))
      const dep = join(root, 'node_modules', 'fixture-cwd-dep')
      await mkdir(dep, { recursive: true })
      await writeFile(join(dep, 'package.json'), JSON.stringify({
        name: 'fixture-cwd-dep',
        type: 'module',
        exports: { '.': { import: './index.js' } },
      }))
      await writeFile(join(dep, 'index.js'), 'export const tag = "cwd-dep"\n')

      const prev = process.cwd()
      process.chdir(root)
      try {
        setImporter(mode === 'internal' ? initialImporter : undefined)
        const fs = await createFs()
        const mod = await importModule('fixture-cwd-dep', fs)
        expect(mod.tag).toBe('cwd-dep')
        const bare = await importModule('cordis-nonexistent-bare-pkg', fs, frames).catch(error => error)
        expect(bare).toBeInstanceOf(ModuleNotFoundError)
        const rel = await importModule('./cordis-nonexistent-relative.mjs', fs, frames).catch(error => error)
        expect(rel).toBeInstanceOf(ModuleNotFoundError)
      } finally {
        process.chdir(prev)
      }
    },
  )
})
