import { constants } from 'node:os'
import { describe, expect, it } from 'vitest'
import { exitCode } from '../src/exit.ts'

describe('worker exit code', () => {
  it('keeps the code of an exit without a signal', () => {
    expect(exitCode(0, null)).to.equal(0)
    expect(exitCode(51, null)).to.equal(51)
    expect(exitCode(1, null)).to.equal(1)
  })

  it('reports a signal as 128 plus the number of the signal', () => {
    expect(exitCode(null, 'SIGKILL')).to.equal(128 + (constants.signals.SIGKILL ?? 0))
    expect(exitCode(null, 'SIGSEGV')).to.equal(128 + (constants.signals.SIGSEGV ?? 0))
    expect(exitCode(null, 'SIGTERM')).to.equal(128 + (constants.signals.SIGTERM ?? 0))
  })

  it('reports an exit with neither a code nor a signal as a failure', () => {
    expect(exitCode(null, null)).to.equal(1)
  })

  // `process.exit(null)` reports the exit code 0, so a worker killed by a signal
  // was reported as a success to its supervisor.
  it('never reports a signal as a success', () => {
    for (const signal of Object.keys(constants.signals) as NodeJS.Signals[]) {
      expect(exitCode(null, signal)).to.not.equal(0)
    }
  })
})
