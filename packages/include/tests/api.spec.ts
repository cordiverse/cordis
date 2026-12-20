import { describe, expect, it, vi } from 'vitest'
import { ValidationError } from 'cordis'
import { Spec } from '@cordisjs/spec'
import Include from '../src/index.ts'
import { component, dump, GatedFs, group, harness, holdRenames, include } from './utils.ts'

const raw = (value: any) => ({ __rawValue: value })

describe('Include', () => {
  const { setup } = harness()

  it('is the spec host on the context of its fiber', async () => {
    const app = await setup('tmp-api-host.yml', [component('a', 1)])
    const host = app.fiber.ctx[Spec.hostKey]
    expect(host).toBeInstanceOf(Include)
    expect(app.include().resolve('a')!.host).toBe(host)
  }, 10000)

  describe('modifications', () => {
    it('creates a declaration with a generated id', async () => {
      const app = await setup('tmp-api-create.yml', [group('g', [])])
      const id = app.include().create({ name: './config-component', config: { tag: 'c', value: 1 } }, 'g')
      await app.settle()

      expect(app.config('c').value).toBe(1)
      expect(await app.read()).toEqual([group('g', [{ id, name: './config-component', config: { tag: 'c', value: 1 } }])])
    }, 10000)

    it('rejects an invalid declaration without recording it', async () => {
      const app = await setup('tmp-api-invalid.yml', [component('a', 1), group('g', [component('b', 1)])])
      const include = app.include()
      const text = await app.text()

      expect(() => include.create({ name: 1 } as any)).toThrow(ValidationError)
      expect(() => include.create(component('b', 2))).toThrow(/duplicate id "b"/)
      expect(() => include.create(group('h', [component('a', 2)]))).toThrow(/duplicate id "a"/)
      expect(() => include.create(component('c', 1), 'a')).toThrow(/cannot resolve group a/)
      expect(() => include.update('a', { disabled: 'yes' } as any)).toThrow(ValidationError)
      expect(() => include.update('x', {})).toThrow(/cannot resolve declaration x/)
      expect(() => include.remove('x')).toThrow(/cannot resolve declaration x/)
      await app.settle()

      expect(await app.text()).toBe(text)
      expect(app.config('a').value).toBe(1)
    }, 10000)

    it('rejects a transfer of a group into itself or its members', async () => {
      const app = await setup('tmp-api-cycle.yml', [group('g', [group('h', [])])])
      expect(() => app.include().update('g', {}, 'g')).toThrow(/into itself/)
      expect(() => app.include().update('g', {}, 'h')).toThrow(/into itself/)
    }, 10000)

    it('keeps the members of a group that is updated as a whole', async () => {
      const app = await setup('tmp-api-members.yml', [group('g', [component('a', 1)])])
      app.include().update('g', { config: raw([component('a', 2), component('b', 1)]) })
      await app.settle()

      expect(app.config('a').value).toBe(2)
      expect(app.config('b').value).toBe(1)
    }, 10000)

    it('keeps the changes being written when another change lands meanwhile', async () => {
      const app = await setup('tmp-api-writing.yml', [component('a', 1), component('b', 1)], {}, { Provider: GatedFs })
      const { open, entered } = holdRenames()
      try {
        app.update('a', { config: { tag: 'a', value: 2 } })
        // the write of `a` is held at the rename
        await entered
        app.update('b', { config: { tag: 'b', value: 2 } })
        await vi.waitFor(() => expect(app.config('b').value).toBe(2))
        expect(app.config('a').value).toBe(2)
      } finally {
        open()
      }
      await app.settle()
      expect((await app.read()).map(entry => entry.config.value)).toEqual([2, 2])
    }, 10000)

    it('keeps a written group apart from a later change to its members', async () => {
      const app = await setup('tmp-api-shared.yml', [group('g', [])], {}, { Provider: GatedFs })
      const { open, entered } = holdRenames()
      try {
        app.update('g', { config: raw([component('x', 1)]) })
        await entered
        app.update('x', { config: { tag: 'x', value: 2 } })
      } finally {
        open()
      }
      await app.settle()
      expect(await app.read()).toEqual([group('g', [component('x', 2)])])
    }, 10000)

    it('leaves an entry in place when the group it is transferred into is gone', async () => {
      const app = await setup('tmp-api-transfer-gone.yml', [component('a', 1), group('g', [])])
      // the file changes under us without any watcher telling us
      await app.write(dump([component('a', 1)]))
      app.update('a', {}, 'g')
      await app.settle()

      expect(await app.read()).toEqual([component('a', 1)])
      expect(app.config('a').value).toBe(1)
    }, 10000)

    it('leaves an entry in place when the group it is transferred into stops being a group', async () => {
      const app = await setup('tmp-api-transfer-component.yml', [component('a', 1), group('g', [])], {
        patches: [{ id: 'g', config: raw([]) }],
      })
      // the file changes under us without any watcher telling us
      await app.write(dump([component('a', 1), { id: 'g', name: './test-component', config: raw([]) }]))
      app.update('a', {}, 'g')
      await app.settle()

      expect((await app.read())[0]).toEqual(component('a', 1))
      expect(app.config('a').value).toBe(1)
    }, 10000)

    it('routes the keys of a transferred entry to their owners', async () => {
      const app = await setup('tmp-api-transfer-owner.yml', [component('x', 1), group('g', [])], {
        patches: [{ id: 'x', config: { tag: 'x', value: 2 } }],
      })
      app.update('x', { config: { tag: 'x', value: 3 } }, 'g')
      await app.settle()

      expect(app.config('x').value).toBe(3)
      expect(await app.read()).toEqual([group('g', [component('x', 1)])])
      expect(app.fiber.config.patches).toEqual([{ id: 'x', config: { tag: 'x', value: 3 } }])
    }, 10000)

    // TODO: Remove waitFor if Spec settlement accounts for pending inner validation.
    it('applies a patch to an entry once the entry is written', async () => {
      const app = await setup('tmp-api-late-patch.yml', [], {
        patches: [{ id: 'x', config: { tag: 'x', value: 2 } }],
      })
      app.include().create(component('x', 1))
      await app.settle()
      await vi.waitFor(() => expect(app.config('x')?.value).toBe(2))
    }, 10000)
  })

  describe('write-back', () => {
    it('records a write-back by the id of its declaration', async () => {
      const app = await setup('tmp-api-commit.yml', [
        component('a', 1),
        { id: 'b', name: './commit-component', config: { tag: 'b', value: 1 } },
      ])

      app.update('a', { config: { tag: 'a', value: 2 } })
      app.ctx.events.emit('test/commit', 'b', 5)
      await app.settle()

      expect(app.config('a').value).toBe(2)
      expect(app.config('b').value).toBe(5)
      expect((await app.read()).map(entry => entry.config.value)).toEqual([2, 5])
    }, 10000)

    it('persists a write-back of a group member into the group', async () => {
      const app = await setup('tmp-api-commit-group.yml', [
        group('g', [{ id: 'b', name: './commit-component', config: { tag: 'b', value: 1 } }]),
      ])

      app.ctx.events.emit('test/commit', 'b', 5)
      await app.settle()

      expect(app.config('b').value).toBe(5)
      expect(await app.read()).toEqual([group('g', [{ id: 'b', name: './commit-component', config: { tag: 'b', value: 5 } }])])
      expect(await app.text()).toContain('config: !!raw')
    }, 10000)
  })

  describe('raw values', () => {
    // `std` is only accessible to a declaration that injects it
    const member = (id: string) => ({
      id,
      name: './config-component',
      inject: ['std:fs'],
      config: { tag: id, value: { __jsExpr: 'std.fs.baseUrl.href' } },
    })

    it('evaluates the expressions of members in their own context', async () => {
      const app = await setup('tmp-api-raw-group.yml', [group('g', [member('a')])])
      expect(app.config('a').value).toBe(new URL('./fixtures/', import.meta.url).href)

      app.update('a', { disabled: false })
      await app.settle()
      expect(await app.text()).toContain('config: !!raw')
      expect(await app.text()).toContain('value: !!js std.fs.baseUrl.href')
    }, 10000)

    it('evaluates the expressions in patches in the context of the nested file', async () => {
      const inner = 'tmp-api-raw-inner.yml'
      const app = await setup('tmp-api-raw-outer.yml', [include('inc', `./${inner}`, [{ insert: [member('a')] }])], {}, {
        files: { [inner]: '[]\n' },
      })
      expect(app.config('a').value).toBe(new URL('./fixtures/', import.meta.url).href)

      app.nested('inc').update('a', { disabled: false })
      await app.nested('inc').refresh()
      await app.settle()
      const [entry] = await app.read()
      expect(entry.config.patches).toEqual(raw([{ insert: [{ ...member('a'), disabled: false }] }]))
      expect(await app.text()).toContain('patches: !!raw')
    }, 10000)
  })

  describe('validation', () => {
    it('rejects a group whose config is not a raw value', async () => {
      const app = await setup('tmp-api-group-config.yml', [{ id: 'g', name: '@cordisjs/group', config: [component('a', 1)] }])
      expect(app.logs('error')).toEqual([expect.stringContaining('config of a group must be a !!raw array')])
      expect(app.config('a')).toBeUndefined()
    }, 10000)

    it('keeps the raw value of an aliased group config', async () => {
      const app = await setup('tmp-api-alias.yml', [
        '- id: g',
        '  name: \'@cordisjs/group\'',
        '  config: &members !!raw []',
        '- id: h',
        '  name: \'@cordisjs/group\'',
        '  config: *members',
        '',
      ].join('\n'))
      expect(app.logs('error')).toEqual([])
      expect(app.logs('warn')).toEqual([])
      expect(app.include().resolve('h')).toBeTruthy()

      // each occurrence is edited apart
      app.include().create(component('x', 1), 'g')
      await app.settle()
      expect(await app.read()).toEqual([group('g', [component('x', 1)]), group('h', [])])
    }, 10000)

    it('rejects patches with members that are not objects', async () => {
      const app = await setup('tmp-api-patch-null.yml', [group('g', []), component('a', 1)], {
        patches: [{ id: 'g', config: raw([null]) }],
      })
      expect(app.logs('error')).toEqual([expect.stringContaining('spec must be an object')])
      expect(app.config('a')).toBeUndefined()
    }, 10000)

    it('rejects a duplicate insertion beside a raw config of a component', async () => {
      const app = await setup('tmp-api-patch-raw.yml', [component('a', 1)], {
        patches: [{ id: 'a', config: raw([null]) }, { insert: [component('a', 2)] }],
      })
      expect(app.logs('error')).toEqual([expect.stringContaining('duplicate id "a"')])
    }, 10000)

    it('rejects a file that conflicts with the accepted patches', async () => {
      const app = await setup('tmp-api-conflict-file.yml', [component('a', 1)], {
        patches: [{ insert: [component('x', 1)] }],
      })
      expect(app.config('x').value).toBe(1)

      const text = dump([component('a', 1), component('x', 2)])
      await app.write(text)
      await app.settle()
      const line = text.split('\n').indexOf('- id: x') + 1
      expect(app.logs('warn')).toEqual([expect.stringContaining(`duplicate id "x" (at ${app.filename}:${line}:7)`)])
      expect(app.config('x').value).toBe(1)
    }, 10000)

    it('fails to load a file that conflicts with the patches', async () => {
      const app = await setup('tmp-api-conflict-load.yml', [component('a', 1)], {
        patches: [{ insert: [component('a', 2)] }],
      })
      expect(app.logs('error')).toEqual([expect.stringContaining(`duplicate id "a" (at ${app.filename}:1:7)`)])
      expect(app.config('a')).toBeUndefined()
    }, 10000)

    it('rejects patches that conflict with the file and keeps the accepted ones', async () => {
      const app = await setup('tmp-api-conflict-patch.yml', [component('a', 1)], {
        patches: [{ id: 'a', config: { tag: 'a', value: 5 } }],
      })
      expect(app.config('a').value).toBe(5)

      await app.fiber.update({ path: './fixtures/tmp-api-conflict-patch.yml', patches: [{ insert: [component('a', 2)] }] })
      await app.settle()
      expect(app.logs('error')).toEqual([expect.stringContaining('duplicate id "a"')])
      expect(app.config('a').value).toBe(5)

      // the accepted patches still own the key
      app.update('a', { config: { tag: 'a', value: 6 } })
      await app.settle()
      expect(app.config('a').value).toBe(6)
      expect((await app.read())[0].config.value).toBe(1)
      expect(app.fiber.config.patches).toEqual([{ id: 'a', config: { tag: 'a', value: 6 } }])
    }, 10000)

    it('locates a duplicate in the patches that introduce it', async () => {
      const inner = 'tmp-api-duplicate-inner.yml'
      const app = await setup('tmp-api-duplicate-outer.yml', [include('inc', `./${inner}`, [])], {}, {
        files: { [inner]: dump([component('a', 1)]) },
      })
      const source = [
        '- id: inc',
        '  name: \'@cordisjs/include\'',
        '  config:',
        `    path: ./${inner}`,
        '    patches: !!raw',
        '      - id: a',
        '        config: !!raw [{ id: a }]',
        '      - insert:',
        '          - id: a',
        '            name: ./test-component',
        '',
      ].join('\n')
      await app.write(source)
      await app.settle()
      expect(app.logs('error')).toEqual([expect.stringContaining(`duplicate id "a" (at ${app.filename}:9:17)`)])
    }, 10000)

    it('locates a patch entry without an id in the outer file', async () => {
      const inner = 'tmp-api-anonymous-inner.yml'
      const source = [
        '- id: inc',
        '  name: \'@cordisjs/include\'',
        '  config:',
        `    path: ./${inner}`,
        '    patches: !!raw',
        '      - insert:',
        '          - name: ./test-component',
        '',
      ].join('\n')
      const app = await setup('tmp-api-anonymous-outer.yml', source, {}, { files: { [inner]: '[]\n' } })
      expect(app.logs('error')).toEqual([expect.stringContaining(`id is required (at ${app.filename}:7:13)`)])
    }, 10000)
  })

  it('does not register declarations that components create on their own', async () => {
    const app = await setup('tmp-api-programmatic.yml', [{ id: 'a', name: './spec-component' }])
    await new Promise(resolve => setTimeout(resolve, 10))
    await app.settle()

    expect(app.include().resolve('p')).toBeUndefined()
    const text = await app.text()
    app.ctx.events.emit('test/commit', 'q', 5)
    await app.settle()
    expect(app.config('q').value).toBe(5)
    expect(await app.text()).toBe(text)
    const [stack] = app.messages.filter(message => message.type === 'error').map(message => message.args[0].stack as string)
    expect(stack).toMatch(/^ValidationError: invalid config:\n {2}- port must be a number \(at port\)\n/)
  }, 10000)

  describe('settle()', () => {
    it('waits for the members of nested groups', async () => {
      const app = await setup('tmp-api-settle-group.yml', [])
      app.include().create(group('g', [group('h', [component('m', 1)])]))
      await app.include().settle()
      expect(app.config('m').value).toBe(1)
    }, 10000)

    it('waits for removed declarations to unload', async () => {
      const app = await setup('tmp-api-settle-dying.yml', [{ id: 's', name: './slow-component' }])
      app.include().remove('s')
      let settled = false
      const task = app.include().settle().then(() => settled = true)
      try {
        await new Promise(resolve => setTimeout(resolve, 10))
        expect(settled).toBe(false)
      } finally {
        globalThis.releaseSlowComponent!()
      }
      await task
    }, 10000)

    it('rejects with the failures of the current declarations', async () => {
      const app = await setup('tmp-api-settle-fail.yml', [
        component('a', 1),
        { id: 'b', name: './schema-component', config: { port: '80' } },
      ])
      await expect(app.include().settle()).rejects.toBeDefined()

      app.update('b', { config: { port: 80 } })
      await expect(app.include().settle()).resolves.toBeUndefined()
    }, 10000)

    describe('a declaration updated while another one loads', () => {
      const tick = () => new Promise(resolve => setTimeout(resolve, 20))

      for (const [title, before, after, failed] of [
        ['does not report its earlier failure', { port: '80' }, { config: { port: 80 } }, false],
        ['reports its new failure', { port: 80 }, { name: './throw-component' }, true],
      ] as const) {
        it(title, async () => {
          const app = await setup(`tmp-api-settle-stale-${failed}.yml`, [{ id: 'b', name: './schema-component', config: before }])
          app.include().create({ id: 'c', name: './gate-component' })
          const task = app.include().settle().then(() => undefined, error => error)
          await tick()
          app.update('b', after)
          await tick()
          globalThis.openGateComponent!()
          const error = await task
          if (failed) {
            expect(error).toBeDefined()
          } else {
            expect(error).toBeUndefined()
          }
        }, 10000)
      }
    })

    it('does not reject for an invalid update of a running component', async () => {
      const app = await setup('tmp-api-settle-update.yml', [{ id: 'b', name: './schema-component', config: { tag: 'b', port: 80 } }])
      app.update('b', { config: { tag: 'b', port: '80' } })
      await expect(app.include().settle()).resolves.toBeUndefined()
      expect(app.config('b').port).toBe(80)
    }, 10000)
  })

  describe('logger', () => {
    it('logs the lifecycle of components when enabled', async () => {
      const app = await setup('tmp-api-logger.yml', [group('g', [{ id: 'a', name: './test-component' }])], { logger: true })
      const infos = app.messages.filter(message => message.type === 'info').map(message => message.args)
      expect(infos).toEqual([['%s component %C', 'apply', './test-component']])
    }, 10000)

    it('does not log by default', async () => {
      const app = await setup('tmp-api-logger-off.yml', [{ id: 'a', name: './test-component' }])
      expect(app.logs('info')).toEqual([])
    }, 10000)
  })
})
