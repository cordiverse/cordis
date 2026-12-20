import { fork } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Config, start } from '../src/worker/index.ts'

describe('worker', () => {
  let dir: string
  let config: Config

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cli-cordis-'))
    // the spec fiber of the prelude loads, while its component fails
    writeFileSync(join(dir, 'failing.mjs'), `export function apply() { throw new Error('prelude failure') }\n`)
    writeFileSync(join(dir, 'cordis.yml'), '[]\n')
    config = {
      baseUrl: pathToFileURL(dir + '/').href,
      path: './cordis.yml',
      daemon: { enabled: false },
      prelude: [{ name: './failing.mjs' }],
    }
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('rejects start() when a declaration of the prelude fails', async () => {
    // `start()` installs process listeners, which are removed afterwards
    const events = ['uncaughtException', 'unhandledRejection'] as const
    const listeners = events.map(event => process.listeners(event))
    try {
      await expect(start(config)).rejects.toThrow('prelude failure')
    } finally {
      events.forEach((event, index) => {
        for (const listener of process.listeners(event)) {
          if (!listeners[index].includes(listener)) process.off(event, listener)
        }
      })
    }
  })

  it('exits the worker without announcing start when start() rejects', async () => {
    const main = fileURLToPath(new URL('../src/worker/main.ts', import.meta.url))
    const options = { ...config, daemon: { enabled: true } }
    const child = fork(main, [], {
      execArgv: ['--import', 'tsx'],
      env: { ...process.env, CORDIS_LOADER_OPTIONS: JSON.stringify(options) },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    })
    const messages: unknown[] = []
    child.on('message', message => messages.push(message))
    try {
      const code = await new Promise(resolve => child.on('exit', resolve))
      expect(code).not.toBe(0)
      expect(messages).not.toContainEqual(expect.objectContaining({ type: 'start' }))
    } finally {
      child.kill()
    }
  }, 10000)

  it('exits with 1 when the exit listeners do not settle within exitTimeout', async () => {
    // the listener keeps no handle alive, so that only the exit timer can end the worker
    writeFileSync(join(dir, 'pending.mjs'), `export function apply(ctx) { ctx.on('exit', () => new Promise(() => {})) }\n`)
    writeFileSync(join(dir, 'cordis.yml'), '- id: pending\n  name: ./pending.mjs\n')
    const main = fileURLToPath(new URL('../src/worker/main.ts', import.meta.url))
    const options = { ...config, prelude: [], daemon: { enabled: true, exitTimeout: 500 } }
    const child = fork(main, [], {
      execArgv: ['--import', 'tsx'],
      env: { ...process.env, CORDIS_LOADER_OPTIONS: JSON.stringify(options) },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
    try {
      await new Promise<void>(resolve => child.on('message', (message: any) => {
        if (message.type === 'start') resolve()
      }))
      const exited = new Promise(resolve => child.on('exit', resolve))
      // a worker whose parent process disconnects exits on its own
      child.disconnect()
      expect(await exited).toBe(1)
    } finally {
      child.kill()
    }
  }, 10000)

  // On Windows, child.kill('SIGINT') terminates the worker without running its signal handler.
  it.skipIf(process.platform === 'win32')('reports its exit to the parent process only once on repeated signals', async () => {
    writeFileSync(join(dir, 'pending.mjs'), `export function apply(ctx) { ctx.on('exit', () => new Promise(() => {})) }\n`)
    writeFileSync(join(dir, 'cordis.yml'), '- id: pending\n  name: ./pending.mjs\n')
    const main = fileURLToPath(new URL('../src/worker/main.ts', import.meta.url))
    const options = { ...config, prelude: [], daemon: { enabled: true, exitTimeout: 500 } }
    const child = fork(main, [], {
      execArgv: ['--import', 'tsx'],
      env: { ...process.env, CORDIS_LOADER_OPTIONS: JSON.stringify(options) },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
    const messages: any[] = []
    try {
      await new Promise<void>(resolve => child.on('message', (message: any) => {
        messages.push(message)
        if (message.type === 'start') resolve()
      }))
      const exited = new Promise(resolve => child.on('exit', resolve))
      child.kill('SIGINT')
      child.kill('SIGINT')
      await exited
      expect(messages.filter(message => message.type === 'exit')).to.have.length(1)
    } finally {
      child.kill()
    }
  }, 10000)
})
