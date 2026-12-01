import { composeError } from 'cordis'
import { createRequire } from 'node:module'
import { normalize } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createResolve } from './resolve.ts'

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

/**
 * Import the module named by a spec. A relative name is resolved against
 * `baseUrl`, which a bare name also uses to locate the project.
 */
export function importModule(name: string, baseUrl?: string, getStack?: () => string[]): Promise<any> {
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
      const resolve = await createResolve(anchor)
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
