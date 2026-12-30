import { Context } from 'cordis'

export const name = 'commit-component'

/** Writes a new `value` back to its own declaration on `test/commit`. */
export function apply(ctx: Context, config: any) {
  ctx.get('events')!.on('test/config', (tag: string) => tag === config.tag ? config : undefined)
  ctx.get('events')!.on('test/commit', (tag: string, value: number) => {
    if (tag === config.tag) ctx.fiber.update({ ...config, value })
  })
}
