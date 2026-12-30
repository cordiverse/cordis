import { Context } from 'cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import Http from '../src/index.ts'

describe('HTTP response media types', () => {
  let ctx: Context.Inject<'std:http'>
  let server: Server
  let url: string
  let contentType: string
  let body: string

  beforeEach(async () => {
    server = createServer((req, res) => {
      res.setHeader('content-type', contentType)
      res.end(body)
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    ctx = new Context() as Context.Inject<'std:http'>
    await ctx.use(Http)
  })

  afterEach(async () => {
    await ctx.fiber.dispose()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })

  it.each(['application/json', 'Application/JSON', 'APPLICATION/JSON; charset=utf-8'])('decodes %s as JSON', async (type) => {
    contentType = type
    body = '{"ok":true}'

    expect(await ctx.std.http.get(url)).to.deep.equal({ ok: true })
  })

  it.each(['text/plain', 'Text/Plain; charset=utf-8', 'TEXT/HTML'])('decodes %s as text', async (type) => {
    contentType = type
    body = 'hello'

    expect(await ctx.std.http.get(url)).to.equal('hello')
  })

  it('leaves the original header and body available to explicit decoders', async () => {
    contentType = 'Application/JSON; charset=UTF-8'
    body = 'not JSON'

    expect(await ctx.std.http.get(url, { responseType: 'text' })).to.equal(body)
    const type = await ctx.std.http.get(url, {
      responseType: response => response.headers.get('content-type'),
    })
    expect(type).to.equal(contentType)
  })

  it('continues to return binary media types as an ArrayBuffer', async () => {
    contentType = 'APPLICATION/OCTET-STREAM'
    body = 'binary'

    const result = await ctx.std.http.get(url)
    expect(result).to.be.instanceOf(ArrayBuffer)
    expect(new TextDecoder().decode(result)).to.equal(body)
  })
})
