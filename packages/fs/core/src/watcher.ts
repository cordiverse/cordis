import { Context } from 'cordis'
import { Awaitable } from 'cosmokit'
import { isTemporaryFile } from './write.ts'

export type WatchFilter = string[] | ((path: string, isDirectory: boolean) => boolean)

export interface WatchOptions {
  /**
   * Decides which entries below a watched directory are kept. A `string[]` is a
   * list of glob patterns matched against paths relative to the watched
   * directory (separated by `/`): the last pattern matching an entry or one of
   * its ancestors decides, and a leading `!` excludes matching entries.
   */
  filter?: WatchFilter
}

export interface WatchEvents {
  /**
   * A file at or below the watched location is modified. A temporary file of
   * an atomic write below it, `.cordis-<12 hexadecimal digits>.tmp`, is not reported.
   */
  change(url: URL): Awaitable<void>
  /**
   * The initial scan is done. A listener added afterwards is invoked
   * asynchronously on a microtask unless the watch has ended.
   *
   * `ready` does not guarantee that subsequent changes are reported:
   *
   * - On macOS, native directory watches start asynchronously, so changes made
   *   before they start are lost.
   * - On every platform, a directory created afterwards is watched
   *   asynchronously, so changes made before its watch starts are lost.
   *
   * @see https://github.com/libuv/libuv/issues/3866
   * @see https://github.com/nodejs/node/issues/52601
   * @see https://github.com/paulmillr/chokidar/issues/1443
   */
  ready(): Awaitable<void>
  /** An error is logged as a warning without a listener. */
  error(error: unknown): Awaitable<void>
}

// a subscription made by `on()`, apart from any other with the same listener
interface Hook<F> {
  listener: F
  removed?: boolean
}

type Hooks = { [K in keyof WatchEvents]: Set<Hook<WatchEvents[K]>> }

/**
 * A watch on a location, which ends with the calling fiber. The provider that
 * the location is routed to reports its events, and another provider takes
 * over when the routing changes.
 */
export class Watcher {
  private _hooks: Hooks = { change: new Set(), ready: new Set(), error: new Set() }
  private _ready = false
  private _closed = false

  /** Ends the watch. */
  dispose: () => Promise<void>

  /** `connect` starts serving the watch, and returns a function that disposes it. */
  constructor(
    private ctx: Context,
    /** Resolved URL of the watched location. */
    public url: URL,
    /** Options controlling this watch. */
    public options: WatchOptions,
    connect: (watcher: Watcher) => () => Promise<void>,
  ) {
    this.dispose = ctx.effect(() => {
      const disconnect = connect(this)
      return () => {
        this._closed = true
        return disconnect()
      }
    }, 'ctx.std.fs.watch()')
  }

  /** Adds a listener, and returns a function that removes it. */
  on<K extends keyof WatchEvents>(name: K, listener: WatchEvents[K]): () => void {
    const hooks = this._hooks[name] as Set<Hook<WatchEvents[K]>>
    const hook: Hook<WatchEvents[K]> = { listener }
    hooks.add(hook)
    if (name === 'ready' && this._ready) {
      // asynchronously, as a listener added before the scan is done
      queueMicrotask(() => {
        if (!hook.removed && !this._closed) this._call(listener, [])
      })
    }
    return () => {
      hook.removed = true
      hooks.delete(hook)
    }
  }

  /**
   * Reports an event, as the provider that serves the watch does. Only the
   * first `ready` is dispatched, so a provider that takes over the watch does
   * not report it again.
   */
  emit<K extends keyof WatchEvents>(name: K, ...args: Parameters<WatchEvents[K]>) {
    if (this._closed) return
    if (name === 'error') return this._error(args[0])
    if (name === 'change' && this._isTemporary(args[0] as URL)) return
    if (name === 'ready') {
      if (this._ready) return
      this._ready = true
    }
    this._dispatch(name, args)
  }

  private _isTemporary(url: URL) {
    if (url.href === this.url.href) return false
    const path = url.pathname
    return isTemporaryFile(path.slice(path.lastIndexOf('/') + 1))
  }

  // An event reaches the hooks taken when it is dispatched.
  private _dispatch(name: keyof WatchEvents, args: any[]) {
    for (const hook of [...this._hooks[name]]) {
      if (!hook.removed) this._call(hook.listener, args)
    }
  }

  private _call(listener: (...args: any[]) => Awaitable<void>, args: any[]) {
    (async () => listener(...args))().catch(error => this._error(error))
  }

  private _error(error: unknown) {
    if (this._closed) return
    const hooks = this._hooks.error
    if (!hooks.size) return this.ctx.get('std:logger')?.warn(error)
    for (const hook of [...hooks]) {
      if (hook.removed) continue
      // an error of an error listener is not dispatched again
      (async () => hook.listener(error))().catch(error => this.ctx.get('std:logger')?.warn(error))
    }
  }
}
