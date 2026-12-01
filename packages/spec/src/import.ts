import { composeError } from 'cordis'
import type { Fs } from '@cordisjs/fs'
import { Dict } from 'cosmokit'
import { createRequire } from 'node:module'
import { normalize } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// A Windows drive-letter path, e.g. `C:\app\component.js` or `C:/app/component.js`.
const driveLetter = /^[A-Za-z]:[\\/]/

// Node names the modules only in the message:
// `Cannot find (module|package) '<target>' imported from <parent>`
function parseNotFound(error: any) {
  if (error?.code !== 'ERR_MODULE_NOT_FOUND' || typeof error.message !== 'string') return
  // later lines are hints, e.g. `Did you mean to import ...?`
  const [first, ...hints] = error.message.split('\n') as string[]
  const match = first.match(/^(Cannot find (?:module|package) '.*') imported from (.*)$/)
  if (match) return { description: match[1], parent: match[2], hints }
}

// A host such as Vite names the parent with forward slashes on Windows.
function toPath(url: string) {
  try {
    return url.startsWith('file:') ? fileURLToPath(url) : normalize(url)
  } catch {
    return url
  }
}

export class ModuleNotFoundError extends Error {
  name = 'ModuleNotFoundError'
  code = 'ERR_MODULE_NOT_FOUND'

  constructor(public specifier: string, message: string) {
    super(message)
  }
}

/** The `import` method of Node's internal ESM loader. */
export type Importer = (specifier: string, parentURL: string | undefined, importAttributes: ImportAttributes) => Promise<any>

/**
 * Get the importer of Node's internal ESM loader, through `--expose-internals`
 * or `node-addon-require-builtin`, or `undefined` when it is unreachable.
 */
function resolveImporter(): Importer | undefined {
  const require = createRequire(import.meta.url)
  const id = 'internal/modules/esm/loader'
  let internal: any
  if (process.execArgv.includes('--expose-internals')) {
    try {
      internal = require(id)
    } catch {}
  }
  if (!internal) {
    try {
      internal = require('node-addon-require-builtin').requireBuiltin(id)
    } catch {}
  }
  const loader = internal?.getOrInitializeCascadedLoader?.()
  if (typeof loader?.import === 'function') return loader.import.bind(loader)
}

// `null` until resolved
let importer: Importer | undefined | null = null

/** The importer through which components are imported, if any. */
export function getImporter() {
  if (importer === null) importer = resolveImporter()
  return importer
}

/**
 * Replace the importer; `undefined` imports with the dynamic `import()`.
 * @returns the previous importer.
 */
export function setImporter(value: Importer | undefined) {
  const previous = getImporter()
  importer = value
  return previous
}

/** Get the component exported by a module namespace. */
export function unwrapExports(exports: any) {
  if (exports === null || exports === undefined) return exports
  exports = exports.default ?? exports
  // https://github.com/evanw/esbuild/issues/2623
  // https://esbuild.github.io/content-types/#default-interop
  if (!exports?.__esModule) return exports
  return exports.default ?? exports
}

type Resolve = (specifier: string) => string

// Order matters: the directory ignores itself before the helper appears in it.
const HELPER_FILES = {
  '.gitignore': '# created by Cordis automatically\n*\n',
  // The one-argument form of `import.meta.resolve` anchors on this file, so
  // resolution happens in the project scope. A resolve call also survives a
  // bundling host, which transforms modules inside its root and redirects the
  // `import()` in them to its own resolver.
  'resolve.mjs': 'export default (specifier) => import.meta.resolve(specifier)\n',
}

const resolvers: Dict<Promise<Resolve | undefined>> = Object.create(null)

/** Nearest ancestor of the directory of `baseUrl` that owns a `package.json`, if any. */
async function findScope(fs: Fs, baseUrl: string) {
  let dir = new URL('.', baseUrl)
  while (true) {
    if (await fs.exists(new URL('package.json', dir))) return dir
    const parent = new URL('..', dir)
    if (parent.href === dir.href) return
    dir = parent
  }
}

async function write(fs: Fs, url: URL, content: string) {
  const file = fs.file(url)
  // The helper content is constant; skipping an identical rewrite avoids
  // repeating the rename that another process may have blocked.
  if (await file.text().catch(() => undefined) === content) return
  // Another process may be writing the same file; an atomic write lets a
  // concurrent reader observe only the complete helper.
  await file.write(content, { atomic: true })
}

async function _createResolve(fs: Fs, scope: URL): Promise<Resolve | undefined> {
  const dir = new URL('.cordis/', scope)
  try {
    await fs.mkdir(dir, { recursive: true })
    for (const [name, content] of Object.entries(HELPER_FILES)) {
      await write(fs, new URL(name, dir), content)
    }
    // the file system may serve `file:` with a storage that Node cannot import from
    return (await import(/* @vite-ignore */ new URL('resolve.mjs', dir).href)).default
  } catch {
    // Read-only file systems are legitimate; the caller falls back to a native `import()`.
  }
}

/**
 * Create a helper inside the project of `baseUrl` that resolves a bare name
 * from that project, or `undefined` if none can be created. Node imports the
 * helper as a local file, so the project is located through a `file:` URL.
 */
async function createResolve(fs: Fs, baseUrl: string | undefined) {
  if (!baseUrl?.startsWith('file:')) return
  const scope = await findScope(fs, baseUrl).catch(() => undefined)
  if (!scope) return
  const resolve = await (resolvers[scope.href] ??= _createResolve(fs, scope))
  // A scope that cannot be prepared may succeed on a later attempt.
  if (!resolve) delete resolvers[scope.href]
  return resolve
}

/**
 * Import the module named by a spec. A relative name is resolved against the
 * base URL of `fs`, which a bare name also uses to locate the project.
 */
export function importModule(name: string, fs: Fs, getStack?: () => string[]): Promise<any> {
  const baseUrl = fs.baseUrl?.href
  // On Windows, a drive-letter path is converted with `pathToFileURL`.
  if (process.platform === 'win32' && driveLetter.test(name)) {
    name = pathToFileURL(name).href
  }
  // to tell `name` apart from a module it imports
  let parent: string | undefined
  // the helper resolves `name` only
  let unresolved: unknown
  return composeError(async (info) => {
    // ModuleJob.run
    // onImport.tracePromise.__proto__
    // internal.import
    info.offset += 3
    const current = getImporter()
    const anchor = baseUrl ?? (typeof process === 'undefined' ? undefined : pathToFileURL(process.cwd() + '/').href)
    if (current) {
      parent = anchor
      return await current(name, baseUrl, {})
    } else if (name.startsWith('.')) {
      parent = import.meta.url
      return await import(/* @vite-ignore */ new URL(name, anchor).href)
    } else {
      // An `import()` written here anchors on this file, reaching this package's
      // own dependencies. A helper inside the base URL's project supplies that
      // project as the anchor; the plain import applies when no project can be located.
      const resolve = await createResolve(fs, anchor)
      let url = name
      if (resolve) {
        try {
          url = resolve(name)
        } catch (error) {
          unresolved = error
          throw error
        }
      }
      parent = import.meta.url
      return await import(/* @vite-ignore */ url)
    }
  }, getStack).catch((error: unknown) => {
    const notFound = parseNotFound(error)
    if (!notFound) throw error
    if (error !== unresolved && (!parent || toPath(notFound.parent) !== toPath(parent))) throw error
    const result = new ModuleNotFoundError(name, [notFound.description, ...notFound.hints].join('\n'))
    const frames = getStack?.() ?? []
    // Node's frames are those of its resolver
    if (frames.length) result.stack = [`${result.name}: ${result.message}`, ...frames].join('\n')
    throw result
  })
}
