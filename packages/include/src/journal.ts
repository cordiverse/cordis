import { deepEqual, Dict } from 'cosmokit'
import { isRawValue, SpecConfig } from '@cordisjs/spec'

/** The name of the component by which an entry is a group. */
export const GROUP_NAME = '@cordisjs/group'

/** The members of a group entry, or `undefined` for any other entry. */
export function members(options: SpecConfig): SpecConfig[] | undefined {
  if (options?.name !== GROUP_NAME) return
  const config = options.config
  if (isRawValue(config) && Array.isArray(config.__rawValue)) return config.__rawValue
}

/** One change that has not reached the file yet, keyed by entry id. */
export type JournalRecord = JournalRecord.Remove | JournalRecord.Upsert

export namespace JournalRecord {
  export interface Remove {
    kind: 'remove'
  }

  export interface Upsert {
    kind: 'upsert'
    /** The entry was created at runtime and is not in the file yet. */
    created: boolean
    /** The group to place the entry in (`null` for the root list), or `undefined` when it stays in place. */
    parent: string | null | undefined
    /** The index within `parent`, used on creation and transfer. */
    position: number
    /** The changed keys; a key whose value is `undefined` is deleted. */
    changes: Dict
  }
}

export type Journal = Map<string, JournalRecord>

/** The changed keys of `options` relative to `legacy`, without `id`. */
export function diffOptions(legacy: SpecConfig, options: SpecConfig) {
  const changes: Dict = {}
  for (const key of new Set([...Object.keys(legacy), ...Object.keys(options)])) {
    if (key === 'id') continue
    if (deepEqual(legacy[key], options[key])) continue
    changes[key] = options[key]
  }
  return changes
}

/** Fold a later record into an earlier one for the same entry. */
export function mergeRecords(older: JournalRecord | undefined, newer: JournalRecord): JournalRecord | undefined {
  if (!older) return newer
  if (newer.kind === 'remove') {
    // an entry created and removed before ever being written leaves no trace
    return older.kind === 'upsert' && older.created ? undefined : newer
  }
  if (older.kind === 'remove') {
    return { ...newer, created: false }
  }
  const relocated = newer.parent !== undefined
  return {
    kind: 'upsert',
    created: older.created,
    parent: relocated ? newer.parent : older.parent,
    position: relocated ? newer.position : older.position,
    changes: { ...older.changes, ...newer.changes },
  }
}

export function merge(journal: Journal, id: string, record: JournalRecord) {
  const merged = mergeRecords(journal.get(id), record)
  if (merged) {
    journal.set(id, merged)
  } else {
    journal.delete(id)
  }
}

export interface FlatEntry {
  /** The id of the parent group, or `null` for the root list. */
  parent: string | null
  position: number
  options: SpecConfig
  /** The list that holds the entry. */
  list: SpecConfig[]
}

/** Index every entry, members included, by id. */
export function flatten(data: SpecConfig[], parent: string | null = null, result = new Map<string, FlatEntry>()) {
  data.forEach((options, position) => {
    if (options?.id) result.set(options.id, { parent, position, options, list: data })
    const list = members(options)
    if (list) flatten(list, options.id ?? null, result)
  })
  return result
}

/** The index path of an entry in a list, entering group entries only. */
export function findEntry(list: SpecConfig[], id: string): PropertyKey[] | undefined {
  for (const [index, options] of list.entries()) {
    if (options?.id === id) return [index]
    const children = members(options)
    if (!children) continue
    const path = findEntry(children, id)
    if (path) return [index, 'config', ...path]
  }
}

export function applyChanges(options: SpecConfig, changes: Dict, filter?: (key: string) => boolean) {
  for (const [key, value] of Object.entries(changes)) {
    if (filter && !filter(key)) continue
    if (value === undefined) {
      delete options[key]
    } else {
      // the journal keeps its own copy, apart from every tree it is applied to
      options[key] = structuredClone(value)
    }
  }
}

export function detach(data: SpecConfig[], id: string) {
  const flat = flatten(data).get(id)
  if (!flat) return
  flat.list.splice(flat.list.indexOf(flat.options), 1)
  return flat.options
}

/**
 * Insert `options` under `parent` (a group id, or `null` for the root list)
 * at `position`, clamped to the length of the list. Returns `false` when
 * `parent` does not exist or is not a group.
 */
export function place(data: SpecConfig[], options: SpecConfig, parent: string | null, position: number) {
  let list: SpecConfig[] | undefined = data
  if (parent !== null) {
    const group = flatten(data).get(parent)
    list = group && members(group.options)
    if (!list) return false
  }
  list.splice(Math.min(position, list.length), 0, options)
  return true
}

/**
 * Overlay a journal onto `data` in place. `filter(id, key)` restricts which
 * changes apply; `key` is `null` when asking about the entry as a whole
 * (creation, removal, transfer).
 */
export function applyJournal(
  data: SpecConfig[],
  journal: Journal,
  filter: (id: string, key: string | null) => boolean = () => true,
  warn: (format: string, ...args: any[]) => void = () => {},
) {
  // Most journals update existing entries without moving them; index once and
  // rebuild after structural changes instead of flattening per record.
  let index: Map<string, FlatEntry> | null = flatten(data)
  for (const [id, record] of journal) {
    if (!filter(id, null)) continue
    if (record.kind === 'remove') {
      detach(data, id)
      index = null
      continue
    }
    const flat = (index ??= flatten(data)).get(id)
    if (!flat) {
      const options = { id } as SpecConfig
      applyChanges(options, record.changes, key => filter(id, key))
      const parent = record.parent ?? null
      if (!place(data, options, parent, record.position)) {
        warn('cannot place entry %C: group %C not found', id, parent)
      }
      index = null
      continue
    }
    applyChanges(flat.options, record.changes, key => filter(id, key))
    if (record.parent !== undefined && flat.parent !== record.parent) {
      detach(data, id)
      if (!place(data, flat.options, record.parent, record.position)) {
        warn('cannot transfer entry %C: group %C not found', id, record.parent)
        place(data, flat.options, flat.parent, flat.position)
      }
      index = null
    }
  }
  return data
}

export interface Conflict {
  id: string
  reason: string
}

/**
 * Three-way reconciliation of a journal against a new file state. The file
 * wins every conflict: conflicting keys are dropped from the journal so that
 * the tree follows the file, and each drop is reported.
 *
 * `fileOwned(id, key)` scopes the check to what the file can actually express
 * (patch-owned keys and patch-inserted entries live elsewhere).
 */
export function reconcile(
  journal: Journal,
  base: Map<string, FlatEntry>,
  theirs: Map<string, FlatEntry>,
  fileOwned: (id: string, key: string | null) => boolean,
) {
  const conflicts: Conflict[] = []
  for (const [id, record] of journal) {
    if (!fileOwned(id, null)) continue
    const b = base.get(id)
    const t = theirs.get(id)
    if (record.kind === 'remove') {
      if (!t) {
        journal.delete(id)
      } else if (!b || !deepEqual(t.options, b.options)) {
        conflicts.push({ id, reason: b ? 'modified in file, removed at runtime' : 'added in file, removed at runtime' })
        journal.delete(id)
      }
      continue
    }
    if (!t) {
      if (b) {
        conflicts.push({ id, reason: 'removed in file, modified at runtime' })
        journal.delete(id)
      }
      // else: created at runtime, nothing in the file to conflict with
      continue
    }
    if (record.created) record.created = false
    for (const key of Object.keys(record.changes)) {
      if (!fileOwned(id, key)) continue
      const bv = b?.options[key]
      const tv = t.options[key]
      if (deepEqual(bv, tv) || deepEqual(tv, record.changes[key])) continue
      conflicts.push({ id, reason: `key "${key}" modified both in file and at runtime` })
      delete record.changes[key]
    }
    if (record.parent !== undefined && b && t.parent !== b.parent && t.parent !== record.parent) {
      conflicts.push({ id, reason: 'transferred both in file and at runtime' })
      record.parent = undefined
    }
    const transferred = record.parent !== undefined && record.parent !== t.parent
    if (!Object.keys(record.changes).length && !transferred) {
      journal.delete(id)
    }
  }
  return conflicts
}
