import { Dict } from 'cosmokit'
import { isRawValue, SpecConfig } from '@cordisjs/spec'
import { applyChanges, detach, flatten, Journal, members } from './journal.ts'

export interface PatchOptions {
  /** The id of the target entry. */
  id?: string
  /** Entries appended to the members of the target group, or to the root list without `id`. */
  insert?: SpecConfig[]
  /** The patch is skipped unless the target has this name; it does not override `name`. */
  name?: string
  /** Every other key overrides the key of the target. */
  [key: string]: any
}

export type Warn = (format: string, ...args: any[]) => void

/**
 * Who supplies an entry, or one key of it, in the patched tree: the file, a
 * patch that overrides that key, or the patch the entry is written in.
 */
export type EntryOwner = EntryOwner.File | EntryOwner.Patch | EntryOwner.Embedded

export namespace EntryOwner {
  export interface File {
    type: 'file'
  }

  export interface Patch {
    type: 'patch'
    /** Index into the patch list. */
    index: number
  }

  /** An entry written in `patches[index][key]`. */
  export interface Embedded {
    type: 'embedded'
    /** Index into the patch list. */
    index: number
    key: 'insert' | 'config'
  }
}

const FILE: EntryOwner.File = { type: 'file' }

/** The entries written in `patches[index][key]`. */
export function embeddedList(patches: PatchOptions[], owner: EntryOwner.Embedded): SpecConfig[] | undefined {
  const value = patches[owner.index]?.[owner.key]
  const list = owner.key === 'config' ? isRawValue(value) ? value.__rawValue : undefined : value
  return Array.isArray(list) ? list : undefined
}

/** Where every entry and key of a patched tree comes from. */
export class PatchIndex {
  constructor(
    private owners: Map<string, EntryOwner.File | EntryOwner.Embedded>,
    private keys: Map<string, Map<string, number>>,
  ) {}

  /** Owner of the entry as a whole. */
  entry(id: string | null) {
    if (id === null) return FILE
    return this.owners.get(id) ?? FILE
  }

  /** Owner of one key of an entry. */
  key(id: string, key: string): EntryOwner {
    const index = this.keys.get(id)?.get(key)
    return index === undefined ? this.entry(id) : { type: 'patch', index }
  }

  fileOwned(id: string, key: string | null) {
    return (key === null ? this.entry(id) : this.key(id, key)).type === 'file'
  }
}

export interface PatchResult {
  data: SpecConfig[]
  index: PatchIndex
}

/**
 * Overlay `patches` onto a fresh clone of `data`. Entry lists from patches
 * are cloned too, so the tree owns every entry it mounts. The index is built
 * in the same pass, so a patch that does not apply owns nothing.
 */
export function applyPatches(data: SpecConfig[], patches: PatchOptions[], warn: Warn = () => {}): PatchResult {
  data = structuredClone(data)
  const entries = new Map<string, SpecConfig>()
  const owners = new Map<string, EntryOwner.File | EntryOwner.Embedded>()
  const keys = new Map<string, Map<string, number>>()

  const mount = (list: SpecConfig[], owner: EntryOwner.File | EntryOwner.Embedded) => {
    for (const options of list) {
      if (options?.id) {
        entries.set(options.id, options)
        owners.set(options.id, owner)
        // earlier overrides were aimed at the entry this one replaces
        keys.delete(options.id)
      }
      const children = members(options)
      if (children) mount(children, owner)
    }
  }

  const unmount = (list: SpecConfig[]) => {
    for (const options of list) {
      if (options?.id) {
        entries.delete(options.id)
        owners.delete(options.id)
        keys.delete(options.id)
      }
      const children = members(options)
      if (children) unmount(children)
    }
  }

  mount(data, FILE)

  patches.forEach((patch, index) => {
    const { id, insert, name, ...overrides } = patch
    const target = id ? entries.get(id) : undefined

    if (insert) {
      if (id && !target) return warn('patch insert: entry %C not found', id)
      const list = target ? members(target) : data
      if (!list) return warn('patch insert: entry %C is not a group', id)
      const clone = structuredClone(insert)
      list.push(...clone)
      mount(clone, { type: 'embedded', index, key: 'insert' })
      return
    }

    if (!id) return warn('patch: id is required for non-insert patches')
    if (!target) return warn('patch: entry %C not found', id)
    if (name !== undefined && name !== target.name) {
      return warn('patch: name mismatch for %C (expected %C, got %C), skipping', id, target.name, name)
    }

    // the members of a group config the patch replaces go away with it
    const replaced = 'config' in overrides ? members(target) : undefined
    if (replaced) unmount(replaced)

    const overridden = keys.get(id) ?? new Map<string, number>()
    keys.set(id, overridden)
    for (const [key, value] of Object.entries(overrides)) {
      (target as Dict)[key] = value
      overridden.set(key, index)
    }

    // members of a group config the patch supplies can be patched in turn
    const supplied = 'config' in overrides ? members(target) : undefined
    if (supplied) {
      const clone = structuredClone(supplied)
      target.config = { __rawValue: clone }
      mount(clone, { type: 'embedded', index, key: 'config' })
    }
  })

  return { data, index: new PatchIndex(owners, keys) }
}

/**
 * Route a journal to its owners: file-owned changes are applied to `data`,
 * patch-owned ones to `patches`. Both are mutated in place, so pass clones.
 * Returns whether any patch changed.
 */
export function routeJournal(journal: Journal, data: SpecConfig[], patches: PatchOptions[], warn: Warn) {
  let { data: tree, index } = applyPatches(data, patches)
  let patched = false

  // entries that are transferred, created or removed change the owners of later records
  const reindex = () => {
    ({ data: tree, index } = applyPatches(data, patches))
  }

  // the list an entry is written in, and the group its top level belongs to
  const container = (owner: EntryOwner.File | EntryOwner.Embedded) => {
    if (owner.type === 'file') return { list: data, parent: null }
    return { list: embeddedList(patches, owner) ?? [], parent: patches[owner.index].id ?? null }
  }

  // the list holding the members of a group, when a patch supplies them
  const children = (parent: string) => {
    const owner = index.key(parent, 'config')
    if (owner.type === 'file') return
    if (owner.type === 'patch') {
      const config = patches[owner.index].config
      return isRawValue(config) && Array.isArray(config.__rawValue) ? config.__rawValue as SpecConfig[] : undefined
    }
    const found = flatten(container(owner).list).get(parent)
    return found && members(found.options)
  }

  // the list to place an entry in under `parent`, and whether it belongs to a patch
  const destination = (parent: string | null) => {
    if (parent === null) return { list: data, embedded: false }
    // as in `applyJournal()`, the parent is a group of the patched tree
    if (!members(flatten(tree).get(parent)?.options as SpecConfig)) return
    const list = children(parent)
    if (list) return { list, embedded: true }
    const found = flatten(data).get(parent)
    const own = found && members(found.options)
    return own && { list: own, embedded: false }
  }

  const insert = (target: { list: SpecConfig[]; embedded: boolean }, options: SpecConfig, position: number) => {
    target.list.splice(Math.min(position, target.list.length), 0, options)
    patched ||= target.embedded
  }

  // apply the changes of a record to the entry and to the patches that own its keys
  const applyRecord = (options: SpecConfig, id: string, changes: Dict) => {
    const patchChanges: Dict<Dict> = {}
    applyChanges(options, changes, (key) => {
      const keyOwner = index.key(id, key)
      if (keyOwner.type !== 'patch') return true
      ;(patchChanges[keyOwner.index] ??= {})[key] = changes[key]
      return false
    })
    for (const [i, changes] of Object.entries(patchChanges)) {
      applyChanges(patches[i as any] as any, changes)
      patched = true
    }
  }

  for (const [id, record] of journal) {
    const owner = index.entry(id)
    const { list, parent: base } = container(owner)
    const embedded = owner.type === 'embedded'

    if (record.kind === 'remove') {
      const removed = detach(list, id)
      patched ||= embedded
      // Without patches, a leaf entry owns no keys and has no descendants,
      // so removing it cannot change how later records resolve ownership.
      if (patches.length || !removed || members(removed)) reindex()
      continue
    }

    const current = flatten(list).get(id)
    if (!current) {
      const options = { id } as SpecConfig
      applyChanges(options, record.changes)
      const target = destination(record.parent ?? null)
      if (target) {
        insert(target, options, record.position)
      } else {
        warn('cannot place entry %C: group %C not found', id, record.parent ?? null)
      }
      if (patches.length || (target && members(options))) reindex()
      continue
    }

    applyRecord(current.options, id, record.changes)
    patched ||= embedded

    // an entry at the top of a patch list belongs to the group the patch targets
    if (record.parent !== undefined && (current.parent ?? base) !== record.parent) {
      const target = destination(record.parent)
      if (!target) {
        // as in `applyJournal()`, the entry stays where it is
        warn('cannot transfer entry %C: group %C not found', id, record.parent)
        continue
      }
      detach(list, id)
      insert(target, current.options, record.position)
      if (patches.length || members(current.options)) reindex()
    }
  }

  return patched
}
