import { Context } from 'cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import Http from '../src/index.ts'

describe('HTTP header inheritance', () => {
  let ctx: Context.Inject<'std:http'>
  let server: Server
  let url: string

  beforeEach(async () => {
    server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(req.headers))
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

  it('keeps default headers when a request adds another header', async () => {
    const http = ctx.std.http.extend({ headers: { Authorization: 'Bearer inherited', 'X-Default': 'default' } })

    const headers = await http.get(url, { headers: { 'X-Request': 'request' } })

    expect(headers.authorization).to.equal('Bearer inherited')
    expect(headers['x-default']).to.equal('default')
    expect(headers['x-request']).to.equal('request')
  })

  it('overrides an inherited header case-insensitively in an extended client', async () => {
    const http = ctx.std.http.extend({ headers: { Authorization: 'Bearer inherited', 'X-Default': 'default' } })
    const child = http.extend({ headers: { authorization: 'Bearer child' } })

    expect((await child.get(url)).authorization).to.equal('Bearer child')
    expect((await http.get(url)).authorization).to.equal('Bearer inherited')
  })

  it('replaces a default header per request without losing other defaults', async () => {
    const http = ctx.std.http.extend({ headers: { Authorization: 'Bearer inherited', 'X-Default': 'default' } })

    const headers = await http.get(url, { headers: { authorization: 'Bearer request' } })

    expect(headers.authorization).to.equal('Bearer request')
    expect(headers['x-default']).to.equal('default')
    expect((await http.get(url)).authorization).to.equal('Bearer inherited')
  })

  it.each([
    { headers: new Headers({ authorization: 'Bearer request', 'X-Request': 'request' }) },
    { headers: [['authorization', 'Bearer request'], ['X-Request', 'request']] },
  ])('merges a Fetch-compatible header input without dropping entries: %j', async ({ headers }) => {
    const http = ctx.std.http.extend({ headers: { Authorization: 'Bearer inherited', 'X-Default': 'default' } })

    const result = await http.get(url, { headers })

    expect(result.authorization).to.equal('Bearer request')
    expect(result['x-default']).to.equal('default')
    expect(result['x-request']).to.equal('request')
  })
})
