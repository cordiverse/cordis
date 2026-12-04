import { Context } from 'cordis'

declare module 'cordis' {
  interface Events {
    'test/commit'(tag: string, value: number): void
  }
}

export const name = 'commit-component'

/** Writes a new `value` back to its own declaration on `test/commit`. */
export function apply(ctx: Context, config: any) {
  ctx.on('test/config', (tag: string) => tag === config.tag ? config : undefined)
  ctx.on('test/commit', (tag: string, value: number) => {
    if (tag === config.tag) ctx.fiber.update({ ...config, value })
  })
}
