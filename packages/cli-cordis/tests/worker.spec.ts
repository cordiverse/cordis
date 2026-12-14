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
})
