import { Context, Service } from 'cordis'
import type {} from '@cordisjs/logger'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import z from 'schemastery'
import type {} from '@cordisjs/fs'
import { AgentInfo, detectAgent } from './agent.ts'
import { applyChanges, DependencyChanges, normalizeChanges, stringifyManifest } from './manifest.ts'
import { createEnv, run } from './process.ts'
import { FileBackup } from './backup.ts'
import { realpath } from './files.ts'
import { reread } from './retry.ts'
import { diffState, StateDiff } from './state.ts'

export type { AgentInfo, AgentKind, AgentLayout, AgentName } from './agent.ts'
export type { DependencyChanges } from './manifest.ts'
export type { InstallState, PackageChange, PackageState, StateDiff } from './state.ts'

declare module 'cordis' {
  interface Context {
    /**
     * Package manager service for detecting the workspace package manager and installing dependencies.
     * @rename std.packageManager
     */
    'std:packageManager': PackageManager
  }
}

/** Service that detects the project package manager and executes transactional dependency installations. */
class PackageManager extends Service {
  /** Services required by `PackageManager`. */
  static inject = ['std:fs']

  /** the real path of the nearest directory with a `package.json` from `ctx.std.fs.baseUrl` */
  protected root!: string

  private _queue: Promise<unknown> = Promise.resolve()

  constructor(
    ctx: Context,
    /**
     * Configuration options for the package manager service.
     * @experimental
     */
    protected config: PackageManager.Config,
  ) {
    super(ctx, 'std:packageManager')
  }

  async* [Service.init]() {
    // Node.js has a working directory, so `baseUrl` is set
    const start = fileURLToPath(this.ctx.std.fs.baseUrl!)
    let root = await realpath(start)
    while (!existsSync(join(root, 'package.json'))) {
      const parent = dirname(root)
      if (parent === root) throw new Error(`no package.json is found from ${start}`)
      root = parent
    }
    this.root = root
  }

  /** Detect and return metadata for the active package manager at `root`. */
  async agent(): Promise<AgentInfo> {
    return (await detectAgent(this.root, createEnv())).info
  }

  /**
   * Apply dependency changes to `package.json` and run the package manager install.
   * Concurrent calls are serialized, and failures restore `package.json`, lockfiles and `node_modules`.
   */
  install(changes: DependencyChanges | [string, string | null][], options: PackageManager.InstallOptions = {}) {
    const entries = normalizeChanges(changes)
    const task = this._queue.then(() => this._install(entries, options))
    this._queue = task.catch(() => {})
    return task
  }

  private async _install(changes: [string, string | null][], options: PackageManager.InstallOptions): Promise<PackageManager.InstallResult> {
    options.signal?.throwIfAborted()
    const root = this.root
    const env = createEnv()
    const { info: agent, adapter, readState } = await detectAgent(root, env)
    if (!adapter.lockfiles.some(file => existsSync(resolve(root, file)))) {
      throw new Error(`${root} has no lockfile, expected ${adapter.lockfiles.join(' or ')}`)
    }

    const manifestPath = resolve(root, 'package.json')
    const original = await readFile(manifestPath, 'utf8')
    const manifest = JSON.parse(original)
    const before = await readState()
    const backup = await FileBackup.create(['package.json', ...adapter.lockfiles, ...adapter.restoredFiles].map(file => resolve(root, file)))
    options.signal?.throwIfAborted()

    const runOptions = {
      cwd: root,
      env,
      timeout: this.config.timeout,
      onOutput: (chunk: string) => this.ctx.get('std:logger')?.debug(chunk.trimEnd()),
    }
    try {
      await writeFile(manifestPath, stringifyManifest(applyChanges(manifest, changes), original))
      await run(agent.executable, adapter.installArgs, { ...runOptions, signal: options.signal })
      return { agent, ...diffState(root, before, await reread(readState, options.signal)) }
    } catch (error) {
      try {
        await backup.restore()
        // not cancellable, since it restores the state before the call
        await run(agent.executable, adapter.recoverArgs, runOptions)
      } catch (recoverError) {
        throw new AggregateError([error, recoverError], 'installation failed, and node_modules could not be restored from the lockfile')
      }
      throw error
    }
  }
}

namespace PackageManager {
  /**
   * Configuration options for `PackageManager`.
   * @experimental
   */
  export interface Config {
    /** Inactivity timeout in milliseconds before terminating the package manager process. */
    timeout: number
  }

  /**
   * Configuration schema for `PackageManager`.
   * @experimental
   */
  export const Config: z<Config> = z.object({
    timeout: z.natural().role('ms').default(600000).description('Terminate the agent after it produces no output for this long, in milliseconds.'),
  })

  export interface InstallOptions {
    /** Abort signal to cancel installation before or during package manager execution. */
    signal?: AbortSignal
  }

  export interface InstallResult extends StateDiff {
    /** Metadata for the package manager that performed the installation. */
    agent: AgentInfo
  }
}

export default PackageManager
