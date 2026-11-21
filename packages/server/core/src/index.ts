import { EventEmitter, Fiber, mixin, Service, ValidationError } from 'cordis'
import type {} from '@cordisjs/logger'
import { Awaitable, defineProperty, Dict, trimSlash } from 'cosmokit'
import * as http from 'node:http'
import { ExtractParams, Keys, pathToRegexp } from 'path-to-regexp-typed'
import { WebSocket, WebSocketServer } from 'ws'
import { listen } from './listen.ts'
import { Request, Response } from './body.ts'
import z from 'schemastery'

export * from './body.ts'

declare module 'cordis' {
  interface Services {
    /**
     * HTTP and WebSocket server service.
     * @rename std.server
     */
    'std:server': Server
  }
}

export namespace Route {
  /**
   * Extensible per-route options merged with matching `std:server` intercept overrides.
   * @experimental
   */
  export interface Options {}
}

// The server accepts paths whose percent escapes are well-formed and encode valid UTF-8.
function isEncoded(path: string) {
  try {
    decodeURI(path)
    return true
  } catch {
    return false
  }
}

function withParams(req: Request, params: any): Request & { params: any } {
  return Object.create(req, { params: { value: params, writable: true, enumerable: true, configurable: true } })
}

/** Base class for registered HTTP and WebSocket routes. */
export abstract class Route {
  private regexp: RegExp
  private keys?: Keys
  /** Resolved `std:server` intercept options active when the route was registered. */
  readonly config: Server.Intercept
  /** Fiber that registered this route, if any. */
  readonly fiber?: Fiber

  /** Unregister this route from the server. */
  abstract dispose: () => void

  constructor(
    /** Owning server service. */
    protected readonly server: Server,
    label: string,
    /** Path pattern or regular expression matched by this route. */
    readonly path: string | RegExp,
    /**
     * Route-level options merged with matching intercept overrides.
     * @experimental
     */
    readonly options: Route.Options,
  ) {
    this.config = server[Service.resolveIntercept]()
    this.fiber = server['ctx'].fiber
    const paths = [path]
    if (this.config.path) paths.unshift(this.config.path)
    server['ctx'].get('std:logger')?.('server:route').debug('register', label, ...paths)
    if (typeof path === 'string') {
      const { regexp, keys } = pathToRegexp(path)
      this.regexp = regexp
      this.keys = keys
    } else {
      this.regexp = path
    }
  }

  /**
   * Match `req` against this route's prefix, pattern and `route-check` listeners, returning extracted parameters or `undefined`.
   * @experimental
   */
  check(req: Request) {
    let pathname = req.path
    if (this.config.path) {
      if (!pathname.startsWith(this.config.path)) return
      pathname = pathname.slice(this.config.path.length)
    }
    const capture = this.regexp.exec(pathname)
    if (!capture) return
    let params: any
    if (this.keys) {
      params = {}
      for (const [index, { name }] of this.keys.entries()) {
        const value = capture[index + 1]
        if (value === undefined) continue
        try {
          params[name] = decodeURIComponent(value)
        } catch {
          // A route literal can split a percent escape or a UTF-8 sequence
          // at the capture boundary, so the route does not match the request.
          return
        }
      }
    } else {
      params = capture
    }
    this.server['ctx'].get('std:logger')?.('server:route').debug('match %s with params', this.path, params)
    const matched = withParams(req, params)
    if (this.server['_events'].bail(this.server, 'route-check', matched, this)) return
    return params
  }
}

export type WsHandler<P = any> = (req: Request & { params: P }, accept: () => Promise<WebSocket>) => Awaitable<void>

/** Registered WebSocket route tracking its active client connections. */
export class WsRoute extends Route {
  /** Currently connected WebSocket clients accepted by this route. */
  readonly clients = new Set<WebSocket>()
  dispose: () => void

  constructor(
    server: Server,
    path: string | RegExp,
    private readonly handle?: WsHandler,
    options: Route.Options = {},
  ) {
    super(server, 'WS', path, options)
    const self = this
    this.dispose = server['ctx'].effect(function* () {
      server.wsRoutes.add(self)
      yield () => server.wsRoutes.delete(self)
      yield () => {
        for (const socket of self.clients) {
          socket.close()
        }
      }
    }, `ctx.std.server.ws(${typeof path === 'string' ? JSON.stringify(path) : path})`)
  }
}

export type Middleware<P = any> = (req: Request & { params: P }, res: Response, next: () => Promise<globalThis.Response | void>) => Promise<globalThis.Response | void>

/** Registered HTTP route bound to an HTTP method (or `'all'`) and middleware callback. */
export class HttpRoute extends Route {
  dispose: () => void

  constructor(
    server: Server,
    /** Lowercase HTTP method matched by this route, or `'all'` for any method. */
    readonly method: string,
    path: string | RegExp,
    private readonly callback: Middleware,
    options: Route.Options = {},
  ) {
    super(server, method, path, options)
    const key = typeof path === 'string' ? `${method.toUpperCase()} ${path}` : undefined
    if (key) {
      Object.assign(this.options, this.config.routes?.[key])
    }
    this.dispose = server['ctx'].effect(() => {
      server.httpRoutes.add(this)
      return () => { server.httpRoutes.delete(this) }
    }, `ctx.std.server.${method}(${typeof path === 'string' ? JSON.stringify(path) : path})`)
  }
}

export interface RouteImpl {
  <P extends string>(path: P, middleware: Middleware<ExtractParams<P>>, options?: Route.Options): HttpRoute
  (path: RegExp, middleware: Middleware<RegExpExecArray>, options?: Route.Options): HttpRoute
  (path: string | RegExp, middleware: Middleware, options?: Route.Options): HttpRoute
}

/** Formats a host for the authority of a URL, where an IPv6 address is bracketed. */
function formatHost(host: string) {
  return host.includes(':') ? `[${host}]` : host
}

interface Server extends Record<typeof Server.methods[number], RouteImpl>, Pick<EventEmitter<Server.Events>, 'on'> {}

/** Configuration schema for the `Server` service. */
const schema: z<Omit<Server.Config, 'host'> & { host?: string }, Server.Config> = z.object({
  host: z.string().default('127.0.0.1').description('The IP address to listen on. `0.0.0.0` listens on all addresses, including those of the local network and the public network.'),
  port: z.natural().required().max(65535).description('The first port to try.'),
  maxPort: z.natural().max(65535).description('The last port to try. A port that is in use or denied is skipped for the next one. Defaults to `port`.'),
  publicUrl: z.string().role('link').description('The public URL of the server. Defaults to the URL of the address that the server listens on.'),
})

/** Schema for `std:server` intercept configuration. */
const interceptSchema: z<Server.Intercept> = z.object({
  path: z.string().description('The path prefix of the routes registered in this context, which is also appended to `publicUrl`.'),
  routes: z.dict(z.any()).hidden(),
})

/** HTTP and WebSocket server service supporting route registration, middleware and path-prefix intercepts. */
class Server extends Service.define({
  provide: 'std:server',
  schema,
  interceptSchema,
}) {
  /** HTTP route registration method names defined on `Server` instances. */
  static readonly methods = ['all', 'get', 'delete', 'head', 'post', 'put', 'patch'] as const

  static {
    mixin<EventEmitter>(this.prototype, '_events', ['on'])
    for (const method of Server.methods) {
      defineProperty(Server.prototype, method, function (this: Server, path: string | RegExp, middleware: Middleware, options?: Route.Options) {
        return new HttpRoute(this, method, path, middleware, options)
      })
    }
  }

  private _events = new EventEmitter<Server.Events>(this.ctx, { label: 'ctx.std.server' })
  private _http!: http.Server
  private _ws!: WebSocketServer
  /**
   * Registered HTTP routes evaluated in registration order.
   * @experimental
   */
  readonly httpRoutes = new Set<HttpRoute>()
  /**
   * Registered WebSocket routes evaluated in registration order during upgrade.
   * @experimental
   */
  readonly wsRoutes = new Set<WsRoute>()

  /** Bind host address once the server has started listening. */
  host!: string
  /** Bound TCP port once the server has started listening. */
  port!: number

  async* [Service.init]() {
    this._http = http.createServer()

    this._http.on('request', async (_req, _res) => {
      const req = new Request(_req)
      const res = new Response(_res)
      this.ctx.get('std:logger')?.('server:request').debug('%C %s', req.method, req.url)
      _res.on('finish', () => {
        this.ctx.get('std:logger')?.('server:response').debug('%C %s %s %s', req.method, req.url, res.status, res.statusText)
      })
      try {
        if (isEncoded(req.path)) {
          await this._events.cascade(this, 'request', req, res, async () => {})
        } else {
          res.status = 400
        }
      } catch (error) {
        if (ValidationError.is(error)) {
          if (!res.claimed) {
            res.status = 422
            res.json({ issues: error.issues })
          }
        } else {
          this.ctx.get('std:logger')?.error(error)
          if (!res.claimed) {
            res.status = 500
          }
        }
      }
      res._end()
    })

    this.on('request', async (req, res, next) => {
      const method = req.method.toLowerCase()
      const routes = [...this.httpRoutes]
      // A HEAD request is served by a GET route, but an explicit HEAD route wins.
      // Move only explicit HEAD routes and keep the original order of the rest,
      // so GET and HEAD reach the same handler when an `all` route also matches.
      if (method === 'head') {
        routes.sort((a, b) => Number(b.method === 'head') - Number(a.method === 'head'))
      }
      const runRoute = async (index: number): Promise<globalThis.Response | void> => {
        for (let i = index; i < routes.length; i++) {
          const route = routes[i]
          if (route.method !== 'all' && method !== route.method && !(method === 'head' && route.method === 'get')) continue
          const params = route.check(req)
          if (!params) continue
          const matched = withParams(req, params)
          return this._events.cascade(this, 'route-request', matched, res, route, () => {
            return route['callback'](matched, res, () => runRoute(i + 1))
          })
        }
        await next()
      }
      const response = await runRoute(0)
      if (response) {
        res.body = response.body
        res.status = response.status
        for (const [key, value] of response.headers) {
          res.headers.set(key, value)
        }
      }

      if (res.claimed) return
      const methods = new Set<string>()
      let asterisk = false
      for (const route of this.httpRoutes) {
        if (!route.check(req)) continue
        if (route.method === 'all') {
          asterisk = true
          break
        }
        methods.add(route.method)
        if (route.method === 'get') methods.add('head')
      }
      if (!methods.size && !asterisk) {
        res.status = 404
      } else {
        const allow = asterisk ? '*' : [...methods].join(', ')
        if (req.method === 'OPTIONS') {
          res.status = 204
        } else {
          res.status = 405
        }
        res.headers.set('allow', allow)
      }
    })

    this._ws = new WebSocketServer({ noServer: true })

    this._http.on('upgrade', async (_req, socket, head) => {
      const req = new Request(_req)
      if (!isEncoded(req.path)) {
        socket.write('HTTP/1.1 400 Bad Request\r\n\r\n')
        socket.destroy()
        return
      }
      this.ctx.get('std:logger')?.('server:ws').debug('upgrade %s', req.path)
      await this._events.cascade(this, 'upgrade', req, async () => {
        for (const route of this.wsRoutes) {
          const params = route.check(req)
          if (!params) continue
          const matched = withParams(req, params)
          let connection: WebSocket | undefined
          const accept = () => new Promise<WebSocket>((resolve) => {
            // handleUpgrade calls the callback synchronously upon success
            this._ws.handleUpgrade(_req, socket, head, (ws) => {
              connection = ws
              this._ws.emit('connection', ws, _req)
              route.clients.add(ws)
              ws.on('close', () => {
                route.clients.delete(ws)
                this.ctx.get('std:logger')?.('server:ws').debug('close %s', req.path)
              })
              this.ctx.get('std:logger')?.('server:ws').debug('accept %s', req.path)
              resolve(ws)
            })
          })
          if (!route['handle']) {
            await accept()
            return
          }
          try {
            await route['handle'](matched, accept)
          } catch (error) {
            this.ctx.get('std:logger')?.error(error)
            if (connection) {
              connection.close()
            } else if (!socket.destroyed) {
              socket.write('HTTP/1.1 500 Internal Server Error\r\n\r\n')
              socket.destroy()
            }
          }
          if (!connection && !socket.destroyed) {
            this.ctx.get('std:logger')?.('server:ws').warn('ws handler for %s did not call accept()', req.path)
            socket.destroy()
          }
          return
        }
        this.ctx.get('std:logger')?.('server:ws').debug('refuse %s', req.path)
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n')
        socket.destroy()
      })
    })

    if (this.config.publicUrl) {
      this.config.publicUrl = trimSlash(this.config.publicUrl)
    }

    this.host = this.config.host
    this.port = await listen(this._http, this.config)
    yield () => new Promise<void>((resolve, reject) => {
      this._http.close((err) => err ? reject(err) : resolve())
    })
    const address = `http://${formatHost(this.host)}:${this.port}`
    this.ctx.get('std:logger')?.info('server listening at %C', address)
    yield () => this.ctx.get('std:logger')?.info(`server closing at %C`, address)
  }

  /** The public URL of the routes in this context, with the path prefix of its intercepts. */
  get publicUrl() {
    const intercept = this[Service.resolveIntercept]()
    const pathPrefix = intercept.path ?? ''
    if (this.config.publicUrl) return this.config.publicUrl + pathPrefix
    const wildcard = ['0.0.0.0', '::']
    const host = wildcard.includes(this.host) ? '127.0.0.1' : this.host
    const authority = formatHost(host)
    let root: string
    if (this.port === 80) {
      root = `http://${authority}`
    } else if (this.port === 443) {
      root = `https://${authority}`
    } else {
      root = `http://${authority}:${this.port}`
    }
    return root + pathPrefix
  }

  /**
   * Prepend a top-level HTTP middleware listener on the `request` event, returning a disposer.
   * @experimental
   */
  use(middleware: (req: Request, res: Response, next: () => Promise<void>) => Promise<void>) {
    return this.on('request', middleware, { prepend: true })
  }

  /** Register a WebSocket route for `path`, closing connected clients when disposed. */
  ws<P extends string>(path: P, callback?: WsHandler<ExtractParams<P>>, options?: Route.Options): WsRoute
  ws(path: RegExp, callback?: WsHandler<RegExpExecArray>, options?: Route.Options): WsRoute
  ws(path: string | RegExp, callback?: WsHandler, options?: Route.Options) {
    return new WsRoute(this, path, callback, options)
  }
}

namespace Server {
  export interface Intercept {
    /** Path prefix prepended to routes registered in the intercepted context and appended to `publicUrl`. */
    path?: string
    /**
     * Per-route option overrides keyed by `"<METHOD> <path>"`.
     * @experimental
     */
    routes?: Dict<Route.Options>
  }

  export interface Config {
    /** IP address or hostname to bind to. */
    host: string
    /** Initial TCP port to attempt listening on. */
    port: number
    /** Maximum TCP port to try when `port` is in use or denied. Defaults to `port`. */
    maxPort?: number
    /** External base URL exposed by `publicUrl`. Defaults to the bound listen address. */
    publicUrl?: string
  }

  export interface Events {
    /**
     * Dispatched for each incoming HTTP request with a well-formed path; default route matching runs at the end of the chain.
     * @experimental
     * @dispatch cascade
     */
    request(this: Server, req: Request, res: Response, next: () => Promise<void>): Promise<void>
    /**
     * Dispatched after a route's path matches a request; returning a truthy value rejects the match.
     * @experimental
     * @dispatch bail
     */
    'route-check'(this: Server, req: Request, route: Route): boolean | void
    /**
     * Dispatched around invoking a matched HTTP route handler.
     * @experimental
     * @dispatch cascade
     */
    'route-request'(this: Server, req: Request, res: Response, route: HttpRoute, next: () => Promise<globalThis.Response | void>): Promise<globalThis.Response | void>
    /**
     * Dispatched for each incoming HTTP upgrade request with a well-formed path before WebSocket route matching.
     * @experimental
     * @dispatch cascade
     */
    upgrade(this: Server, req: Request, next: () => Promise<void>): Promise<void>
  }
}

export { Server }
export default Server
