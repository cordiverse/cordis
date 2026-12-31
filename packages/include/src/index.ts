import { Context, Fiber, Service, ValidationError } from 'cordis'
import type {} from '@cordisjs/logger'
import { FsError } from '@cordisjs/fs'
import { deepEqual, Dict, omit } from 'cosmokit'
import { extname } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { LineCounter, YAMLError } from 'yaml'
import { isJsExpr, isRawValue, SourceLocation, Spec, SpecConfig, SpecHost, validateSpecConfig } from '@cordisjs/spec'
import { Group } from '@cordisjs/group'
import {
  applyJournal, diffOptions, findEntry, FlatEntry, flatten, GROUP_NAME, Journal, members, merge, reconcile,
} from './journal.ts'
import { applyPatches, embeddedList, PatchIndex, PatchOptions, routeJournal } from './patch.ts'
import { dumpYaml, parseSyntax, seek, seekExpr, Syntax, unresolvedAliases } from './yaml.ts'

export type { PatchOptions } from './patch.ts'

const types: Record<string, string> = {
  '.json': 'application/json',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
}

/**
 * Pipeline stage at which loading a configuration file can fail.
 * @experimental
 */
export type ConfigStage = 'read' | 'parse' | 'validate'

interface Snapshot {
  /** The text of the file. */
  content: string
  /** The entries parsed from the text. */
  data: SpecConfig[]
  /** Parsed on first use. */
  syntax?: Syntax
}

// e.g. `at position 17 (line 2 column 16)`
const jsonPosition = /\s+at position (\d+)(?: \(line \d+ column \d+\))?$/

/**
 * Structured issue reported by `ConfigFileError`.
 * @experimental
 */
export interface ConfigIssue {
  message: string
  /** Absent when the issue cannot be located, e.g. in a patch without an outer declaration. */
  location?: SourceLocation
}

/**
 * Error thrown when reading, parsing or validating an included configuration file fails.
 * @experimental
 */
export class ConfigFileError extends Error {
  constructor(
    /** Pipeline stage at which the failure occurred. */
    readonly stage: ConfigStage,
    path: string,
    cause: unknown,
    /** Structured issues with optional source locations associated with the failure. */
    readonly issues: readonly ConfigIssue[] = [],
  ) {
    super([`failed to ${stage} config file ${path}`, ...issues.map(({ message, location }) => {
      if (!location) return `  - ${message}`
      return `  - ${message} (at ${location.filename}:${location.line}:${location.column})`
    })].join('\n'), { cause })
  }
}

Object.defineProperty(ConfigFileError.prototype, 'name', {
  value: 'ConfigFileError',
  writable: true,
  configurable: true,
})

/** The file changed or disappeared between the pre-check and the rename. */
class StaleWriteError extends Error {}

Object.defineProperty(StaleWriteError.prototype, 'name', {
  value: 'StaleWriteError',
  writable: true,
  configurable: true,
})

function isNotFound(error: unknown) {
  return error instanceof FsError && error.code === 'NotFound'
}

const RENAME_RETRIES = 10
const RENAME_BACKOFF = 20

/**
 * On Windows a rename over a file that another process holds open (typically
 * an antivirus scanning what we just wrote) fails as busy; the lock is
 * normally gone within milliseconds. A bounded retry is cheap enough to apply
 * on every platform.
 */
function isTransientRenameError(error: unknown) {
  return error instanceof FsError && error.code === 'Busy'
}

interface Issue {
  message: string
  path: PropertyKey[]
  /** The id that the issue reports as duplicate. */
  duplicate?: string
}

/** Whether `value` is an object that an entry or a patch can be read from. */
function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** The paths of the entries, members included, that are not objects. */
function findInvalidEntries(entries: unknown[], prefix: PropertyKey[] = []): PropertyKey[][] {
  return entries.flatMap((options, index) => {
    if (!isObject(options)) return [[...prefix, index]]
    const list = members(options as any)
    return list ? findInvalidEntries(list, [...prefix, index, 'config']) : []
  })
}

/** Check a list of entries, members included; `seen` holds the ids that occur before it. */
function validateTree(tree: SpecConfig[], prefix: PropertyKey[] = [], seen = new Set<string>()) {
  const issues: Issue[] = []
  const walk = (list: SpecConfig[], prefix: PropertyKey[]) => list.forEach((options, index) => {
    const path = [...prefix, index]
    for (const issue of validateSpecConfig(options)) {
      if (issue.path?.[0] === 'id') continue
      issues.push({ message: issue.message, path: [...path, ...issue.path as PropertyKey[] ?? []] })
    }
    if (!isObject(options)) return
    if (typeof options.id !== 'string' || !options.id) {
      issues.push({ message: 'id is required', path: [...path, 'id'] })
    } else if (seen.has(options.id)) {
      issues.push({ message: `duplicate id "${options.id}"`, path: [...path, 'id'], duplicate: options.id })
    } else {
      seen.add(options.id)
    }
    if (options.name !== GROUP_NAME) return
    const children = members(options)
    if (!children) {
      issues.push({ message: 'config of a group must be a !!raw array', path: [...path, 'config'] })
    } else {
      walk(children, [...path, 'config'])
    }
  })
  walk(tree, prefix)
  return issues
}

/** Check the entry lists of `patches`, as one source; paths are relative to `patches`. */
function validatePatches(patches: unknown): Issue[] {
  if (!Array.isArray(patches)) return [{ message: 'patches must be an array', path: [] }]
  const issues: Issue[] = []
  const seen = new Set<string>()
  patches.forEach((patch, index) => {
    if (!isObject(patch)) return issues.push({ message: 'patch must be an object', path: [index] })
    if (!('insert' in patch)) return
    if (!Array.isArray(patch.insert)) return issues.push({ message: 'insert must be an array', path: [index, 'insert'] })
    issues.push(...validateTree(patch.insert, [index, 'insert'], seen))
  })
  return issues
}

/** The entries on `path`, from the outermost, with the index of `path` after each of them. */
function entriesOn(tree: SpecConfig[], path: PropertyKey[]) {
  const chain: { options: SpecConfig; end: number }[] = []
  let list: SpecConfig[] | undefined = tree
  for (let i = 0; list && typeof path[i] === 'number' && isObject(list[path[i] as number]); i += 2) {
    const options: SpecConfig = list[path[i] as number]
    chain.push({ options, end: i + 1 })
    if (path[i + 1] !== 'config') break
    list = members(options)
  }
  return chain
}

/**
 * Give every group entry its own list of members. An alias in YAML shares the
 * list between occurrences, while each occurrence is edited apart.
 */
function separateMembers(list: SpecConfig[], seen = new Set<SpecConfig[]>()) {
  for (const options of list) {
    let children = members(options)
    if (!children) continue
    if (seen.has(children)) options.config = { __rawValue: children = structuredClone(children) }
    seen.add(children)
    separateMembers(children, seen)
  }
}

/** The value at `path`, entering `RawValue` wrappers. */
function valueAt(data: unknown, path: PropertyKey[]) {
  let node: any = data
  for (const key of path) {
    if (isRawValue(node) && key !== '__rawValue') node = node.__rawValue
    node = node?.[key]
  }
  return node
}

function mergeOptions(options: SpecConfig, patch: Dict) {
  const result: Dict = { ...options }
  for (const [key, value] of Object.entries(patch)) {
    if (value === null || value === undefined) {
      delete result[key]
    } else {
      result[key] = value
    }
  }
  return result as SpecConfig
}

/** A location in this file, or in the declaration of this include in the outer file. */
interface Route {
  outer: boolean
  path: PropertyKey[]
}

export namespace Include {
  export interface Config {
    /** Path to the YAML or JSON configuration file, resolved against `ctx.std.fs.baseUrl`. */
    path: string
    /** Initial declarations written to disk if the configuration file does not yet exist. */
    initial?: SpecConfig[]
    /** Patches applied on top of the file declarations without modifying the underlying file. */
    patches?: PatchOptions[]
    /** Log component lifecycle transitions (`apply`, `reload`, `unload`). */
    logger?: boolean
    /** Watch the configuration file for external changes and reconcile automatically. */
    watch?: boolean
  }
}

/**
 * Realizes the declarations of a config file as a root group, and writes the
 * changes made at runtime back to the file. It is the spec host of these
 * declarations.
 */
export class Include implements SpecHost {
  /** Services required by `Include`. */
  static inject = ['std:fs']

  /** The host context, whose `std:fs` resolves against the directory of the file. */
  ctx: Context.Inject<'std:fs'>
  /** Resolved URL of the included configuration file. */
  readonly url: URL
  private filename: string
  private type: string

  /** The last file state we read or wrote. */
  private cache?: Snapshot
  /** Changes that have not reached the file yet. */
  private journal: Journal = new Map()
  /** Changes that are being written; merged into `cache` on success, and back into `journal` on failure. */
  private _writing?: Journal
  /** The last accepted effective tree, with its owner index and the patches it is built from. */
  private _applied?: { tree: SpecConfig[]; index: PatchIndex; patches: PatchOptions[] }

  private dirtyRead = false
  private dirtyWrite = false
  private _draining?: Promise<void>
  private _seq = 0
  /** `stop()` has begun, and the root group is not reconciled anymore. */
  private _disposed = false
  /** The declaration that created this include, kept after `Spec.key` is cleared on unload. */
  private _spec?: Spec

  private _rootFiber?: Fiber
  /** Incremented on each update of the root group. */
  private _revision = 0
  /** The live declarations: id → the current `Spec` of the id. */
  private _specs = new Map<string, Spec>()
  /** The unloading of the dying declarations, removed once settled. */
  private _dying = new Set<Promise<void>>()

  constructor(
    ctx: Context.Inject<'std:fs'>,
    /** Configuration options for this include instance. */
    protected config: Include.Config,
  ) {
    this.url = ctx.std.fs.resolve(config.path)
    this.filename = this.url.protocol === 'file:' ? fileURLToPath(this.url) : this.url.href
    const ext = extname(this.url.pathname)
    if (!types[ext]) throw new Error(`extension "${ext}" not supported`)
    this.type = types[ext]
    // `Spec` clears `Spec.key` before this include stops, so the declaration is kept here
    this._spec = ctx.get('spec')
    // on the context of the fiber, so that `fiber.ctx[Spec.hostKey]` reads it
    ctx[Spec.hostKey] = this
    this.ctx = ctx.intercept('std:fs', { baseUrl: new URL('.', this.url).href })

    ctx.fiber.on('update', (config: Include.Config, next) => {
      if (config.path !== this.config.path || !config.watch !== !this.config.watch) return next()
      this.config = config
      const patches = config.patches ?? []
      if (!deepEqual(patches, this._applied?.patches ?? [])) this._scheduleApply(patches)
    })

    if (config.watch) {
      ctx.std.fs.watch(this.url).on('change', () => this.refresh())
    }
  }

  private get _logger() {
    return this.ctx[Context.root].get('std:logger')?.('spec')
  }

  private warn = (format: string, ...args: any[]) => {
    this._logger?.warn(format, ...args)
  }

  async* [Service.init]() {
    const issues = this._checkPatches(this.config.patches ?? [])
    if (issues.length) throw new ConfigFileError('validate', this.filename, undefined, issues)
    await this._readInitial()
    // the file changed during the initial read
    if (this.dirtyRead) this._drain()
    const fiber = this.ctx.use(Group, [], {
      getStack: this.ctx.fiber.options.getStack,
    }).ctx.fiber
    // the root group is disposed by `stop()`, before the pending changes are written
    this.ctx.fiber.leak(fiber.dispose)
    this._rootFiber = fiber
    this._scheduleApply()
    yield () => this.stop()
  }

  private async stop() {
    this._disposed = true
    // Nested includes commit patch-owned changes while they unload, so the
    // root group is disposed before the last write of this file.
    await this._rootFiber?.dispose()
    // the last attempt for the changes that a failed write left in the journal
    if (this.journal.size) {
      this.dirtyWrite = true
      this._drain()
    }
    await this.flush()
  }

  /**
   * Wait until the running read and write loop has finished. After a failed
   * read, the loop stops with any pending write retained for the next trigger.
   */
  protected async flush() {
    while (this._draining) await this._draining
  }

  /**
   * Re-read the file, reconcile the tree with it, and wait for the read and write loop to finish.
   * @experimental
   */
  refresh() {
    this.dirtyRead = true
    // before the initial read completes, the read is left to `[Service.init]()`
    if (this.cache) this._drain()
    return this.flush()
  }

  /** @experimental */
  locate(spec: Spec, path: readonly PropertyKey[], offset?: number): SourceLocation | undefined {
    const id = spec.config.id
    if (!id || this._specs.get(id) !== spec || !this.cache || !this._applied) return
    // values changed at runtime are not written anywhere yet
    for (const journal of [this._writing, this.journal]) {
      const record = journal?.get(id)
      if (record?.kind === 'remove') return
      if (path.length && record && String(path[0]) in record.changes) return
    }
    const route = this._route(id, path, this.cache.data, this._applied.patches, this._applied.index)
    return route && this._at(route, this.cache, offset)
  }

  /** @experimental */
  report(type: 'apply' | 'reload' | 'unload', fiber: Fiber, spec: Spec) {
    if (!this.config.logger || spec.config.name === GROUP_NAME) return
    this._logger?.info('%s component %C', type, spec.config.name)
  }

  /** @experimental */
  commit(spec: Spec, patch: Partial<SpecConfig>) {
    const id = spec.config.id
    if (!id) return
    // Unload detaches the spec before the nested include writes its patches back.
    if (this._specs.get(id) !== spec && !(this._disposed && spec.host === this)) return
    const flat = this._flatten().get(id)
    if (!flat) return
    merge(this.journal, id, { kind: 'upsert', created: false, parent: undefined, position: flat.position, changes: patch })
    this._commit()
  }

  /** @experimental */
  attach(spec: Spec) {
    const id = spec.config.id
    if (id && this._owns(spec)) this._specs.set(id, spec)
  }

  /** @experimental */
  detach(spec: Spec, task: Promise<void>) {
    const id = spec.config.id
    if (id && this._specs.get(id) === spec) this._specs.delete(id)
    this._dying.add(task)
    task.then(() => this._dying.delete(task))
  }

  /**
   * Wait until the read and write loop has finished, the root group has no
   * pending update, the dying declarations have unloaded, and every current
   * declaration has settled in the last round in which the tree did not
   * change. Rejects with the failures of the current declarations.
   */
  async settle(): Promise<void> {
    while (true) {
      await this.flush()
      const root = this._rootFiber
      if (root?.inertia) {
        await root.inertia
        continue
      }
      if (this._dying.size) {
        await Promise.allSettled(this._dying)
        continue
      }
      const revision = this._revision
      const specs = [...this._specs.values()]
      const results = await Promise.allSettled(specs)
      if (this._draining || root?.inertia || this._dying.size || this._revision !== revision) continue
      const current = [...this._specs.values()]
      if (current.length !== specs.length || current.some(spec => !specs.includes(spec) || spec.inertia)) continue
      const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
      if (errors.length) throw new AggregateError(errors, `${errors.length} of ${specs.length} specs failed`)
      return
    }
  }

  /** Return the live `Spec` instance with the given declaration `id`, if present. */
  resolve(id: string) {
    return this._specs.get(id)
  }

  /**
   * Add a new declaration to the configuration, reconcile the runtime tree and
   * schedule a file write, returning its assigned `id`.
   */
  create(config: Omit<SpecConfig, 'id'> & { id?: string }, parent: string | null = null, position = Infinity) {
    const id = config.id ?? this._generateId()
    const options = { ...config, id } as SpecConfig
    this._validate(options, parent, true)
    merge(this.journal, id, { kind: 'upsert', created: true, parent, position, changes: omit(options, ['id']) })
    this._commit()
    return id
  }

  /**
   * Patch an existing declaration by `id` (optionally moving it to `parent` at
   * `position`), reconcile the runtime tree and schedule a file write.
   */
  update(id: string, patch: Omit<Partial<SpecConfig>, 'id'>, parent?: string | null, position = Infinity) {
    const flat = this._flatten().get(id)
    if (!flat) throw new Error(`cannot resolve declaration ${id}`)
    const options = mergeOptions(flat.options, patch)
    this._validate(options, parent === undefined ? flat.parent : parent, false)
    merge(this.journal, id, {
      kind: 'upsert',
      created: false,
      parent,
      position: parent === undefined ? flat.position : position,
      changes: diffOptions(flat.options, options),
    })
    this._commit()
  }

  /** Remove the declaration with the given `id`, reconcile the runtime tree and schedule a file write. */
  remove(id: string) {
    if (!this._flatten().has(id)) throw new Error(`cannot resolve declaration ${id}`)
    merge(this.journal, id, { kind: 'remove' })
    this._commit()
  }

  private _commit() {
    this._scheduleApply()
    this.dirtyWrite = true
    this._drain()
  }

  private _flatten() {
    return flatten(this._applied?.tree ?? [])
  }

  private _generateId() {
    const flat = this._flatten()
    let id: string
    do {
      id = Math.floor(Math.random() * 2 ** 32).toString(16).padStart(8, '0')
    } while (flat.has(id) || this.journal.has(id))
    return id
  }

  private _validate(options: SpecConfig, parent: string | null, created: boolean) {
    const flat = this._flatten()
    const issues = validateTree([options]).map(({ message, path }) => ({ message, path: path.slice(1) }))
    if (!issues.length) {
      for (const id of flatten([options]).keys()) {
        const existing = flat.get(id)
        if (!existing) continue
        // the entry itself, and the members that stay in it
        if (!created && (id === options.id || this._isWithin(flat, id, options.id!))) continue
        issues.push({ message: `duplicate id "${id}"`, path: [...findEntry([options], id)!.slice(1), 'id'] })
      }
    }
    if (issues.length) throw new ValidationError(issues)
    if (parent === null) return
    const group = flat.get(parent)
    if (!group || !members(group.options)) throw new Error(`cannot resolve group ${parent}`)
    if (!created && (parent === options.id || this._isWithin(flat, parent, options.id!))) {
      throw new Error(`cannot transfer ${options.id} into itself`)
    }
  }

  /** Whether the entry `id` is a member of `ancestor`, directly or not. */
  private _isWithin(flat: Map<string, FlatEntry>, id: string, ancestor: string) {
    for (let parent = flat.get(id)?.parent; parent; parent = flat.get(parent)?.parent) {
      if (parent === ancestor) return true
    }
    return false
  }

  /** Whether `spec` is created by the root group, or by the group of a registered group entry. */
  private _owns(spec: Spec) {
    const parent = spec.ctx.fiber.parent.fiber
    if (parent === this._rootFiber) return true
    const group = parent.ctx[Spec.key]
    return !!group && group.config.name === GROUP_NAME && this._specs.get(group.config.id!) === group
  }

  /**
   * Reconcile the root group with the accepted input. With `patches`, try
   * them in place of the accepted patches first, which keeps the accepted
   * input if they are rejected. Returns whether the root group is updated.
   */
  private _scheduleApply(patches?: PatchOptions[]) {
    if (this._disposed || !this.cache || !this._rootFiber) return false
    if (patches && this._logIssues(this._checkPatches(patches))) return false
    const input = patches ?? this._applied?.patches ?? this.config.patches ?? []
    const { data, index } = applyPatches(this.cache.data, input, this.warn)
    if (this._writing) applyJournal(data, this._writing, undefined, this.warn)
    const tree = applyJournal(data, this.journal, undefined, this.warn)
    if (patches && this._logIssues(this._checkTree(tree, index, 'patches', this.cache, input))) return false
    this._applied = { tree, index, patches: input }
    this._revision++
    this._rootFiber.update(tree)
    return true
  }

  /** Check the entry lists of `patches` (3.8, step 1). */
  private _checkPatches(patches: PatchOptions[]): ConfigIssue[] {
    return validatePatches(patches).map(({ message, path }) => ({
      message,
      location: this._at({ outer: true, path }, this.cache),
    }))
  }

  /** Check an effective tree whose sources are valid on their own (3.8, step 2). */
  private _checkTree(tree: SpecConfig[], index: PatchIndex, newcomer: 'file' | 'patches', snapshot: Snapshot, patches: PatchOptions[]) {
    return validateTree(tree).map(({ message, path, duplicate }): ConfigIssue => {
      let route: Route | undefined
      if (duplicate) {
        // located at the occurrence of the input under check
        if (newcomer === 'file') {
          const prefix = findEntry(snapshot.data, duplicate)
          route = prefix && { outer: false, path: [...prefix, 'id'] }
        } else {
          // the occurrence mounted last, which is the one written in a patch
          const owner = index.entry(duplicate)
          if (owner.type === 'embedded') {
            const prefix = findEntry(embeddedList(patches, owner) ?? [], duplicate)
            route = prefix && { outer: true, path: [owner.index, owner.key, ...prefix, 'id'] }
          }
        }
      } else {
        // the nearest entry with an id, and the path within it
        const anchor = entriesOn(tree, path).findLast(({ options }) => typeof options.id === 'string' && options.id)
        route = anchor && this._route(anchor.options.id!, path.slice(anchor.end), snapshot.data, patches, index)
      }
      return { message, location: route && this._at(route, snapshot) }
    })
  }

  /** Log `issues` and return `true`, or return `false` if there is none. */
  private _logIssues(issues: ConfigIssue[]) {
    if (!issues.length) return false
    this.ctx.get('std:logger')?.error(new ConfigFileError('validate', this.filename, undefined, issues))
    return true
  }

  /** Where the value at `path` of the entry `id` is written. */
  private _route(id: string, path: readonly PropertyKey[], data: SpecConfig[], patches: PatchOptions[], index: PatchIndex): Route | undefined {
    const owner = path.length ? index.key(id, String(path[0])) : index.entry(id)
    if (owner.type === 'patch') return { outer: true, path: [owner.index, ...path] }
    if (owner.type === 'embedded') {
      const prefix = findEntry(embeddedList(patches, owner) ?? [], id)
      return prefix && { outer: true, path: [owner.index, owner.key, ...prefix, ...path] }
    }
    const prefix = findEntry(data, id)
    return prefix && { outer: false, path: [...prefix, ...path] }
  }

  /** The location of a route; a route into the outer declaration is located by the outer host. */
  private _at(route: Route, snapshot?: Snapshot, offset?: number): SourceLocation | undefined {
    if (route.outer) {
      const outer = this.ctx[Spec.key]
      return outer?.host.locate?.(outer, ['config', 'patches', ...route.path], offset)
    }
    if (!snapshot) return
    const { document, lines } = snapshot.syntax ??= parseSyntax(snapshot.content)
    if (offset === undefined) {
      const range = seek(document, route.path)
      return range ? this._locate(lines, range[0]) : undefined
    }
    const expr = valueAt(snapshot.data, route.path)
    if (!isJsExpr(expr)) return
    const position = seekExpr(snapshot.content, document, route.path, expr.__jsExpr, offset)
    if (position !== undefined) return this._locate(lines, position)
  }

  private _locate(lines: LineCounter, offset: number): SourceLocation {
    const { line, col } = lines.linePos(offset)
    return { filename: this.filename, line, column: col }
  }

  private async _readInitial() {
    try {
      await this._read()
    } catch (error) {
      // only a missing file falls back to `initial`
      const cause = error instanceof ConfigFileError && error.stage === 'read' ? error.cause : undefined
      if (!isNotFound(cause)) throw error
      if (!this.config.initial) throw new Error(`config file not found: ${this.filename}`)
      await this._writeText(this.dump(structuredClone(this.config.initial)))
      await this._read()
    }
  }

  private _drain() {
    if (this._draining) return
    this._draining = this._loop()
  }

  private async _loop() {
    // `_draining` is set before the loop can end, and cleared in the same
    // step as the last check, so that a later change starts a new loop
    await Promise.resolve()
    try {
      while (this.dirtyRead || this.dirtyWrite) {
        if (this.dirtyRead) {
          this.dirtyRead = false
          try {
            await this._read()
          } catch (error) {
            // Half-written files are routine while the user is editing, hence
            // only a warning. With the file in an unknown state there is nothing
            // safe to write: unless another read is due, stop here and leave
            // `dirtyWrite` set for the next trigger.
            this.ctx.get('std:logger')?.warn(error)
            if (this.dirtyRead) continue
            return
          }
        }
        if (this.dirtyWrite) {
          this.dirtyWrite = false
          try {
            await this._write()
          } catch (error) {
            this.ctx.get('std:logger')?.error(error)
          }
        }
      }
    } finally {
      this._draining = undefined
    }
  }

  private async _read() {
    let content: string
    try {
      content = await this.ctx.std.fs.file(this.url).text()
    } catch (error) {
      throw new ConfigFileError('read', this.filename, error)
    }
    if (content === this.cache?.content) return

    let data: any
    let syntax: Syntax | undefined
    if (this.type === 'application/yaml') {
      syntax = parseSyntax(content)
      const { document, lines } = syntax
      // unknown tags are only warnings to the parser, but leave the data incomplete
      const errors: YAMLError[] = [...document.errors, ...document.warnings, ...unresolvedAliases(document)]
      if (errors.length) {
        const issues = errors.map(error => ({ message: error.message, location: this._locate(lines, error.pos[0]) }))
        throw new ConfigFileError('parse', this.filename, undefined, issues)
      }
      data = document.toJS()
    } else {
      try {
        data = JSON.parse(content)
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw new ConfigFileError('parse', this.filename, error)
        // a truncated input is reported without a position, at its end
        const match = error.message.match(jsonPosition)
        const message = match ? error.message.slice(0, match.index) : error.message
        const location = this._locate(parseSyntax(content).lines, match ? +match[1] : content.length)
        throw new ConfigFileError('parse', this.filename, undefined, [{ message, location }])
      }
    }
    const snapshot: Snapshot = { content, data, syntax }
    const fail = (issues: ConfigIssue[]) => new ConfigFileError('validate', this.filename, undefined, issues)

    // An empty, `null` or truncated file (routine mid-edit) parses to a non-array
    // value, so every non-array shape is rejected here as one "invalid file" signal.
    if (!Array.isArray(data)) {
      const message = 'config file must be a top-level array'
      const range = (snapshot.syntax ??= parseSyntax(content)).document.contents?.range
      if (!range) throw new ConfigFileError('validate', this.filename, new TypeError(message))
      throw fail([{ message, location: this._locate(snapshot.syntax.lines, range[0]) }])
    }
    const invalid = findInvalidEntries(data)
    if (invalid.length) {
      throw fail(invalid.map(path => ({
        message: 'entry must be an object',
        location: this._at({ outer: false, path }, snapshot),
      })))
    }

    separateMembers(data)

    // step 1: the file on its own
    const fileIssues = validateTree(data)
    if (fileIssues.length) {
      throw fail(fileIssues.map(({ message, path }) => ({ message, location: this._at({ outer: false, path }, snapshot) })))
    }
    // step 2: the file under the accepted patches
    const patches = this._applied?.patches ?? this.config.patches ?? []
    const { data: tree, index } = applyPatches(data, patches)
    const treeIssues = this._checkTree(tree, index, 'file', snapshot, patches)
    if (treeIssues.length) throw fail(treeIssues)

    if (this.cache) {
      const conflicts = reconcile(this.journal, flatten(this.cache.data), flatten(data), (id, key) => index.fileOwned(id, key))
      for (const { id, reason } of conflicts) {
        this.ctx.get('std:logger')?.error('config conflict in %C: entry %C %s; file wins', this.filename, id, reason)
      }
    }

    this.cache = snapshot
    this._scheduleApply()
    // the file changed while changes were pending: write the merge
    if (this.journal.size) this.dirtyWrite = true
  }

  private async _readText() {
    return this.ctx.std.fs.file(this.url).text().catch((error) => {
      if (isNotFound(error)) return undefined
      throw error
    })
  }

  private async _write() {
    if (!this.cache || !this.journal.size) return
    const current = await this._readText()
    if (current === undefined) {
      this.ctx.get('std:logger')?.warn('config file %C is missing, %d pending change(s) kept in memory', this.filename, this.journal.size)
      return
    }
    if (current !== this.cache.content) {
      // someone else wrote the file: merge first, then come back
      this.dirtyRead = true
      this.dirtyWrite = true
      return
    }

    const batch = this._writing = this.journal
    this.journal = new Map()
    const restore = () => {
      for (const [id, record] of this.journal) merge(batch, id, record)
      this.journal = batch
      this._writing = undefined
    }

    // the file before this write, which routing starts from
    const before = this.cache.data
    const data = structuredClone(before)
    const base = this._applied?.patches ?? this.config.patches ?? []
    let patches = structuredClone(base)
    const patched = routeJournal(batch, data, patches, this.warn)
    // the file data and the patches are accepted together, once the batch has reached both
    const accept = () => {
      this._writing = undefined
      if (!patched) {
        // the written data may let a patch apply that skipped the earlier data
        this._scheduleApply()
        return
      }
      // Patches accepted during the write are newer: route the batch from the
      // same file onto them again. Where the newer patches leave a change to
      // the file that is not written, the batch is written once more.
      const accepted = this._applied?.patches ?? base
      if (accepted !== base) {
        patches = structuredClone(accepted)
        const rerouted = structuredClone(before)
        routeJournal(batch, rerouted, patches, this.warn)
        if (!deepEqual(rerouted, this.cache!.data)) {
          const later = this.journal
          this.journal = new Map(batch)
          for (const [id, record] of later) merge(this.journal, id, record)
          this.dirtyWrite = true
        }
      }
      if (this._disposed) {
        // The tree is unloading, but a patch-owned change still has to reach
        // the outer declaration.
        this._persistPatches(patches)
      } else if (this._scheduleApply(patches)) {
        this._persistPatches(patches)
      }
    }

    // nothing for the file itself
    if (deepEqual(data, this.cache.data)) return accept()
    const text = this.dump(data)

    // A rename replaces a read-only file on POSIX, so the permission is checked first.
    try {
      await this.ctx.std.fs.access(this.url, 'write')
    } catch {
      restore()
      this.ctx.get('std:logger')?.warn('config file %C is read-only, %d pending change(s) kept in memory', this.filename, this.journal.size)
      return
    }

    try {
      await this._writeText(text, this.cache.content)
    } catch (error) {
      restore()
      if (error instanceof StaleWriteError) {
        this.dirtyRead = true
        this.dirtyWrite = true
        return
      }
      this.ctx.get('std:logger')?.warn('failed to write config file %C, %d pending change(s) kept in memory', this.filename, this.journal.size)
      throw error
    }
    this.cache = { content: text, data }
    accept()
  }

  /** Persist the patches through the outer declaration, keeping the `RawValue` wrapper of `patches`. */
  private _persistPatches(patches: PatchOptions[]) {
    const fiber = this.ctx.fiber
    const raw = fiber.config
    const config = { ...raw, patches: isRawValue(raw?.patches) ? { __rawValue: patches } : patches }
    // `Fiber.dispose` marks the fiber disposed before this include stops, so
    // shutdown cannot persist through `fiber.update()`.
    if (fiber.isDisposed) {
      this._spec?.host.commit?.(this._spec, { config })
      return
    }
    fiber.update(config)
  }

  /**
   * Write through a temp file and a rename, so that no reader ever sees a
   * truncated file. When `expected` is given, the rename (and every retry of
   * it) only goes ahead while the file still holds that content.
   */
  private async _writeText(text: string, expected?: string) {
    const name = this.ctx.std.fs.file(this.url).name
    const tmp = new URL(`.${encodeURIComponent(name)}.${process.pid}.${this._seq++}.tmp`, this.url)
    try {
      await this.ctx.std.fs.file(tmp).write(text)
      for (let attempt = 0; ; attempt++) {
        if (expected !== undefined && await this._readText() !== expected) throw new StaleWriteError()
        try {
          await this.ctx.std.fs.rename(tmp, this.url)
          return
        } catch (error) {
          if (attempt >= RENAME_RETRIES || !isTransientRenameError(error)) throw error
        }
        await sleep(RENAME_BACKOFF * (attempt + 1))
      }
    } catch (error) {
      await this.ctx.std.fs.remove(tmp, { force: true }).catch(() => {})
      throw error
    }
  }

  private dump(data: SpecConfig[]) {
    return this.type === 'application/yaml' ? dumpYaml(data) : JSON.stringify(data, null, 2)
  }
}

export default Include
