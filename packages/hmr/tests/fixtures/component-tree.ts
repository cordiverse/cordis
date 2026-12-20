import { Context } from 'cordis'
import Group from '@cordisjs/group'
import { version } from './tree-dep.ts'

declare module 'cordis' {
  interface Events {
    'hmr-test/get-tree'(): string
  }
}

// Counters must survive module reloads, so they live on `globalThis`.
const stats: any = ((globalThis as any).__hmrTest ??= {})

export const name = 'component-tree'

/**
 * A minimal nested group host: its fiber owns a subtree of specs, so those
 * specs are fiber descendants of this component and rebuilding it rebuilds
 * all of them.
 *
 * The subtree hangs off an extra plain fiber, so the nested spec is two
 * levels down and its direct parent is never itself reloaded — the same shape
 * as a real group entry, whose component lives outside the watched tree and
 * is therefore excluded from reloads. This is what distinguishes an ancestor
 * walk from a parent-only check.
 */
export async function apply(ctx: Context) {
  ctx.on('hmr-test/get-tree', () => version)
  await ctx.use(async (ctx: Context) => {
    const group = await ctx.use(Group, [{
      id: 'nested',
      name: './component-nested',
    }])
    await group!.settle()
  })

  // Optional stall, used by a test to keep this fiber initializing while a
  // second HMR batch arrives: `_setEpoch()` bails out while `inertia` is
  // pending, so this fiber's unload — and with it the disposal of the
  // intermediate fiber below — is deferred until the stall ends.
  if (stats.stallTreeInit) {
    await new Promise(resolve => setTimeout(resolve, stats.stallTreeInit))
  }
}
