import { Context, Fiber } from 'cordis'
import type { StandardSchemaV1 } from '@standard-schema/spec'
import { deepEqual } from 'cosmokit'
import { isRawValue, Spec, SpecConfig, validateSpecConfig } from '@cordisjs/spec'

const kGroup = Symbol.for('cordis.group')

declare module 'cordis' {
  interface Context {
    /** @internal */
    [kGroup]?: Group
  }
}

function validateGroupConfig(value: unknown): StandardSchemaV1.Issue[] {
  if (!Array.isArray(value)) return [{ message: 'group config must be an array', path: [] }]
  const issues: StandardSchemaV1.Issue[] = []
  const counts = new Map<unknown, number>()
  for (const decl of value) counts.set(decl?.id, (counts.get(decl?.id) ?? 0) + 1)
  // indexed, so that the holes of a sparse array are reported
  for (let index = 0; index < value.length; index++) {
    const decl = value[index]
    for (const { message, path } of validateSpecConfig(decl)) {
      issues.push({ message, path: [index, ...path ?? []] })
    }
    if (!decl || typeof decl !== 'object') continue
    if (decl.id === undefined || decl.id === null) {
      issues.push({ message: 'id is required', path: [index, 'id'] })
    } else if (typeof decl.id === 'string' && counts.get(decl.id)! > 1) {
      issues.push({ message: `duplicate id ${decl.id}`, path: [index, 'id'] })
    }
  }
  return issues
}

/**
 * Realizes a list of declarations, each by a child spec identified by its `id`,
 * under the spec host provided by the context.
 */
export class Group {
  /** {@link https://standardschema.dev/ | Standard Schema} validator for a group's `SpecConfig[]` declarations. */
  static Config: StandardSchemaV1<SpecConfig[]> = {
    '~standard': {
      version: 1,
      vendor: 'cordis',
      validate(value) {
        const issues = validateGroupConfig(value)
        // Write-back replaces members in place, but never in the input array.
        return issues.length ? { issues } : { value: (value as SpecConfig[]).slice() }
      },
    },
  }

  /** The spec fiber of each child, by `id`. */
  private _children = new Map<string, Fiber>()
  /** The unloading of the spec fibers of the removed children. */
  private _dying = new Set<Promise<unknown>>()
  /** Incremented on every reconciliation and write-back. */
  private _revision = 0

  constructor(
    /** Context associated with this group fiber. */
    protected ctx: Context,
    /** Current child spec declarations managed by this group. */
    protected config: SpecConfig[],
  ) {
    if (!ctx[Spec.hostKey]) throw new TypeError('spec host is not available on the context')
    // on the context of the group fiber, so that `fiber.ctx[kGroup]` reads it
    ctx[kGroup] = this
    // the fiber of a removed child no longer belongs to the group fiber, which waits for it here
    ctx.effect(() => async () => {
      if (ctx[kGroup] === this) delete ctx[kGroup]
      await Promise.allSettled(this._dying)
    }, 'group')
    this.config = []
    ctx.fiber.on('update', (next: SpecConfig[]) => {
      this._update(next)
    })
    this._update(config)
  }

  private _update(next: SpecConfig[]) {
    const prev = new Map(this.config.map(decl => [decl.id!, decl]))
    this.config = next
    this._revision++
    const ids = new Set<string>()
    for (const decl of next) {
      ids.add(decl.id!)
      const fiber = this._children.get(decl.id!)
      if (!fiber) {
        this._create(decl)
      } else if (!deepEqual(prev.get(decl.id!), decl)) {
        fiber.update(decl)
      }
    }
    for (const [id, fiber] of this._children) {
      if (ids.has(id)) continue
      this._children.delete(id)
      fiber.dispose()
      // a repeated `dispose()` returns nothing, while `settle()` waits for the unload in either case
      const task = fiber.then()
      const remove = () => this._dying.delete(task)
      this._dying.add(task)
      task.then(remove, remove)
    }
  }

  private _create(decl: SpecConfig) {
    const group = this
    const id = decl.id!
    this.ctx.isolate('spec').use(Spec, decl, {
      getStack: this.ctx.fiber.options.getStack,
      create() {
        group._children.set(id, this)
      },
      commit(next: SpecConfig) {
        // a child that has been removed or replaced is not written back
        if (group._children.get(id) !== this) return
        // the declaration, applied by `_update()`
        const index = group.config.findIndex(item => item.id === id)
        if (index < 0 || group.config[index] === next) return
        group.config[index] = next
        group._revision++
        const fiber = group.ctx.fiber
        const raw = fiber.config
        // Interpolation preserves array positions. Keep other members' unevaluated expressions.
        if (Array.isArray(raw)) fiber.config = raw.with(index, next)
        else if (isRawValue(raw)) fiber.config = { __rawValue: group.config.slice() }
        else fiber.config = group.config.slice()
      },
    })
  }

  /**
   * Wait until the group has realized its current declarations and every child has settled.
   * Rejects with an `AggregateError` of the failures of the children.
   */
  async settle(): Promise<void> {
    while (true) {
      const fiber = this.ctx.fiber
      if (fiber.inertia) {
        await fiber.inertia
        continue
      }
      if (this._dying.size) {
        await Promise.allSettled(this._dying)
        continue
      }
      const revision = this._revision
      const children = [...this._children.values()]
      const results = await Promise.allSettled(children)
      // the group changed while waiting
      if (fiber.inertia || this._revision !== revision) continue
      const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
      if (errors.length) throw new AggregateError(errors, `${errors.length} of ${children.length} specs failed`)
      return
    }
  }
}

export default Group
