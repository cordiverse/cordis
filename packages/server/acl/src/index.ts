import { defineComponent } from 'cordis'
import type {} from '@cordisjs/logger'
import type {} from '@cordisjs/server'
import z from 'schemastery'

declare module '@cordisjs/server' {
  namespace Route {
    interface Options {
      /** Override allowed `Host` header values for this route (`true` allows any, `false` allows loopback only, array allows loopback plus listed hosts/domain suffixes). */
      allowedHosts?: boolean | string[]
    }
  }
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

function stripPort(host: string): string {
  host = host.toLowerCase()
  if (host.startsWith('[')) {
    const end = host.indexOf(']')
    return end >= 0 ? host.slice(0, end + 1) : host
  }
  const i = host.indexOf(':')
  return i >= 0 ? host.slice(0, i) : host
}

function matchHost(pattern: string, host: string): boolean {
  pattern = pattern.toLowerCase()
  if (pattern.startsWith('.')) {
    return host === pattern.slice(1) || host.endsWith(pattern)
  }
  return pattern === host
}

function isAllowed(allowed: boolean | string[] | undefined, hostHeader: string | null | undefined): boolean {
  if (allowed === undefined || allowed === true) return true
  const host = stripPort(hostHeader ?? '')
  if (LOOPBACK_HOSTS.has(host)) return true
  if (allowed === false) return false
  return allowed.some((p) => matchHost(p, host))
}

namespace Acl {
  export interface Config {
    /** Default allowed `Host` header values across routes (`true` allows any, `false` allows loopback only, array allows loopback plus listed hosts/domain suffixes). */
    allowedHosts?: boolean | string[]
  }
}

const Config: z<Acl.Config> = z.object({
  allowedHosts: z.union([
    z.boolean(),
    z.array(String),
  ]).description('The hosts allowed to access the routes. `true` allows any host, and `false` allows the loopback hosts only. A list allows the loopback hosts and the listed ones, where an entry such as `.example.com` matches the domain and its subdomains. The `allowedHosts` option of a route overrides it.'),
})

/** Enforce `Host` header access control lists on `std:server` routes. */
const Acl = defineComponent({
  name: 'server:acl',
  inject: ['std:server'],
  Config,
  apply(ctx, config: Acl.Config) {
    ctx.on('server/route-check', (req, route) => {
      const allowed = route.options.allowedHosts ?? config.allowedHosts
      const host = req.headers.get('host')
      if (!isAllowed(allowed, host)) {
        ctx.get('std:logger')?.debug('skip %s (host=%s)', req.url, host)
        return true
      }
    })
  },
})

export default Acl
