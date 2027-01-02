import { Component } from 'cordis'
import type {} from '@cordisjs/logger'
import { FsError, type Stats } from '@cordisjs/fs'
import type {} from '@cordisjs/server'
import { Dict } from 'cosmokit'
import { fileTypeFromStream } from 'file-type'
import { contentType } from 'mime-types'
import picomatch from 'picomatch'
import z from 'schemastery'

namespace Static {
  export interface Config {
    /** Root directory to serve, resolved against `ctx.std.fs.baseUrl`. */
    root: string
    /** `Content-Disposition` mode (`'attachment'` or `'inline'`); omitted when unset. */
    disposition?: 'attachment' | 'inline'
    /** Pass requests for missing files to the next route instead of responding with 404. */
    fallthrough?: boolean
    /** Glob patterns relative to `root` for files to exclude from serving. */
    exclude: string[]
    /** Index filenames tried in order when serving a directory. */
    index: string[]
    /** Redirect directory requests without a trailing slash with HTTP 301. */
    redirect: boolean
    /** Fallback extensions appended in order when a requested file is missing. */
    extensions: string[]
    /** Custom error pages relative to `root`, keyed by HTTP status code. */
    errorPages: Dict<string>
  }
}

const schema: z<Static.Config> = z.object({
  root: z.string().required().description('The directory to serve, resolved against `ctx.std.fs.baseUrl`.'),
  disposition: z.union(['attachment', 'inline']).description('The `Content-Disposition` of the files: `attachment` for a download, and `inline` for display. Without it, none is sent.'),
  fallthrough: z.boolean().description('Pass a request for a missing file to the next route, instead of responding with 404.'),
  exclude: z.array(String).description('Files that are not served, in glob patterns relative to `root`. A request for such a file is answered as for a missing one.'),
  index: z.array(String).default(['index.html', 'index.htm']).description('The files to serve for a request for a directory, in the order they are tried.'),
  redirect: z.boolean().default(true).description('Redirect a request for a directory without a trailing slash to the path with one.'),
  extensions: z.array(String).description('Extensions to append to the path of a missing file, in the order they are tried, such as `.html`.'),
  errorPages: z.dict(String).description('The pages to serve for error statuses, keyed by status, in paths relative to `root`. A page is served with the status it stands for.'),
})

// encodes each segment of a decoded path, keeping `.` and `..` as dot segments
function encodePath(path: string) {
  return path.split('/').map(encodeURIComponent).join('/')
}

// The status of a location that cannot be served. A location that is excluded
// or that names no readable file has no error.
function getStatus(error?: FsError): [status: number, statusText: string] {
  switch (error?.code) {
    case undefined:
    case 'NotFound':
    case 'NotADirectory':
    case 'IsADirectory':
    case 'InvalidPath':
      return [404, 'Not Found']
    case 'PermissionDenied':
      return [403, 'Forbidden']
    default:
      return [500, 'Internal Server Error']
  }
}

interface ByteRange {
  /** the first byte of the range */
  start: number
  /** the end of the range, exclusive */
  end: number
}

// Parse a single `Range` header against the size of the file. A malformed or
// multi-range header is ignored, as RFC 9110 permits; an unsatisfiable range
// is reported so that the caller can answer 416.
function parseRange(value: string, size: number): ByteRange | 'unsatisfiable' | undefined {
  if (!value.toLowerCase().startsWith('bytes=')) return
  const spec = value.slice(6).trim()
  if (!spec || spec.includes(',')) return
  const match = /^(\d*)-(\d*)$/.exec(spec)
  if (!match) return
  const [, startText, endText] = match
  if (!startText && !endText) return
  if (!startText) {
    const suffix = Number(endText)
    if (!Number.isSafeInteger(suffix) || suffix < 0) return
    if (!suffix || !size) return 'unsatisfiable'
    return { start: Math.max(size - suffix, 0), end: size }
  }
  const start = Number(startText)
  if (!Number.isSafeInteger(start)) return
  if (start >= size) return 'unsatisfiable'
  if (!endText) return { start, end: size }
  const end = Number(endText)
  if (!Number.isSafeInteger(end) || end < start) return 'unsatisfiable'
  return { start, end: Math.min(end + 1, size) }
}

/** Serve static files from `std:fs` over `std:server`. */
const Static = Component.define({
  name: 'server:static',
  inject: ['std:server', 'std:fs'],
  schema,
  apply(ctx, config: Static.Config) {
    // the root as a base URL of `ctx.std.fs`, which names the directory that contains every location served
    // set by the intercept, which fails on a path without an outer base URL
    const root = ctx.intercept('std:fs', { baseUrl: config.root }).std.fs.baseUrl!
    const isExcluded = config.exclude.length ? picomatch(config.exclude, { dot: true }) : () => false

    // The location of a path under the root, or `undefined` outside of it. The
    // URL parser removes the dot segments, so the containment holds on every platform.
    function locate(path: string, base = root) {
      const url = new URL(encodePath(path), base)
      if (url.href.startsWith(root.href)) return url
    }

    // the path of a location relative to the root, which the exclude patterns match
    function relativePath(url: URL) {
      return decodeURIComponent(url.pathname.slice(root.pathname.length))
    }

    // The MIME type of the content of a file. The detection reads a stream of its
    // own, so that it may read beyond any chunk, and the reader is cancelled once
    // the detection ends. A failed detection leaves the type to the file name.
    async function detectType(url: URL) {
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
      try {
        const source = reader = ctx.std.fs.file(url).stream().getReader()
        const probe = new ReadableStream<Uint8Array>({
          async pull(controller) {
            const { done, value } = await source.read()
            if (done) return controller.close()
            controller.enqueue(value)
          },
        })
        return (await fileTypeFromStream(probe))?.mime
      } catch {
        return undefined
      } finally {
        await reader?.cancel().catch(() => {})
      }
    }

    // The response of a file, or the error that prevents reading it. A provider
    // reports a failure through the stream, so the first chunk is read before the
    // status is chosen. `disposition` sets the content disposition when it is given,
    // and `rangeHeader` selects a single byte range when it is satisfiable.
    async function read(url: URL, disposition?: Static.Config['disposition'], rangeHeader?: string | null): Promise<Response | FsError> {
      for (let attempt = 0; ; attempt++) {
        let stats: Stats
        try {
          stats = await ctx.std.fs.stat(url)
        } catch (error) {
          if (!(error instanceof FsError)) throw error
          if (getStatus(error)[0] === 500) ctx.get('std:logger')?.warn(error)
          return error
        }
        if (stats.type !== 'file') {
          return new FsError('IsADirectory', url, `cannot read ${url.href} as a file`)
        }
        const range = rangeHeader ? parseRange(rangeHeader, stats.size) : undefined
        if (range === 'unsatisfiable') {
          return new Response(null, {
            status: 416,
            statusText: 'Range Not Satisfiable',
            headers: { 'content-range': `bytes */${stats.size}` },
          })
        }
        let reader: ReadableStreamDefaultReader<Uint8Array>
        let first: ReadableStreamReadResult<Uint8Array>
        try {
          const file = range ? ctx.std.fs.file(url).slice(range.start, range.end) : ctx.std.fs.file(url)
          const options = stats.version ? { ifMatch: stats.version } : {}
          reader = file.stream(options).getReader()
          first = await reader.read()
        } catch (error) {
          // The file changed between the stat and the read; stat again so that the
          // declared length and the delivered bytes come from the same version.
          if (error instanceof FsError && error.code === 'VersionMismatch' && attempt === 0) continue
          if (!(error instanceof FsError)) throw error
          if (getStatus(error)[0] === 500) ctx.get('std:logger')?.warn(error)
          return error
        }
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            if (first.done) return controller.close()
            controller.enqueue(first.value)
          },
          async pull(controller) {
            const { done, value } = await reader.read()
            if (done) return controller.close()
            controller.enqueue(value)
          },
          cancel(reason) {
            return reader.cancel(reason)
          },
        })
        const filename = decodeURIComponent(url.pathname.slice(url.pathname.lastIndexOf('/') + 1))
        const mime = first.done ? undefined : await detectType(url)
        const length = range ? range.end - range.start : stats.size
        const headers = new Headers({
          'content-type': mime || contentType(filename) || 'application/octet-stream',
          'content-length': String(length),
          'accept-ranges': 'bytes',
        })
        if (range) {
          headers.set('content-range', `bytes ${range.start}-${range.end - 1}/${stats.size}`)
        }
        if (disposition === 'attachment') {
          headers.set('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`)
        } else if (disposition === 'inline') {
          headers.set('content-disposition', 'inline')
        }
        return new Response(body, {
          status: range ? 206 : 200,
          statusText: range ? 'Partial Content' : 'OK',
          headers,
        })
      }
    }

    // A file and its alternatives with the configured extensions, which apply to
    // a missing file but not to a directory. The error is that of the file
    // itself, and absent if it is excluded.
    async function tryFile(url: URL, rangeHeader?: string | null): Promise<Response | FsError | undefined> {
      let result: Response | FsError | undefined
      if (!isExcluded(relativePath(url))) {
        result = await read(url, config.disposition, rangeHeader)
        if (result instanceof Response) return result
        if (result?.code === 'IsADirectory') return result
      }
      for (const ext of config.extensions) {
        const candidate = new URL(url.href + encodeURIComponent(ext))
        if (isExcluded(relativePath(candidate))) continue
        const response = await read(candidate, config.disposition, rangeHeader)
        if (response instanceof Response) return response
      }
      return result
    }

    ctx.std.server.get('{/*path}', async (req, res, next) => {
      const rangeHeader = req.headers.get('range')
      const url = locate(req.params.path?.replace(/^\/+/, '') ?? '')
      let status: number, statusText: string
      if (!url) {
        status = 403
        statusText = 'Forbidden'
      } else if (url.pathname.endsWith('/')) {
        ;[status, statusText] = getStatus()
        for (const index of config.index) {
          const location = locate(index, url)
          const response = location && await tryFile(location, rangeHeader)
          if (response instanceof Response) return response
        }
      } else {
        const result = await tryFile(url, rangeHeader)
        if (result instanceof Response) return result
        ;[status, statusText] = getStatus(result)
        if (result?.code === 'IsADirectory' && config.redirect && !req.path.endsWith('/')) {
          return new Response(null, {
            status: 301,
            statusText: 'Moved Permanently',
            headers: { Location: req.path + '/' + req.url.slice(req.path.length) },
          })
        }
      }
      if (status === 404 && config.fallthrough) return next()
      const errorPagePath = config.errorPages[status]
      if (errorPagePath) {
        const errorPage = await read(new URL(encodePath(errorPagePath), root))
        if (errorPage instanceof Response) {
          return new Response(errorPage.body, {
            status,
            statusText,
            headers: errorPage.headers,
          })
        }
      }
      return new Response(null, { status, statusText })
    })
  },
})

export default Static
