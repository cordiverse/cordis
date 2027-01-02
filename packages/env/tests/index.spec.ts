import { Context, Fiber, FiberState } from 'cordis'
import Fs, { FsError } from '@cordisjs/fs'
import MemoryFs from '@cordisjs/fs-memory'
import { afterEach, describe, expect, it } from 'vitest'
import Env from '../src/index.ts'

const mode = process.env.NODE_ENV ?? 'development'

describe('env', () => {
  const fibers: Fiber[] = []
  const keys = new Set<string>()

  afterEach(async () => {
    for (const fiber of fibers.splice(0)) await fiber.dispose()
    for (const key of keys) delete process.env[key]
    keys.clear()
  })

  // settles a fiber, which is disposed after the test
  async function settle(fiber: Fiber) {
    fibers.push(fiber)
    await fiber
  }

  async function setup(files: MemoryFs.Tree, Provider = MemoryFs) {
    const root = new Context()
    await settle(root.use(Fs, { baseUrl: 'mem:///' }))
    await settle(root.use(Provider, { mount: 'mem:', files }))
    return root
  }

  // sets a variable of the process environment for the current test
  function stub(key: string, value: string) {
    keys.add(key)
    process.env[key] = value
  }

  it('loads the files in priority order', async () => {
    const ctx = await setup({
      '.env': 'CORDIS_ENV_A=env\nCORDIS_ENV_B=env\nCORDIS_ENV_C=env\n',
      '.env.local': 'CORDIS_ENV_B=local\nCORDIS_ENV_C=local\n',
      [`.env.${mode}.local`]: 'CORDIS_ENV_C=mode-local\n',
    })
    await settle(ctx.use(Env))
    expect(ctx.get('std:env')).to.include({
      CORDIS_ENV_A: 'env',
      CORDIS_ENV_B: 'local',
      CORDIS_ENV_C: 'mode-local',
    })
  })

  it('takes a variable of the process environment over the files', async () => {
    const ctx = await setup({
      '.env': 'CORDIS_ENV_A=env\nCORDIS_ENV_B=env\n',
    })
    stub('CORDIS_ENV_A', 'process')
    await settle(ctx.use(Env))
    expect(ctx.get('std:env')).to.include({ CORDIS_ENV_A: 'process', CORDIS_ENV_B: 'env' })
  })

  it('takes a variable of the process environment of an empty value over the files', async () => {
    const ctx = await setup({
      '.env': 'CORDIS_ENV_A=env\nCORDIS_ENV_B=env\n',
    })
    stub('CORDIS_ENV_A', '')
    await settle(ctx.use(Env))
    expect(ctx.get('std:env')).to.include({ CORDIS_ENV_A: '', CORDIS_ENV_B: 'env' })
  })

  it('does not modify the process environment', async () => {
    const ctx = await setup({
      '.env': 'CORDIS_ENV_A=env\nCORDIS_ENV_B=env\n',
    })
    stub('CORDIS_ENV_B', 'process')
    const before = { ...process.env }
    await settle(ctx.use(Env))
    expect(ctx.get('std:env')?.CORDIS_ENV_A).to.equal('env')
    expect(process.env).to.deep.equal(before)
  })

  it('expands a reference to a variable declared before', async () => {
    const ctx = await setup({
      // the referenced variable sorts after the one that references it
      '.env': 'CORDIS_ENV_Z_HOST=localhost\nCORDIS_ENV_A_URL=http://${CORDIS_ENV_Z_HOST}/\n',
    })
    await settle(ctx.use(Env))
    expect(ctx.get('std:env')?.CORDIS_ENV_A_URL).to.equal('http://localhost/')
  })

  it('expands a reference to a variable of the process environment', async () => {
    const ctx = await setup({
      '.env': 'CORDIS_ENV_URL=http://${CORDIS_ENV_HOST}/\n',
    })
    stub('CORDIS_ENV_HOST', 'localhost')
    await settle(ctx.use(Env))
    expect(ctx.get('std:env')?.CORDIS_ENV_URL).to.equal('http://localhost/')
  })

  it('reads the files again on a restart', async () => {
    const ctx = await setup({
      '.env': 'CORDIS_ENV_A=old\nCORDIS_ENV_B=old\n',
    })
    const fiber = ctx.use(Env)
    await fiber
    fibers.push(fiber)
    await ctx.get('std:fs')!.file('.env').write('CORDIS_ENV_A=new\n')
    fiber.restart()
    await fiber
    expect(ctx.get('std:env')?.CORDIS_ENV_A).to.equal('new')
    expect(ctx.get('std:env')).not.to.have.property('CORDIS_ENV_B')
  })

  it('resolves the files against `ctx.std.fs.baseUrl`', async () => {
    const ctx = await setup({
      'mem://other/.env': 'CORDIS_ENV_A=other\n',
    })
    const scoped = ctx.intercept('std:fs', { baseUrl: 'mem://other/' })
    await settle(scoped.use(Env))
    expect(ctx.get('std:env')?.CORDIS_ENV_A).to.equal('other')
  })

  it('provides `ctx.std.env` once the files are loaded', async () => {
    const ctx = await setup({
      '.env': 'CORDIS_ENV_A=env\n',
    })
    let value: string | undefined
    const consumer = ctx.inject(['std:env'], (ctx) => {
      value = ctx.std.env.CORDIS_ENV_A
    })
    fibers.push(consumer)
    await settle(ctx.use(Env))
    await consumer
    expect(value).to.equal('env')
  })

  it('provides a read-only `ctx.std.env`', async () => {
    const ctx = await setup({
      '.env': 'CORDIS_ENV_A=env\n',
    })
    await settle(ctx.use(Env))
    expect(Object.isFrozen(ctx.get('std:env'))).to.equal(true)
  })

  describe('populate', () => {
    it('follows process.env casing when expanding and assigning variables', async () => {
      const ctx = await setup({
        '.env': 'CORDIS_ENV_HOST=file\nCORDIS_ENV_URL=http://${CORDIS_ENV_HOST}/\n',
      })
      stub('Cordis_Env_Host', 'process')
      const host = process.env.CORDIS_ENV_HOST ?? 'file'
      await settle(ctx.use(Env, { populate: true }))
      expect(process.env.Cordis_Env_Host).to.equal('process')
      expect(ctx.get('std:env')).to.include({
        CORDIS_ENV_HOST: host,
        CORDIS_ENV_URL: `http://${host}/`,
      })
    })

    it('assigns the variables of the files while the component is active', async () => {
      const ctx = await setup({
        '.env': 'CORDIS_ENV_A=env\nCORDIS_ENV_B=env\n',
      })
      keys.add('CORDIS_ENV_A')
      stub('CORDIS_ENV_B', 'process')
      const fiber = ctx.use(Env, { populate: true })
      await fiber
      fibers.push(fiber)
      expect(process.env.CORDIS_ENV_A).to.equal('env')
      expect(process.env.CORDIS_ENV_B).to.equal('process')
      await fiber.dispose()
      expect(process.env).not.to.have.property('CORDIS_ENV_A')
      expect(process.env.CORDIS_ENV_B).to.equal('process')
    })

    it('keeps a variable changed by others after the assignment', async () => {
      const ctx = await setup({
        '.env': 'CORDIS_ENV_A=env\n',
      })
      keys.add('CORDIS_ENV_A')
      const fiber = ctx.use(Env, { populate: true })
      await fiber
      fibers.push(fiber)
      process.env.CORDIS_ENV_A = 'other'
      await fiber.dispose()
      expect(process.env.CORDIS_ENV_A).to.equal('other')
    })
  })

  it('fails on an error other than a missing file', async () => {
    class DeniedFs extends MemoryFs {
      async read(url: URL) {
        if (url.href !== 'mem:///.env.local') return super.read(url)
        throw new FsError('PermissionDenied', url, `cannot read ${url.href}`)
      }
    }
    const ctx = await setup({}, DeniedFs)
    const fiber = ctx.use(Env)
    fibers.push(fiber)
    await fiber.then(undefined, () => {})
    expect(fiber.state).to.equal(FiberState.FAILED)
    expect(ctx.get('std:env')).to.be.undefined
  })
})
