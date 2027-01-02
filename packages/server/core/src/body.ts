import { Service, ValidationError } from 'cordis'
import { defineProperty, isNullable } from 'cosmokit'
import { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import accepts from 'accepts'
import type { StandardSchemaV1 } from '@standard-schema/spec'

const escapeFormData = (value: string) => value.replace(/\n/g, '%0A').replace(/\r/g, '%0D').replace(/"/g, '%22')
const normalizeLinefeeds = (value: string) => value.replace(/\r?\n|\r/g, '\r\n')

/**
 * Encodes form data with the multipart/form-data encoding algorithm. The native encoder
 * generates a boundary for every serialization, and its result can only be read asynchronously,
 * so the body is encoded once into a blob whose type carries the boundary of its bytes.
 */
function encodeFormData(data: FormData) {
  const boundary = `----formdata-cordis-${crypto.randomUUID()}`
  const parts: BlobPart[] = []
  for (const [name, value] of data) {
    const prefix = `--${boundary}\r\nContent-Disposition: form-data; name="${escapeFormData(normalizeLinefeeds(name))}"`
    if (typeof value === 'string') {
      parts.push(`${prefix}\r\n\r\n${normalizeLinefeeds(value)}\r\n`)
    } else {
      // a file entry always has a filename parameter, which may be empty
      parts.push(`${prefix}; filename="${escapeFormData(value.name)}"\r\nContent-Type: ${value.type || 'application/octet-stream'}\r\n\r\n`, value, '\r\n')
    }
  }
  parts.push(`--${boundary}--\r\n`)
  return new Blob(parts, { type: `multipart/form-data; boundary=${boundary}` })
}

export interface Request {
  /** Read the request body as an `ArrayBuffer`. */
  arrayBuffer(): Promise<ArrayBuffer>
  /** Read the request body as a `Blob`. */
  blob(): Promise<Blob>
  /** Read the request body as a `Uint8Array`. */
  bytes(): Promise<Uint8Array>
  /** Parse the request body as `FormData`. */
  formData(): Promise<FormData>
  /** Parse the request body as JSON. */
  json(): Promise<any>
  /** Parse the request body as JSON and validate it with a {@link https://standardschema.dev/ | Standard Schema} validator, throwing `ValidationError` on failure. */
  json<S extends StandardSchemaV1>(schema: S): Promise<StandardSchemaV1.InferOutput<S>>
  /** Read the request body as UTF-8 text. */
  text(): Promise<string>
}

/** Incoming HTTP request wrapper exposing URL metadata, headers, content negotiation and body readers. */
export class Request {
  /** Raw request target URL as received from the HTTP server (path and query string). */
  readonly url: string
  /** Uppercase HTTP request method (for example, `GET` or `POST`). */
  readonly method: string
  /** Request pathname without the query string. */
  readonly path: string
  /** Parsed query parameters from the request URL. */
  readonly query: URLSearchParams
  /** Request headers normalized into a Fetch `Headers` instance. */
  readonly headers: Headers

  private _accepts?: accepts.Accepts
  private _bodyImpl: globalThis.Response

  constructor(
    /**
     * Underlying Node.js HTTP incoming message.
     * @experimental
     */
    public _req: IncomingMessage,
  ) {
    defineProperty(this, Service.tracker, { associate: 'std:server:request' })
    this.url = _req.url!
    this.method = _req.method!
    this.path = this.url.split('?')[0]
    this.query = new URLSearchParams(this.url.slice(this.path.length))
    this.headers = new Headers()
    for (const [key, value] of Object.entries(_req.headers)) {
      if (Array.isArray(value)) {
        for (const v of value) {
          this.headers.append(key, v)
        }
      } else if (typeof value === 'string') {
        this.headers.set(key, value)
      }
    }
    this._bodyImpl = new globalThis.Response(Readable.toWeb(this._req) as ReadableStream, {
      headers: this.headers,
    })
  }

  /** Return the media types accepted by the request `Accept` header, ordered by preference. */
  accepts(): string[]
  /** Return the best matching media type from `types` against the request `Accept` header, or `false` if none match. */
  accepts(types: readonly string[]): string | false
  /** Return the best matching media type from `types` against the request `Accept` header, or `false` if none match. */
  accepts(...types: string[]): string | false
  accepts(...args: any[]) {
    this._accepts ??= accepts(this._req)
    return this._accepts.types(...args)
  }

  /** Readable byte stream of the request body. */
  get body() {
    return this._bodyImpl.body
  }

  /** Whether the request body stream has already been consumed. */
  get bodyUsed() {
    return this._bodyImpl.bodyUsed
  }

  static {
    for (const method of ['arrayBuffer', 'blob', 'bytes', 'formData', 'text'] as const) {
      this.prototype[method] = function (this: Request) {
        return this._bodyImpl[method]()
      } as any
    }
  }

  async json(schema?: StandardSchemaV1): Promise<any> {
    const data = await this._bodyImpl.json()
    if (!schema) return data
    const result = await schema['~standard'].validate(data)
    if (result.issues) throw new ValidationError(result.issues, 'invalid request body')
    return result.value
  }
}

export interface Response {
  /** Read the current response body as an `ArrayBuffer`. */
  arrayBuffer(): Promise<ArrayBuffer>
  /** Set the response body to binary data and mark the response as claimed. */
  arrayBuffer(data: BufferSource): this
  /** Read the current response body as a `Blob`. */
  blob(): Promise<Blob>
  /** Set the response body to a `Blob` and mark the response as claimed. */
  blob(data: Blob): this
  /** Read the current response body as a `Uint8Array`. */
  bytes(): Promise<Uint8Array>
  /** Set the response body to raw bytes and mark the response as claimed. */
  bytes(data: Uint8Array): this
  /** Read the current response body as `FormData`. */
  formData(): Promise<FormData>
  /** Encode `FormData` as `multipart/form-data`, set the response body and mark the response as claimed. */
  formData(data: FormData): this
  /** Read and parse the current response body as JSON. */
  json(): Promise<any>
  /** Serialize `data` as JSON, default `content-type` to `application/json`, set the response body and mark the response as claimed. */
  json(data: any): this
  /** Read the current response body as UTF-8 text. */
  text(): Promise<string>
  /** Set the response body to UTF-8 text and mark the response as claimed. */
  text(data: string): this
}

/** Outgoing HTTP response builder with status, headers and body helpers. */
export class Response {
  /** Response headers sent when the response is finalized. */
  readonly headers = new Headers()

  private _bodyInit?: BodyInit | null
  private _claimed = false
  /** The content type generated for the last form data body. */
  private _formType?: string

  constructor(
    /**
     * Underlying Node.js HTTP server response.
     * @experimental
     */
    public _res: ServerResponse,
  ) {
    defineProperty(this, Service.tracker, { associate: 'std:server:response' })
  }

  /** HTTP status code of the response. Assigning a status marks the response as claimed. */
  get status() {
    return this._res.statusCode
  }

  set status(value) {
    this._res.statusCode = value
    this._claimed = true
  }

  /** HTTP reason phrase for the response status line. */
  get statusText() {
    return this._res.statusMessage
  }

  set statusText(value) {
    this._res.statusMessage = value
  }

  /** Whether `status` is in the 2xx range (200–299). */
  get ok() {
    return this._res.statusCode >= 200 && this._res.statusCode < 300
  }

  /** Whether `status` is in the 3xx range (300–399). */
  get redirected() {
    return this._res.statusCode >= 300 && this._res.statusCode < 400
  }

  /** Response body stream. Reading tees an active `ReadableStream`; assigning marks the response as claimed. */
  get body() {
    if (this._bodyInit instanceof ReadableStream) {
      const [a, b] = this._bodyInit.tee()
      this._bodyInit = a
      return b
    }
    return new globalThis.Response(this._bodyInit).body
  }

  set body(value: BodyInit | null) {
    this._bodyInit = value
    this._claimed = true
  }

  /** Whether a handler has set `status`, `body` or written a body through a helper method. */
  get claimed() {
    return this._claimed
  }

  private _write(input: BodyInit | null) {
    const tmp = new globalThis.Response(input)
    for (const [k, v] of tmp.headers) {
      if (!this.headers.has(k)) this.headers.set(k, v)
    }
    this._bodyInit = input
    this._claimed = true
    return this
  }

  static {
    for (const method of ['arrayBuffer', 'blob', 'bytes', 'formData', 'json', 'text'] as const) {
      this.prototype[method] = function (this: Response, ...args: any[]) {
        if (args.length === 0) {
          let source = this._bodyInit
          if (source instanceof ReadableStream) {
            const [a, b] = source.tee()
            this._bodyInit = a
            source = b
          }
          return new globalThis.Response(source)[method]()
        }
        let data = args[0]
        if (method === 'json') {
          data = JSON.stringify(data)
          if (!this.headers.has('content-type')) {
            this.headers.set('content-type', 'application/json')
          }
        } else if (method === 'formData') {
          data = encodeFormData(data)
          // the new body has its own boundary, so the content type of a previous form data body is replaced
          if (this.headers.get('content-type') === this._formType) {
            this.headers.delete('content-type')
          }
          this._formType = data.type
        }
        return this._write(data)
      } as any
    }
  }

  /** @internal */
  _end() {
    if (this._res.headersSent) return
    // a header may have several values, such as `set-cookie`, which `writeHead` takes as an array
    const headers: Record<string, string | string[]> = Object.create(null)
    for (const [key, value] of this.headers) {
      const previous = headers[key]
      if (previous === undefined) {
        headers[key] = value
      } else if (Array.isArray(previous)) {
        previous.push(value)
      } else {
        headers[key] = [previous, value]
      }
    }
    this._res.writeHead(this._res.statusCode, this._res.statusMessage, headers)
    if (isNullable(this._bodyInit)) {
      return this._res.end()
    }
    const body = new globalThis.Response(this._bodyInit).body! as any
    Readable.fromWeb(body).pipe(this._res, { end: true })
  }
}
