import { Context, EventEmitter, Service } from 'cordis'
import type {} from '@cordisjs/logger'
import { Awaitable, Binary, defineProperty, Dict, isNullable } from 'cosmokit'
import { createRequire } from 'node:module'
import fetchFile from '@cordisjs/fetch-file'
import type { Dispatcher, HeadersInit, RequestInit, WebSocketInit } from 'undici'
import z from 'schemastery'
import { parseEventStream } from './event-stream.ts'
import type { ServerSentEvent } from './event-stream.ts'

export * from './event-stream.ts'

declare module 'cordis' {
  interface Context {
    /**
     * HTTP and WebSocket client service.
     * @rename std.http
     */
    'std:http': Http
  }

  interface Intercept {
    http: Http.Intercept
  }
}

const kHttpError = Symbol.for('cordis.http.error')
const kHttpConfig = Symbol.for('cordis.http.config')

function findOwnValue(source: any, predicate: (value: any, key: PropertyKey) => boolean) {
  for (const key of Reflect.ownKeys(source)) {
    const value = source[key]
    if (predicate(value, key)) return value
  }
}

const defaultPorts: Dict<string> = { 'http:': '80', 'https:': '443', 'ws:': '80', 'wss:': '443' }

function bypassProxy(url: URL, noProxy: string[] = []) {
  const hostname = url.hostname.replace(/\.$/, '')
  const port = +(url.port || defaultPorts[url.protocol])
  return noProxy.some((entry) => {
    if (entry === '*') return true
    if (entry.indexOf(':') !== entry.lastIndexOf(':') && !entry.startsWith('[')) entry = `[${entry}]`
    const capture = /^(\[[\da-f:.]+\]|[\w.*\-\u0080-\uffff]+)(?::(\d+))?$/i.exec(entry)
    if (!capture || capture[2] && +capture[2] !== port) return false
    let domain: string
    try {
      domain = new URL(`http://${capture[1]}`).hostname.replace(/^\*?\./, '').replace(/\.$/, '')
    } catch {
      return false
    }
    return hostname === domain || hostname.endsWith(`.${domain}`)
  })
}

function setupInternalUndici(undici: typeof import('undici')) {
  const runtime: Partial<typeof import('undici')> = undici
  if (!runtime.getGlobalDispatcher) return
  runtime.Agent ??= runtime.getGlobalDispatcher().constructor as any
  if (runtime.ProxyAgent && runtime.buildConnector) return
  if (!runtime.EnvHttpProxyAgent) return

  const envAgent = new runtime.EnvHttpProxyAgent({
    httpProxy: 'http://localhost',
    noProxy: '',
  })
  const proxyAgent = findOwnValue(envAgent, (value) => {
    return value?.constructor?.name === 'ProxyAgent'
  })
  envAgent.close().catch(() => {})
  if (!proxyAgent) return

  const ProxyAgent = runtime.ProxyAgent ??= proxyAgent.constructor
  runtime.buildConnector ??= (options = {}) => {
    const agent = new ProxyAgent({
      uri: 'http://localhost',
      requestTls: options,
    })
    const connector = findOwnValue(agent, (value, key) => {
      if (typeof value !== 'function') return false
      if (typeof key === 'symbol' && key.description === 'connect endpoint function') return true
      return value.name === 'connect' && value.length === 2
    })
    agent.close().catch(() => {})
    if (!connector) throw new Error('cannot access the internal undici connector')
    return connector
  }
}

/**
 * Error thrown by `Http` on request timeouts, transport failures or rejected HTTP status codes.
 * @experimental
 */
export class HttpError extends Error {
  /** Test whether `error` is an `HttpError`, including across separate copies of `@cordisjs/http`. */
  static is(error: any): error is HttpError {
    return !!error?.[kHttpError]
  }

  constructor(
    message?: string,
    /** Error classification code, if applicable. */
    public code?: HttpError.Code,
    /** Fetch response associated with a status error, if any. */
    public response?: Response,
  ) {
    super(message)
  }
}

export namespace HttpError {
  /** Error classification code for `HttpError`. */
  export type Code = 'TIMEOUT' | 'STATUS_ERROR'
}

Object.defineProperties(HttpError.prototype, {
  name: { value: 'HttpError', writable: true, configurable: true },
  [kHttpError]: { value: true },
})

/**
 * @see https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API/Using_Fetch
 */
function encodeRequest(data: any): [string | null, any] {
  if (data instanceof URLSearchParams) return [null, data]
  if (data instanceof ArrayBuffer) return [null, data]
  if (ArrayBuffer.isView(data)) return [null, data]
  if (data instanceof Blob) return [null, data]
  if (data instanceof FormData) return [null, data]
  if (data instanceof ReadableStream) return [null, data]
  return ['application/json', JSON.stringify(data)]
}

export namespace Http {
  export interface ResponseTypes {
    json: any
    text: string
    stream: ReadableStream
    'event-stream': ReadableStream<ServerSentEvent>
    blob: Blob
    formdata: FormData
    arraybuffer: ArrayBuffer
    headers: Headers
  }

  export interface Request1 {
    <K extends keyof ResponseTypes>(url: string | URL, config: Http.RequestConfig & { responseType: K }): Promise<ResponseTypes[K]>
    <T = any>(url: string | URL, config: Http.RequestConfig & { responseType: Decoder<T> }): Promise<T>
    <T = any>(url: string | URL, config?: Http.RequestConfig): Promise<T>
  }

  export interface Request2 {
    <K extends keyof ResponseTypes>(url: string | URL, data: any, config: Http.RequestConfig & { responseType: K }): Promise<ResponseTypes[K]>
    <T = any>(url: string | URL, data: any, config: Http.RequestConfig & { responseType: Decoder<T> }): Promise<T>
    <T = any>(url: string | URL, data?: any, config?: Http.RequestConfig): Promise<T>
  }

  export interface Intercept {
    /** Base URL against which relative request URLs are resolved. */
    baseUrl?: string
    /** Default request headers merged into outgoing requests. */
    headers?: Dict
    /** Request timeout in milliseconds before aborting with `HttpError('TIMEOUT')`. */
    timeout?: number
    /**
     * Proxy server URL whose scheme must be registered via `Http.proxy()`.
     * @experimental
     */
    proxyAgent?: string
    /**
     * Host patterns (such as `localhost`, `.example.com`, `127.0.0.1:8080`, or `*`) that bypass `proxyAgent`.
     * @experimental
     */
    noProxy?: string[]
  }

  export interface Config extends Intercept {}

  /**
   * Per-request options accepted by `Http` calls and shorthand methods.
   * @experimental
   */
  export interface RequestConfig extends Config {
    /** HTTP method name; defaults to `'GET'`. */
    method?: string
    /** Query parameters appended to the resolved request URL. */
    params?: Dict
    /** Request payload; plain objects are JSON-encoded unless already a Fetch `BodyInit`. */
    data?: any
    /** Enable Fetch `keepalive` so the request may outlive the calling context. */
    keepAlive?: boolean
    /** Fetch redirect handling mode. */
    redirect?: RequestRedirect
    /** Abort signal to cancel the outgoing request. */
    signal?: AbortSignal
    /** Registered response decoder key or custom decoder function. */
    responseType?: keyof ResponseTypes | Decoder
    /** Predicate deciding whether an HTTP status code is accepted by shorthand methods (`get`, `post`, etc.). */
    validateStatus?: (status: number) => boolean
  }

  export interface Response<T = any> {
    url: string
    data: T
    status: number
    statusText: string
    headers: Headers
  }

  export interface AfterFetch {
    url: URL
    init: RequestInit
    config: RequestConfig
    response?: globalThis.Response
    error?: any
  }

  export type Decoder<T = any> = (raw: globalThis.Response) => Awaitable<T>

  export interface Events {
    /**
     * Dispatched around outgoing HTTP requests before calling `undici.fetch()`.
     * @experimental
     * @dispatch cascade
     */
    fetch(this: Http, url: URL, init: RequestInit, config: Http.Config, next: () => Promise<globalThis.Response>): Promise<globalThis.Response>
    /**
     * Dispatched around outgoing WebSocket connections before creating an `undici.WebSocket`.
     * @experimental
     * @dispatch cascade
     */
    websocket(this: Http, url: URL, init: WebSocketInit, config: Http.Config, next: () => WebSocket): WebSocket
  }
}

export interface FileOptions {
  timeout?: number | string
}

export interface Http extends Pick<EventEmitter<Http.Events>, 'on'> {
  /** Perform an HTTP request and return the raw Fetch `Response`. */
  (url: string | URL, config?: Http.RequestConfig): Promise<Response>
  /** Send an HTTP GET request and decode the response body. */
  get: Http.Request1
  /** Send an HTTP DELETE request and decode the response body. */
  delete: Http.Request1
  /** Send an HTTP PATCH request with `data` and decode the response body. */
  patch: Http.Request2
  /** Send an HTTP POST request with `data` and decode the response body. */
  post: Http.Request2
  /** Send an HTTP PUT request with `data` and decode the response body. */
  put: Http.Request2
}

const normalizedMethods = new Set(['DELETE', 'GET', 'HEAD', 'OPTIONS', 'POST', 'PUT'])

/**
 * Normalize a method as `fetch()` does, so that the `fetch` listeners
 * receive the method that is sent.
 *
 * @see https://fetch.spec.whatwg.org/#concept-method-normalize
 */
function normalizeMethod(method: string) {
  const upper = method.toUpperCase()
  return normalizedMethods.has(upper) ? upper : method
}

// we don't use `raw.ok` because it may be a 3xx redirect
const validateStatus = (status: number) => status < 400

function mergeConfig(target: Http.Config, source?: Http.Config): Http.Config {
  return {
    ...target,
    ...source,
    headers: {
      ...target?.headers,
      ...source?.headers,
    },
  }
}

/** Callable HTTP and WebSocket client service supporting interceptable defaults, response decoders and custom proxy agents. */
export class Http extends Service<Http.Intercept> {
  private static _undici: typeof import('undici')

  static {
    EventEmitter.mixin(this.prototype, '_events', ['on'])

    const require = createRequire(import.meta.url)
    try {
      if (process.execArgv.includes('--expose-internals')) {
        this._undici = require('internal/deps/undici/undici')
        setupInternalUndici(this._undici)
      } else {
        this._undici = require('undici')
      }
    } catch {}

    for (const method of ['get', 'delete'] as const) {
      defineProperty(Http.prototype, method, async function (this: Http, url: string | URL, config?: Http.Config) {
        const response = await this(url, { method: method.toUpperCase(), validateStatus, ...config })
        return this._decode(response)
      })
    }

    for (const method of ['patch', 'post', 'put'] as const) {
      defineProperty(Http.prototype, method, async function (this: Http, url: string | URL, data?: any, config?: Http.Config) {
        const response = await this(url, { method: method.toUpperCase(), data, validateStatus, ...config })
        return this._decode(response)
      })
    }
  }

  /** Configuration schema for the `Http` service. */
  static Config: z<Http.Config> = z.object({
    timeout: z.natural().role('ms').description('The time to wait for a response before the request is aborted, in milliseconds.'),
    keepAlive: z.boolean().description('Set the `keepalive` option of `fetch()`, which allows the request to outlive the context that sends it.'),
    proxyAgent: z.string().description('The URL of the proxy server, such as `http://127.0.0.1:7890`. Its protocol requires a proxy agent registered through `ctx.std.http.proxy()`.'),
    noProxy: z.array(z.string().required()).description('The hosts that bypass the proxy, such as `localhost`, `.example.com` or `127.0.0.1:8080`. A host matches its subdomains, and `*` matches every host.'),
  })

  /** Schema for `std:http` intercept configuration. */
  Config: z<Http.Config> = z.object({
    baseUrl: z.string().description('The base URL against which relative request URLs are resolved.'),
    timeout: z.natural().role('ms').description('The time to wait for a response before the request is aborted, in milliseconds.'),
    keepAlive: z.boolean().description('Set the `keepalive` option of `fetch()`, which allows the request to outlive the context that sends it.'),
    proxyAgent: z.string().description('The URL of the proxy server, such as `http://127.0.0.1:7890`. Its protocol requires a proxy agent registered through `ctx.std.http.proxy()`.'),
    noProxy: z.array(z.string().required()).description('The hosts that bypass the proxy, such as `localhost`, `.example.com` or `127.0.0.1:8080`. A host matches its subdomains, and `*` matches every host.'),
  })

  private _events: EventEmitter<Http.Events>
  private _decoders: Dict = Object.create(null)
  private _proxies: Dict<(url: URL) => Dispatcher> = Object.create(null)
  private _dispatchers = new Map<string, { factory: (url: URL) => Dispatcher; dispatcher: Dispatcher }>()

  constructor(ctx: Context, private config: Http.Config = {}) {
    super(ctx, 'std:http')
    this._events = new EventEmitter(ctx, { label: 'ctx.std.http' })

    this.decoder('json', (raw) => raw.json())
    this.decoder('text', (raw) => raw.text())
    this.decoder('blob', (raw) => raw.blob())
    this.decoder('arraybuffer', (raw) => raw.arrayBuffer())
    this.decoder('formdata', (raw) => raw.formData())
    this.decoder('stream', (raw) => raw.body!)
    this.decoder('event-stream', (raw) => parseEventStream(raw.body))
    this.decoder('headers', (raw) => raw.headers)

    this.proxy(['http', 'https'], (url) => {
      return new this.undici.ProxyAgent(url.href)
    })

    this.ctx.effect(() => () => {
      for (const { dispatcher } of this._dispatchers.values()) {
        dispatcher.close().catch(() => {})
      }
      this._dispatchers.clear()
    }, 'ctx.std.http.dispatcher()')

    // file: URL
    this.on('fetch', async (url, init, config, next) => {
      if (url.protocol !== 'file:') return next()
      if (init.method !== 'GET') {
        return new Response(null, { status: 405, statusText: 'Method Not Allowed' })
      }
      return fetchFile(url, init as globalThis.RequestInit, {
        download: true,
        onError: (error) => ctx.get('std:logger')?.error(error),
      })
    }, { prepend: true })

    // data: URL
    // https://developer.mozilla.org/en-US/docs/Web/URI/Reference/Schemes/data
    this.on('fetch', async (url, init, config, next) => {
      // data:[<media-type>][;base64],<data>
      const capture = /^data:([^,]*),(.*)$/.exec(url.href)
      if (!capture) return next()
      if (init.method !== 'GET') {
        return new Response(null, { status: 405, statusText: 'Method Not Allowed' })
      }
      let [, type, data] = capture
      let bodyInit: BodyInit = data
      if (type.endsWith(';base64')) {
        type = type.slice(0, -7)
        bodyInit = Binary.fromBase64(data)
      } else {
        bodyInit = decodeURIComponent(data)
      }
      return new Response(bodyInit, {
        status: 200,
        statusText: 'OK',
        headers: { 'content-type': type },
      })
    }, { prepend: true })
  }

  /**
   * Return the loaded `undici` module, throwing if `undici` is unavailable.
   * @experimental
   */
  get undici() {
    if (Http._undici) return Http._undici
    throw new Error('please install `undici`')
  }

  /**
   * Register a response decoder for `responseType`, returning a disposer.
   * @experimental
   */
  decoder<K extends keyof Http.ResponseTypes>(type: K, decoder: Http.Decoder<Http.ResponseTypes[K]>) {
    return this.ctx.effect(() => {
      this._decoders[type] = decoder
      return () => delete this._decoders[type]
    }, 'ctx.std.http.decoder()')
  }

  /**
   * Register a proxy dispatcher factory for one or more URL schemes (without trailing `:`), returning a disposer.
   * @experimental
   */
  proxy(name: readonly string[], factory: (url: URL) => Dispatcher) {
    return this.ctx.effect(() => {
      for (const key of name) {
        this._proxies[key] = factory
      }
      return () => {
        for (const key of name) {
          delete this._proxies[key]
        }
      }
    }, 'ctx.std.http.proxy()')
  }

  /**
   * Derive a child `Http` client with `config` merged over this instance's defaults.
   * @experimental
   */
  extend(config: Http.Config = {}) {
    return this[Service.extend]({
      config: mergeConfig(this.config, config),
    })
  }

  private resolveConfig(init?: Http.RequestConfig): Http.RequestConfig {
    return { ...this.config, ...this[Service.resolveIntercept](), ...init }
  }

  private resolveURL(url: string | URL, config: Http.RequestConfig, isWebSocket = false) {
    try {
      url = new URL(url, config.baseUrl)
    } catch (error) {
      // prettify the error message
      throw new TypeError(`Invalid URL: ${url}`)
    }
    if (isWebSocket) url.protocol = url.protocol.replace(/^http/, 'ws')
    for (const [key, value] of Object.entries(config.params ?? {})) {
      if (isNullable(value)) continue
      url.searchParams.append(key, value)
    }
    return url
  }

  private defaultDecoder(response: Response) {
    const type = response.headers.get('content-type')
    if (type?.startsWith('application/json')) {
      return response.json()
    } else if (type?.startsWith('text/')) {
      return response.text()
    } else {
      return response.arrayBuffer()
    }
  }

  async [Service.invoke](...args: any[]) {
    let method: string | undefined
    if (typeof args[1] === 'string' || args[1] instanceof URL) {
      method = args.shift()
    }
    const config = this.resolveConfig(args[1])
    const url = this.resolveURL(args[0], config)
    method = normalizeMethod(method ?? config.method ?? 'GET')

    if (config.signal?.aborted) {
      throw config.signal.reason
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    let signal = config.signal
    if (config.timeout) {
      const controller = new AbortController()
      timer = setTimeout(() => {
        controller.abort(new HttpError('request timeout', 'TIMEOUT'))
      }, config.timeout)
      signal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    }

    try {
      const headers = new Headers(config.headers)
      const init: RequestInit = {
        method,
        headers: headers as any,
        body: config.data,
        keepalive: config.keepAlive,
        redirect: config.redirect,
        signal,
      }

      if (config.data && typeof config.data === 'object') {
        const [type, body] = encodeRequest(config.data)
        init.body = body
        if (type && !headers.has('content-type')) {
          headers.append('content-type', type)
        }
      }

      if (init.body) {
        (init as any).duplex = 'half'
      }

      init.dispatcher = this._resolveDispatcher(url, config)

      const response = await this._events.cascade(this, 'fetch', url, init, config, () => {
        this.ctx.get('std:logger')?.('http:request').debug('%C %s', method, url.href)
        return this.undici.fetch(url, init) as any
      }).catch((cause) => {
        this.ctx.get('std:logger')?.('http:request').debug('%C %s failed: %o', method, url.href, cause)
        if (HttpError.is(cause)) throw cause
        const error = new HttpError(`fetch ${url} failed`)
        error.cause = cause
        throw error
      })

      this.ctx.get('std:logger')?.('http:response').debug('%C %s %s %s', method, url.href, response.status, response.statusText)
      response[kHttpConfig] = config
      return response
    } finally {
      clearTimeout(timer)
    }
  }

  private _resolveDispatcher(url: URL, config: Http.Config) {
    if (!config.proxyAgent || bypassProxy(url, config.noProxy)) return
    const proxyURL = new URL(config.proxyAgent)
    const factory = this._proxies[proxyURL.protocol.slice(0, -1)]
    if (!factory) throw new Error(`Cannot resolve proxy agent ${proxyURL}`)
    // One dispatcher, and thus one connection pool, serves every request through
    // this proxy, until the factory changes or the context is disposed.
    const key = proxyURL.href
    const cached = this._dispatchers.get(key)
    if (cached?.factory === factory) return cached.dispatcher
    if (cached) {
      this._dispatchers.delete(key)
      cached.dispatcher.close().catch(() => {})
    }
    const dispatcher = factory(proxyURL)
    this._dispatchers.set(key, { dispatcher, factory })
    return dispatcher
  }

  private async _decode(response: Response) {
    const config: Http.RequestConfig = response[kHttpConfig]
    const validateStatus = config.validateStatus ?? (() => true)
    if (!validateStatus(response.status)) {
      throw new HttpError(response.statusText, 'STATUS_ERROR', response)
    }

    if (!config.responseType) {
      return this.defaultDecoder(response)
    }

    let decoder: Http.Decoder
    if (typeof config.responseType === 'function') {
      decoder = config.responseType
    } else {
      decoder = this._decoders[config.responseType]
      if (!decoder) {
        throw new TypeError(`Unknown responseType: ${config.responseType}`)
      }
    }
    return decoder(response)
  }

  /** Send an HTTP HEAD request and return the response `Headers`. */
  async head(url: string | URL, config?: Http.RequestConfig) {
    const response = await this(url, { method: 'HEAD', responseType: 'headers', ...config })
    return this._decode(response)
  }

  /** Open a context-scoped WebSocket connection that closes automatically when the calling fiber is disposed. */
  ws(url: string | URL, _config?: Http.Config) {
    const config = this.resolveConfig(_config)
    url = this.resolveURL(url, config, true)
    const headers = new Headers(config.headers) as unknown as HeadersInit
    const init: WebSocketInit = {
      headers,
    }

    init.dispatcher = this._resolveDispatcher(url, config)

    let socket!: WebSocket
    const dispose = this.ctx.effect(() => {
      socket = this._events.cascade(this, 'websocket', url, init, config, () => {
        this.ctx.get('std:logger')?.('http:ws').debug('connect %s', url.href)
        return new this.undici.WebSocket(url, init) as any
      })
      return () => socket.close(1000, 'context disposed')
    }, 'new WebSocket()')
    socket.addEventListener('close', () => {
      dispose()
    })
    return socket
  }
}

export default Http
