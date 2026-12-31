import { expect, describe, it, afterEach } from 'vitest'
import { AccessMode, FsError, WriteOptions } from '@cordisjs/fs'
import MemoryFs from '@cordisjs/fs-memory'
import type { PatchOptions } from '../src/index.ts'
import { component, dump, GatedFs, group, harness, holdRenames, include, settleEntry } from './utils.ts'

/** The locations whose writes are denied, as for a file without write permission. */
const readonly = new Set<string>()

class ReadOnlyFs extends MemoryFs {
  async access(url: URL, mode: AccessMode) {
    if (readonly.has(url.href)) throw new FsError('PermissionDenied', url, `permission denied: ${url.href}`)
    return super.access(url, mode)
  }

  async write(url: URL, body: ReadableStream<Uint8Array>, options: WriteOptions) {
    if (readonly.has(url.href)) throw new FsError('PermissionDenied', url, `permission denied: ${url.href}`)
    return super.write(url, body, options)
  }
}

const raw = (value: any) => ({ __rawValue: value })

describe('Include sync', () => {
  const { setup } = harness()

  afterEach(() => readonly.clear())

  /** An outer file with one nested include `inc` over `inner`. */
  async function nest(name: string, inner: string, innerText: string, patches: PatchOptions[], Provider?: typeof MemoryFs) {
    const app = await setup(name, [include('inc', `./${inner}`, patches)], {}, { files: { [inner]: innerText }, Provider })
    const inc = () => app.nested('inc')
    const settle = async () => {
      await inc().refresh()
      await app.settle()
    }
    return { ...app, inc, settle }
  }

  it('coalesces consecutive writes into the latest state', async () => {
    const app = await setup('tmp-sync-coalesce.yml', [component('a', 1)])

    for (const value of [2, 3, 4]) {
      app.update('a', { config: { tag: 'a', value } })
    }
    await app.settle()

    expect(app.config('a').value).toBe(4)
    expect((await app.read())[0].config.value).toBe(4)
    expect(app.logs('error')).toEqual([])
  }, 10000)

  it('keeps file and tree consistent when a refresh lands inside a write', async () => {
    const app = await setup('tmp-sync-window.yml', [component('a', 1)])

    app.update('a', { config: { tag: 'a', value: 2 } })
    await app.include().refresh()
    await app.settle()

    expect(app.config('a').value).toBe(2)
    expect((await app.read())[0].config.value).toBe(2)
  }, 10000)

  it('does not write back when the file removes an entry', async () => {
    const before = '# keep me\n' + dump([component('a', 1), component('b', 1)])
    const app = await setup('tmp-sync-remove.yml', before)
    expect(app.config('b')).toBeTruthy()

    const after = '# keep me\n' + dump([component('a', 1)])
    await app.write(after)
    await app.settle()

    expect(app.config('b')).toBeUndefined()
    expect(await app.text()).toBe(after)
    expect(app.logs('error')).toEqual([])
  }, 10000)

  it('does not write back when the file disables an entry', async () => {
    const app = await setup('tmp-sync-disable.yml', '# keep me\n' + dump([component('a', 1)]))

    const after = '# keep me\n' + dump([component('a', 1, { disabled: true })])
    await app.write(after)
    await app.settle()

    expect(app.config('a')).toBeUndefined()
    expect(await app.text()).toBe(after)
  }, 10000)

  it('merges a file edit and a runtime edit on different entries', async () => {
    const app = await setup('tmp-sync-merge.yml', [component('a', 1), component('b', 1)])

    // the file changes under us without any watcher telling us
    await app.write(dump([component('a', 1), component('b', 2)]))
    app.update('a', { config: { tag: 'a', value: 2 } })
    await app.settle()

    expect(app.config('a').value).toBe(2)
    expect(app.config('b').value).toBe(2)
    const [a, b] = await app.read()
    expect(a.config.value).toBe(2)
    expect(b.config.value).toBe(2)
    expect(app.logs('error')).toEqual([])
  }, 10000)

  // The webui saves entry A while the editor saves entry B and the watcher
  // fires: whichever side gets to the include first, both edits survive.
  for (const order of ['refresh first', 'update first'] as const) {
    it(`merges a watcher-driven file edit racing a runtime edit (${order})`, async () => {
      const app = await setup(`tmp-sync-race-${order.replace(' ', '-')}.yml`, [component('a', 1), component('b', 1)])

      await app.write(dump([component('a', 1), component('b', 2)]))
      const tasks: Promise<unknown>[] = []
      if (order === 'refresh first') tasks.push(app.include().refresh())
      app.update('a', { config: { tag: 'a', value: 2 } })
      if (order === 'update first') tasks.push(app.include().refresh())
      await Promise.all(tasks)
      await app.settle()

      expect(app.config('a').value).toBe(2)
      expect(app.config('b').value).toBe(2)
      const [a, b] = await app.read()
      expect(a.config.value).toBe(2)
      expect(b.config.value).toBe(2)
      expect(app.logs('error')).toEqual([])
    }, 10000)
  }

  it('lets the file win a conflict on the same entry and reports it', async () => {
    const app = await setup('tmp-sync-conflict.yml', [component('a', 1)])

    await app.write(dump([component('a', 3)]))
    app.update('a', { config: { tag: 'a', value: 2 } })
    await app.settle()

    expect(app.config('a').value).toBe(3)
    expect((await app.read())[0].config.value).toBe(3)
    const errors = app.logs('error')
    expect(errors).toHaveLength(1)
    expect(errors[0]).toMatch(/conflict/)
    expect(errors[0]).toMatch(/config/)
  }, 10000)

  it('combines a transfer in the file with an edit at runtime', async () => {
    const app = await setup('tmp-sync-transfer.yml', [component('a', 1), group('g', [])])

    await app.write(dump([group('g', [component('a', 1)])]))
    app.update('a', { config: { tag: 'a', value: 2 } })
    await app.settle()

    const include = app.include()
    expect(include.resolve('a')!.ctx.fiber.parent.fiber).toBe(include.resolve('g')!['_innerFiber'])
    expect(app.config('a').value).toBe(2)
    expect(await app.read()).toEqual([group('g', [component('a', 2)])])
    expect(app.logs('error')).toEqual([])
  }, 10000)

  it('never writes over a file it cannot parse', async () => {
    const app = await setup('tmp-sync-broken.yml', [component('a', 1)])

    await app.write('- {\n')
    app.update('a', { config: { tag: 'a', value: 2 } })
    await app.include().refresh()
    expect(app.logs('warn').some(line => line.includes('failed to parse'))).toBe(true)
    expect(await app.text()).toBe('- {\n')
    expect(app.config('a').value).toBe(2)

    // once the file is valid again the pending change goes out with the merge
    await app.write(dump([component('a', 1), component('b', 1)]))
    await app.settle()
    const [a, b] = await app.read()
    expect(a.config.value).toBe(2)
    expect(b.config.value).toBe(1)
    expect(app.config('b').value).toBe(1)
  }, 10000)

  it('routes changes to patch-owned keys into the outer declaration', async () => {
    const inner = 'tmp-sync-inner-patch.yml'
    const innerText = dump([component('a', 1)])
    const app = await nest('tmp-sync-outer-patch.yml', inner, innerText, [{ id: 'a', disabled: true }])
    expect(app.config('a')).toBeUndefined()

    app.inc().update('a', { disabled: false })
    await app.settle()

    expect(app.config('a').value).toBe(1)
    expect(await app.text(inner)).toBe(innerText)
    const [entry] = await app.read()
    expect(entry.config.patches).toEqual(raw([{ id: 'a', disabled: false }]))
    expect(app.logs('error')).toEqual([])
  }, 10000)

  describe('entries inserted and overridden by patches', () => {
    const config = (value: number) => ({ tag: 'x', value })
    const scenarios: { name: string; patches: PatchOptions[]; expected: PatchOptions[]; initial: number }[] = [
      {
        name: 'last override',
        patches: [{ insert: [component('x', 1)] }, { id: 'x', config: config(2) }],
        expected: [{ insert: [component('x', 1, { disabled: false })] }, { id: 'x', config: config(3) }],
        initial: 2,
      },
      {
        name: 'multiple overrides',
        patches: [{ insert: [component('x', 1)] }, { id: 'x', config: config(0) }, { id: 'x', config: config(2) }],
        expected: [{ insert: [component('x', 1, { disabled: false })] }, { id: 'x', config: config(0) }, { id: 'x', config: config(3) }],
        initial: 2,
      },
      {
        name: 'insertion without overrides',
        patches: [{ insert: [component('x', 1)] }],
        expected: [{ insert: [component('x', 3, { disabled: false })] }],
        initial: 1,
      },
      {
        name: 'skipped override before insertion',
        patches: [{ id: 'x', config: config(2) }, { insert: [component('x', 1)] }],
        expected: [{ id: 'x', config: config(2) }, { insert: [component('x', 3, { disabled: false })] }],
        initial: 1,
      },
      {
        name: 'skipped name mismatch',
        patches: [{ insert: [component('x', 1)] }, { id: 'x', config: config(2) }, { id: 'x', name: 'wrong-component', config: config(9) }],
        expected: [{ insert: [component('x', 1, { disabled: false })] }, { id: 'x', config: config(3) }, { id: 'x', name: 'wrong-component', config: config(9) }],
        initial: 2,
      },
    ]

    for (const scenario of scenarios) {
      it(`persists each key to its effective owner (${scenario.name})`, async () => {
        const inner = 'tmp-owner-inner.yml'
        const innerText = dump([component('a', 1)])
        const app = await nest('tmp-owner-outer.yml', inner, innerText, scenario.patches)
        expect(app.config('x').value).toBe(scenario.initial)

        app.inc().update('x', { config: config(3), disabled: false })
        await app.settle()

        expect(app.config('x').value).toBe(3)
        const [entry] = await app.read()
        expect(entry.config.patches).toEqual(raw(scenario.expected))
        expect(await app.text(inner)).toBe(innerText)
        expect(app.logs('error')).toEqual([])
      }, 10000)
    }
  })

  it('keeps patches accepted during a write that changes patches', async () => {
    const inner = 'tmp-sync-inner-rebase.yml'
    const patch = { id: 'a', config: { tag: 'a', value: 1 } }
    const app = await nest('tmp-sync-outer-rebase.yml', inner, dump([component('a', 0), component('b', 0)]), [patch], GatedFs)
    expect(app.config('a').value).toBe(1)

    const { open, entered } = holdRenames()
    try {
      // `config` goes to the patch and `disabled` to the file, whose write is held
      app.inc().update('a', { config: { tag: 'a', value: 2 }, disabled: false })
      await entered
      // meanwhile the outer declaration adds a patch, which is accepted at once
      app.update('inc', { config: { path: `./${inner}`, patches: raw([patch, { id: 'b', disabled: true }]) } })
      await settleEntry(app.include(), 'inc')
      await settleEntry(app.inc(), 'b')
      expect(app.config('b')).toBeUndefined()
    } finally {
      open()
    }
    await app.settle()

    expect(app.config('a').value).toBe(2)
    expect(app.config('b')).toBeUndefined()
    const [entry] = await app.read()
    expect(entry.config.patches).toEqual(raw([{ id: 'a', config: { tag: 'a', value: 2 } }, { id: 'b', disabled: true }]))
    expect((await app.read(inner))[0].disabled).toBe(false)
  }, 10000)

  it('keeps an entry moved into a patch while newer patches are accepted', async () => {
    const inner = 'tmp-sync-inner-rebase-move.yml'
    const patch = { id: 'g', config: raw([]) }
    const app = await nest('tmp-sync-outer-rebase-move.yml', inner, dump([component('a', 1), group('g', []), component('b', 0)]), [patch], GatedFs)

    const { open, entered } = holdRenames()
    try {
      // the members of `g` come from the patch, so `a` leaves the file for it
      app.inc().update('a', {}, 'g')
      await entered
      app.update('inc', { config: { path: `./${inner}`, patches: raw([patch, { id: 'b', disabled: true }]) } })
      await settleEntry(app.include(), 'inc')
      await settleEntry(app.inc(), 'b')
      expect(app.config('b')).toBeUndefined()
    } finally {
      open()
    }
    await app.settle()

    expect(app.config('a').value).toBe(1)
    expect(app.config('b')).toBeUndefined()
    expect(await app.read(inner)).toEqual([group('g', []), component('b', 0)])
    const [entry] = await app.read()
    expect(entry.config.patches).toEqual(raw([{ id: 'g', config: raw([component('a', 1)]) }, { id: 'b', disabled: true }]))
    expect(app.logs('error')).toEqual([])
  }, 10000)

  it('writes a change whose key the newer patches leave to the file', async () => {
    const inner = 'tmp-sync-inner-rebase-owner.yml'
    const app = await nest('tmp-sync-outer-rebase-owner.yml', inner, dump([component('x', 0)]), [
      { id: 'x', config: { tag: 'x', value: 2 } },
    ], GatedFs)

    const { open, entered } = holdRenames()
    try {
      app.inc().update('x', { config: { tag: 'x', value: 3 }, disabled: false })
      await entered
      // the override goes away while the change to it is written
      app.update('inc', { config: { path: `./${inner}`, patches: raw([]) } })
      await settleEntry(app.include(), 'inc')
      expect(app.inc()['config'].patches).toEqual([])
    } finally {
      open()
    }
    await app.settle()

    expect(app.config('x').value).toBe(3)
    expect(await app.read(inner)).toEqual([component('x', 3, { disabled: false })])
    const [entry] = await app.read()
    expect(entry.config.patches).toEqual(raw([]))
  }, 10000)

  it('routes past a name-mismatched override', async () => {
    const inner = 'tmp-file-owner-inner.yml'
    // `applyPatches` skips this patch, so it owns nothing and the change is the file's
    const patches: PatchOptions[] = [{ id: 'x', name: 'wrong-component', config: { tag: 'x', value: 2 } }]
    const app = await nest('tmp-file-owner-outer.yml', inner, dump([component('x', 1)]), patches)
    expect(app.config('x').value).toBe(1)

    app.inc().update('x', { config: { tag: 'x', value: 3 } })
    await app.settle()

    expect(app.config('x').value).toBe(3)
    const [entry] = await app.read()
    expect(entry.config.patches).toEqual(raw(patches))
    expect(await app.read(inner)).toEqual([component('x', 3)])
    expect(app.logs('error')).toEqual([])
  }, 10000)

  describe('members of a group config replaced by a patch', () => {
    async function start(name: string) {
      const inner = `tmp-sync-inner-${name}.yml`
      const innerText = dump([group('g', [component('hidden', 1)])])
      const app = await nest(`tmp-sync-outer-${name}.yml`, inner, innerText, [{ id: 'g', config: raw([component('a', 1)]) }])
      expect(app.config('a').value).toBe(1)
      expect(app.config('hidden')).toBeUndefined()
      return { ...app, inner, innerText }
    }

    it('routes changes into the patch', async () => {
      const app = await start('group-update')
      app.inc().update('a', { config: { tag: 'a', value: 2 } })
      await app.settle()

      expect(app.config('a').value).toBe(2)
      expect(await app.text(app.inner)).toBe(app.innerText)
      const [entry] = await app.read()
      expect(entry.config.patches).toEqual(raw([{ id: 'g', config: raw([component('a', 2)]) }]))
    }, 10000)

    it('places new entries into the patch', async () => {
      const app = await start('group-create')
      app.inc().create({ id: 'b', name: './config-component', config: { tag: 'b', value: 1 } }, 'g')
      await app.settle()

      expect(app.config('b').value).toBe(1)
      expect(await app.text(app.inner)).toBe(app.innerText)
      const [entry] = await app.read()
      expect(entry.config.patches).toEqual(raw([{ id: 'g', config: raw([component('a', 1), component('b', 1)]) }]))
    }, 10000)

    it('removes entries from the patch', async () => {
      const app = await start('group-remove')
      app.inc().remove('a')
      await app.settle()

      expect(app.config('a')).toBeUndefined()
      expect(await app.text(app.inner)).toBe(app.innerText)
      const [entry] = await app.read()
      expect(entry.config.patches).toEqual(raw([{ id: 'g', config: raw([]) }]))
    }, 10000)
  })

  it('routes an edit to an entry whose group was transferred in the same batch', async () => {
    const inner = 'tmp-sync-inner-batch-transfer.yml'
    const app = await nest('tmp-sync-outer-batch-transfer.yml', inner, dump([group('h', [])]), [
      { insert: [group('g', [component('x', 1)])] },
    ], GatedFs)

    // both changes are recorded before either is written
    const { open, entered } = holdRenames()
    try {
      app.inc().update('g', {}, 'h')
      app.inc().update('x', { config: { tag: 'x', value: 2 } })
      // the tree holds both changes while they are written
      await entered
      await app.inc().resolve('x')!
      expect(app.config('x').value).toBe(2)
      expect(app.logs('error')).toEqual([])
    } finally {
      open()
    }
    await app.settle()

    expect(app.config('x').value).toBe(2)
    expect(app.logs('error')).toEqual([])
    expect(await app.read(inner)).toEqual([group('h', [group('g', [component('x', 2)])])])
    const [entry] = await app.read()
    expect(entry.config.patches).toEqual(raw([{ insert: [] }]))
  }, 10000)

  it('keeps runtime changes in memory when the file is read-only', async () => {
    const app = await setup('tmp-sync-readonly.yml', [component('a', 1), component('b', 1)], {}, { Provider: ReadOnlyFs })
    const text = await app.text()
    readonly.add(app.url.href)

    app.update('a', { config: { tag: 'a', value: 2 } })
    await app.settle()

    expect(app.config('a').value).toBe(2)
    expect(await app.text()).toBe(text)
    expect(app.logs('warn').some(line => line.includes('read-only'))).toBe(true)

    // an unrelated file edit keeps the in-memory overlay
    readonly.delete(app.url.href)
    await app.write(dump([component('a', 1), component('b', 2)]))
    readonly.add(app.url.href)
    await app.settle()

    expect(app.config('a').value).toBe(2)
    expect(app.config('b').value).toBe(2)
    expect((await app.read())[0].config.value).toBe(1)
  }, 10000)

  it('removes an entry', async () => {
    const app = await setup('tmp-sync-remove-entry.yml', [component('a', 1), component('b', 1)])

    app.include().remove('a')
    await app.settle()

    expect(app.config('a')).toBeUndefined()
    expect(app.config('b').value).toBe(1)
    expect(app.include().resolve('a')).toBeUndefined()
    expect((await app.read()).map(entry => entry.id)).toEqual(['b'])
  }, 10000)

  it('retries a write that failed earlier when disposing', async () => {
    const app = await setup('tmp-sync-dispose-retry.yml', [component('a', 1)], {}, { Provider: ReadOnlyFs })
    const text = await app.text()
    readonly.add(app.url.href)

    app.update('a', { config: { tag: 'a', value: 2 } })
    await app.settle()
    expect(await app.text()).toBe(text)

    // the file becomes writable again, but nothing else touches the tree
    readonly.delete(app.url.href)
    await app.dispose()

    expect((await app.read())[0].config.value).toBe(2)
  }, 10000)

  it('flushes pending changes on dispose', async () => {
    const app = await setup('tmp-sync-dispose.yml', [component('a', 1)])

    app.update('a', { config: { tag: 'a', value: 2 } })
    await app.dispose()

    expect((await app.read())[0].config.value).toBe(2)
  }, 10000)

  it('flushes patch-owned changes on dispose', async () => {
    const inner = 'tmp-sync-inner-dispose.yml'
    const innerText = dump([component('a', 1)])
    const app = await nest('tmp-sync-outer-dispose.yml', inner, innerText, [{ id: 'a', config: { tag: 'a', value: 1 } }])

    app.inc().update('a', { config: { tag: 'a', value: 2 } })
    await app.dispose()

    expect(await app.text(inner)).toBe(innerText)
    const [entry] = await app.read()
    expect(entry.config.patches).toEqual(raw([{ id: 'a', config: { tag: 'a', value: 2 } }]))
    expect(app.logs('error')).toEqual([])
  }, 10000)
})
