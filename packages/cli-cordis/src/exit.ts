import { constants } from 'node:os'

/**
 * The exit code that reports how a worker process ended: the code of a normal
 * exit, or `128 + signal` when a signal ended it, as a shell reports. An exit
 * without either is a failure.
 */
export function exitCode(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) return code
  if (signal === null) return 1
  return 128 + (constants.signals[signal] ?? 0)
}
