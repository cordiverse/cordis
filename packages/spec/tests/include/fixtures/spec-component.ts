import { Context } from 'cordis'
import spec from '../../../src/index.ts'

export const name = 'spec-component'
export const inject = ['std:fs']

/** Declares a component of its own, outside of any file. */
export function apply(ctx: Context) {
  ctx.plugin(spec, { id: 'p', name: './schema-component', config: { port: '80' } })
  ctx.plugin(spec, { id: 'q', name: './commit-component', config: { tag: 'q', value: 1 } })
}
