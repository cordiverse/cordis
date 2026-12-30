import { Context } from 'cordis'
import spec from '@cordisjs/spec'

export const name = 'spec-component'
export const inject = ['std:fs']

/** Declares a component of its own, outside of any file. */
export function apply(ctx: Context) {
  ctx.isolate('spec').use(spec, { id: 'p', name: './schema-component', config: { port: '80' } })
  ctx.isolate('spec').use(spec, { id: 'q', name: './commit-component', config: { tag: 'q', value: 1 } })
}
