import { fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { supervise } from '../src/supervisor.ts'
import { DaemonConfig } from '../src/worker/daemon.ts'

const fixture = fileURLToPath(new URL('./fixtures/worker.mjs', import.meta.url))

// run the workers of `scenarios` in order, and resolve with the exit code of the supervision
function run(config: DaemonConfig, scenarios: string[]) {
  let forks = 0
  return new Promise<{ code: number; forks: number }>((resolve) => {
    supervise(config, {
      fork: () => fork(fixture, [scenarios[forks++]], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] }),
      exit: code => resolve({ code, forks }),
    })
  })
}

describe('supervise()', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('restarts an unresponsive worker with autoRestart', async () => {
    const result = await run({ heartbeatTimeout: 200, autoRestart: true }, ['silent', 'exit'])
    expect(result).to.deep.equal({ code: 0, forks: 2 })
  })

  it('exits with 128 plus the signal number after killing an unresponsive worker', async () => {
    const result = await run({ heartbeatTimeout: 200 }, ['silent'])
    expect(result).to.deep.equal({ code: 137, forks: 1 })
  })

  it('does not kill a restarted worker on the heartbeat timeout of the previous one', async () => {
    const result = await run({ heartbeatTimeout: 200, autoRestart: true }, ['crash', 'alive'])
    expect(result).to.deep.equal({ code: 0, forks: 2 })
  })

  it('waits for a worker that reports its exit beyond the heartbeat timeout', async () => {
    const result = await run({ heartbeatTimeout: 200, exitTimeout: 1000 }, ['unload'])
    expect(result).to.deep.equal({ code: 0, forks: 1 })
  })

  it('kills a worker that fails to exit after reporting its exit', async () => {
    const result = await run({ heartbeatTimeout: 200, exitTimeout: 300, autoRestart: true }, ['block'])
    expect(result).to.deep.equal({ code: 137, forks: 1 })
  })

  it('kills a worker that fails to exit after reporting its exit without a heartbeat timeout', async () => {
    const result = await run({ exitTimeout: 300, autoRestart: true }, ['block'])
    expect(result).to.deep.equal({ code: 137, forks: 1 })
  })

  it('lets a worker exit in time without a heartbeat timeout', async () => {
    const result = await run({ exitTimeout: 1000, autoRestart: true }, ['unload'])
    expect(result).to.deep.equal({ code: 0, forks: 1 })
  })

  // On Windows, a worker that kills itself reports exit code 1 rather than SIGKILL to its parent.
  it.skipIf(process.platform === 'win32')('does not restart a worker killed from outside with autoRestart', async () => {
    const result = await run({ heartbeatTimeout: 200, autoRestart: true }, ['kill'])
    expect(result).to.deep.equal({ code: 137, forks: 1 })
  })
})
