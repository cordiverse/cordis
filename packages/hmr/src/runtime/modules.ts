import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { getModuleJobs, ModuleJob, ModuleLoader, ModuleStatus } from './internal.ts'

// a builtin has no file and no dependencies to follow
function isBuiltin(url: string) {
  return url.startsWith('node:')
}

function toPath(url: string) {
  if (url.startsWith('file:')) return fileURLToPath(url)
}

// whether a linked job has an uninstantiated module that fails to instantiate
function failsToInstantiate(job: ModuleJob) {
  if (!Array.isArray(job.linked)) return false
  if (job.module?.getStatus() !== ModuleStatus.Uninstantiated) return false
  try {
    job.module.instantiate()
    return false
  } catch {
    return true
  }
}

/**
 * The modules that Node has loaded, in its ESM load cache and its CJS module
 * cache. A module is identified by its URL. A CJS module imported through
 * `import()` is in both caches under the URL of its file.
 *
 * The load cache, Node's `LoadCache`, is accessed through `Map.prototype`:
 * - an entry is `{ [type]: ModuleJob }`, one job per value of the `type`
 *   import attribute;
 * - its own `delete(url)` only clears the `javascript` slot and keeps the entry;
 * - it extends Node's internal `SafeMap`, which has the internal slots of
 *   `Map`, although `loadCache instanceof Map` is false.
 */
export class ModuleCaches {
  private _cjs = createRequire(import.meta.url).cache

  constructor(private _loader: ModuleLoader) {}

  /** Whether a module is loaded under `url` in either cache. */
  has(url: string) {
    if (Map.prototype.has.call(this._loader.loadCache, url)) return true
    const path = toPath(url)
    return !!path && path in this._cjs
  }

  /** The URLs of the loaded modules, in either cache. */
  urls() {
    const urls = new Set(Map.prototype.keys.call(this._loader.loadCache) as Iterable<string>)
    for (const path of Object.keys(this._cjs)) urls.add(pathToFileURL(path).href)
    return urls
  }

  /**
   * The namespace of the module job of `url` imported without the `type`
   * attribute, if its module is evaluating or evaluated. A module that is
   * instantiated has a namespace but may never be evaluated, e.g. when the
   * evaluation of a module before it in the same graph fails.
   */
  namespace(url: string): unknown {
    const module = this._loader.loadCache.get(url)?.module
    const status = module?.getStatus()
    if (status !== ModuleStatus.Evaluating && status !== ModuleStatus.Evaluated) return
    return module!.getNamespace()
  }

  /**
   * The exports of the CJS module of `url`, or `undefined` if there is no
   * such module or it has not finished loading.
   */
  exports(url: string): unknown {
    const path = toPath(url)
    const module = path ? this._cjs[path] : undefined
    if (module?.loaded) return module.exports
  }

  /**
   * The direct dependencies of a module: the modules linked by its module
   * jobs in every type slot, and the children of its CJS module. A job that
   * is not linked or failed to link contributes no dependencies.
   */
  async edges(url: string) {
    const edges = new Set<string>()
    await Promise.all(getModuleJobs(this._loader.loadCache, url).map(async (job) => {
      let linked: ModuleJob[]
      try {
        linked = Array.from(await job.linked ?? [])
      } catch {
        return
      }
      for (const child of linked) edges.add(child.url)
    }))
    for (const child of this.children(url)) edges.add(child)
    return edges
  }

  /** The URLs of the children of the CJS module of `url`. */
  children(url: string) {
    const path = toPath(url)
    return ((path && this._cjs[path]?.children) || []).map(child => pathToFileURL(child.filename).href)
  }

  /**
   * Remove the module jobs that failed to load, link or evaluate, each from
   * its own type slot, so that the next import of their modules tries again.
   * Node keeps such a job in the load cache, and every later import of the
   * module throws its error again. A job in progress has not failed and is
   * kept. The CJS module cache is left alone: Node removes a CJS module whose
   * evaluation failed.
   *
   * A job has failed if
   * - its module is errored,
   * - its `modulePromise`, `linked` or `instantiated` promise has been
   *   rejected, which runs the handlers before the next macrotask, or
   * - its `linked` is an array and its module fails to instantiate, which is
   *   checked only if no job in the load cache is linked asynchronously.
   *
   * The last condition detects a failed instantiation of a `ModuleJobSync`,
   * which sets no `instantiated` promise. V8 returns a module whose
   * instantiation failed to the uninstantiated status, which is also the
   * status of a module whose instantiation has not been attempted.
   *
   * A job whose `linked` is an array has linked its own module, but the jobs
   * that it links may be linked asynchronously, with a promise as `linked`:
   * - if no job in the load cache has such a promise, every module in the
   *   graph of the job is linked, and its instantiation has a determined
   *   outcome;
   * - otherwise, a module in the graph may still be linking, and its
   *   instantiation may fail only for that reason. This is the case for
   *   `require(esm)` in a process that has imported a module on Node 22 and 23.
   *
   * In the first case, the sweep instantiates every such module that is
   * uninstantiated:
   * - if this throws, the job has failed;
   * - otherwise, the module stays instantiated, which its next import
   *   accepts. Instantiation runs no user code.
   */
  async sweep() {
    interface ModuleCheck {
      url: string
      entry: Record<string, ModuleJob | undefined>
      type: string
      job: ModuleJob
      failed: boolean
    }
    const loadCache = this._loader.loadCache
    const checks: ModuleCheck[] = []
    let asyncLinked = false
    for (const url of Map.prototype.keys.call(loadCache) as Iterable<string>) {
      if (isBuiltin(url)) continue
      const entry: Record<string, ModuleJob | undefined> = Map.prototype.get.call(loadCache, url)
      for (const type in entry) {
        const job = entry[type]
        if (!job) continue
        const check = { url, entry, type, job, failed: job.module?.getStatus() === ModuleStatus.Errored }
        if (job.linked && !Array.isArray(job.linked)) asyncLinked = true
        for (const promise of [job.modulePromise, job.linked, job.instantiated]) {
          if (!promise || Array.isArray(promise)) continue
          promise.then(undefined, () => check.failed = true)
        }
        checks.push(check)
      }
    }
    await new Promise(resolve => setImmediate(resolve))
    for (const { url, entry, type, job, failed } of checks) {
      if (entry[type] !== job) continue
      if (!failed && (asyncLinked || !failsToInstantiate(job))) continue
      delete entry[type]
      if (!Object.values(entry).some(Boolean)) {
        Map.prototype.delete.call(loadCache, url)
      }
    }
  }

  /**
   * Remove modules from both caches, so that their next import evaluates
   * their files again. Existing references keep the old instances.
   * @returns a backup of the removed entries
   */
  evict(urls: Iterable<string>): ModuleBackup {
    const esm = new Map<string, unknown>()
    const cjs = new Map<string, NodeJS.Module>()
    for (const url of urls) {
      const entry = Map.prototype.get.call(this._loader.loadCache, url)
      if (entry) esm.set(url, entry)
      const path = toPath(url)
      if (path && this._cjs[path]) cjs.set(path, this._cjs[path])
      this._delete(url)
    }
    return {
      restore: (urls) => {
        for (const url of urls) {
          this._delete(url)
          if (esm.has(url)) Map.prototype.set.call(this._loader.loadCache, url, esm.get(url))
          const path = toPath(url)
          if (path && cjs.has(path)) this._cjs[path] = cjs.get(path)
        }
      },
    }
  }

  private _delete(url: string) {
    Map.prototype.delete.call(this._loader.loadCache, url)
    const path = toPath(url)
    if (path) delete this._cjs[path]
  }
}

/** The entries removed by {@link ModuleCaches.evict}. */
export interface ModuleBackup {
  /**
   * Put the removed entries of `urls` back in place of the current ones. A
   * module that was not loaded when it was evicted is removed again.
   */
  restore(urls: Iterable<string>): void
}
