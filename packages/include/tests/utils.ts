import { Context, EventEmitter, Fiber, Service } from 'cordis'
import Logger, { Message } from '@cordisjs/logger'
import Fs from '@cordisjs/fs'
import MemoryFs from '@cordisjs/fs-memory'
import { afterEach } from 'vitest'
import { fileURLToPath } from 'node:url'
import { getImporter, setImporter, Spec } from '@cordisjs/spec'
import { Group } from '@cordisjs/group'
import Include from '../src/index.ts'
import { GROUP_NAME } from '../src/journal.ts'
import { dumpYaml, parseSyntax } from '../src/yaml.ts'

// the events of the test service `ctx.events`, unrelated to the deprecated global `Events`
export type Events = Record<string, (...args: any[]) => any>

declare module 'cordis' {
  interface Services {
    events: EventService
  }
}

export interface EventService extends Pick<EventEmitter<Events>, EventEmitter.Method> {}

/** Test service through which components expose their state to the tests. */
export class EventService extends Service {
  private _events: EventEmitter<Events>

  static {
    EventEmitter.mixin(this.prototype, '_events', ['on', 'once', 'emit', 'emitAsync', 'bail', 'bailAsync', 'cascade'])
  }

  constructor(ctx: Context) {
    super(ctx, 'events')
    this._events = new EventEmitter(ctx)
  }
}

/**
 * The directory of the config files and of the components they load. The
 * config files exist only in memory, at a mount of this URL; the components
 * are imported from disk.
 */
export const fixtures = new URL('./fixtures/', import.meta.url)

export const fixture = (name: string) => fileURLToPath(new URL(name, fixtures))

export const component = (id: string, value: number, extra: any = {}) => ({
  id,
  name: './config-component',
  config: { tag: id, value },
  ...extra,
})

export const group = (id: string, config: any[]) => ({
  id,
  name: GROUP_NAME,
  config: { __rawValue: config },
})

/** The declaration of a nested include, with `patches` written as `!!raw`. */
export const include = (id: string, path: string, patches?: any[]) => ({
  id,
  name: '@cordisjs/include',
  config: { path, ...patches && { patches: { __rawValue: patches } } },
})

export const dump = dumpYaml

export const parse = (text: string) => parseSyntax(text).document.toJS()

/** The include of the declaration `id`, created by `host`. */
export const nested = (host: Include, id: string) => {
  return host.resolve(id)?.['_innerFiber']?.ctx[Spec.hostKey] as Include
}

/** Wait for the root group to forward an update and its entry to settle without flushing writes. */
export async function settleEntry(host: Include, id: string) {
  await host['_rootFiber']
  await host.resolve(id)
}

/** Wait for the declarations of `host` and of the includes nested in it, ignoring their failures. */
export async function settleAll(host: Include) {
  await host.settle().catch(() => {})
  for (const spec of host['_specs'].values()) {
    const child = spec['_innerFiber']?.ctx[Spec.hostKey]
    if (child instanceof Include && child !== host) await settleAll(child)
  }
}

/** A file system whose renames wait while held by `holdRenames()`. */
export class GatedFs extends MemoryFs {
  static gate?: Promise<void>
  static onEnter?: () => void

  async rename(src: URL, dest: URL) {
    if (GatedFs.gate) {
      GatedFs.onEnter?.()
      await GatedFs.gate
    }
    return super.rename(src, dest)
  }
}

/**
 * Hold the renames of `GatedFs` until `open()` is called. `entered` resolves
 * once a rename is held.
 */
export function holdRenames() {
  let open!: () => void
  const entered = new Promise<void>(resolve => GatedFs.onEnter = resolve)
  GatedFs.gate = new Promise<void>(resolve => open = resolve)
  return {
    entered,
    open: () => {
      open()
      GatedFs.gate = undefined
      GatedFs.onEnter = undefined
    },
  }
}

export interface Options {
  /** other files that exist before the include starts, by their names in `fixtures` */
  files?: MemoryFs.Tree
  Provider?: typeof MemoryFs
}

const initialImporter = getImporter()

/**
 * Per-suite harness: `setup` starts an include over a config file in memory;
 * everything it created is disposed after each test. `defaults` applies to
 * every `setup` of the suite.
 */
export function harness(defaults: Options = {}) {
  let fiber: Fiber | undefined

  afterEach(async () => {
    await fiber?.dispose()
    fiber = undefined
    setImporter(initialImporter)
  })

  async function setup(name: string, data: any[] | string, config: any = {}, options: Options = {}) {
    const { files, Provider = MemoryFs } = { ...defaults, ...options }
    // the components of this branch, in place of the published packages
    setImporter(async (specifier, parent, attributes) => {
      if (specifier === GROUP_NAME) return { default: Group }
      if (specifier === '@cordisjs/include') return { default: Include }
      return initialImporter!(specifier, parent, attributes)
    })
    const ctx = new Context() as Context.Inject<'events' | 'std:fs' | 'std:logger'>
    // installed before the components, which expose their state through it
    await ctx.use(EventService)
    const messages: Message[] = []
    await ctx.use(Logger)
    ctx.get('std:logger')!.exporter({ export: message => messages.push(message) })
    await ctx.use(Fs, { baseUrl: new URL('.', import.meta.url).href })
    await ctx.use(Provider, {
      mount: fixtures.href,
      files: { ...files, [name]: typeof data === 'string' ? data : dump(data) },
    })
    // a failure to load is asserted by the tests through the file and the components
    // without the frames of this call, which would follow the frames of every declaration
    const current = fiber = ctx[Context.components].use(Include, { path: `./fixtures/${name}`, ...config }, { getStack: () => [] })
    await current.then(() => {}, () => {})

    const include = () => current.ctx[Spec.hostKey] as Include
    // what `ctx.std.fs.watch()` triggers on a change; `refresh` also waits for any write
    const settle = async () => {
      await include().refresh()
      await settleAll(include())
    }
    await settle()

    // a file of `fixtures`, the config file of the include by default
    const file = (path = name) => ctx.std.fs.file(new URL(path, fixtures))
    const text = (path?: string) => file(path).text()

    return {
      ctx,
      fiber: current,
      url: new URL(name, fixtures),
      filename: fixture(name),
      include,
      nested: (id: string) => nested(include(), id),
      settle,
      messages,
      dispose: () => current.dispose(),
      text,
      read: async (path?: string) => parse(await text(path)) as any[],
      write: (content: string, path?: string) => file(path).write(content),
      config: (tag: string) => ctx.events.bail('test/config', tag),
      logs: (type: Message['type']) => messages.filter(m => m.type === type).map(m => m.args.join(' ')),
      update: (id: string, patch: any, parent?: string | null) => include().update(id, patch, parent),
    }
  }

  return { setup }
}
