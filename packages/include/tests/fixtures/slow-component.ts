import { Context } from 'cordis'

declare global {
  /** Settle the pending unloading of `slow-component`. */
  // eslint-disable-next-line no-var
  var releaseSlowComponent: (() => void) | undefined
}

export const name = 'slow-component'

export const apply = (ctx: Context) => {
  ctx.effect(() => () => new Promise<void>((resolve) => {
    globalThis.releaseSlowComponent = resolve
  }))
}
