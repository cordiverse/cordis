import type { ChildProcess } from 'node:child_process'
import { constants } from 'node:os'
import kleur from 'kleur'
import { DaemonConfig, DEFAULT_EXIT_TIMEOUT } from './worker/daemon.ts'

interface Message {
  type: 'start' | 'shared' | 'heartbeat' | 'exit'
  body?: string
}

// a worker terminated by one of these signals is not restarted
const signals: NodeJS.Signals[] = [
  'SIGABRT', 'SIGBREAK', 'SIGBUS', 'SIGFPE', 'SIGHUP',
  'SIGILL', 'SIGINT', 'SIGKILL', 'SIGSEGV', 'SIGSTOP', 'SIGTERM',
]

/** @internal */
export interface SuperviseOptions {
  /** Fork a worker process with an IPC channel. */
  fork: () => ChildProcess
  /** Exit the supervising process with `code`. */
  exit: (code: number) => void
}

/**
 * Run a worker process from `options.fork()`, and restart it after it fails according to `config`.
 *
 * - A worker that sends no heartbeat within `config.heartbeatTimeout` is killed, and is restarted if `config.autoRestart` is enabled.
 * - A worker that reports its exit is killed if it does not exit within `config.exitTimeout` plus `config.heartbeatTimeout`.
 * - When the supervision ends, `options.exit()` receives the exit code of the worker, or 128 plus the number of the signal that terminated it.
 * @internal
 */
export function supervise(config: DaemonConfig, options: SuperviseOptions) {
  const child = options.fork()
  let timer: NodeJS.Timeout | undefined
  let started = false
  let exiting = false
  let unresponsive = false

  function kill(reason: string) {
    // eslint-disable-next-line no-console
    console.log(kleur.red(`daemon: ${reason}`))
    child.kill('SIGKILL')
  }

  child.on('message', (message: Message) => {
    if (message.type === 'start') {
      started = true
      if (!config.heartbeatTimeout) return
      timer = setTimeout(() => {
        unresponsive = true
        kill('heartbeat timeout')
      }, config.heartbeatTimeout)
    } else if (message.type === 'shared') {
      process.env.CORDIS_SHARED = message.body
    } else if (message.type === 'heartbeat') {
      if (!exiting) timer?.refresh()
    } else if (message.type === 'exit') {
      exiting = true
      // The worker exits by itself within `exitTimeout`, plus the heartbeat
      // timeout when heartbeat monitoring is enabled, and may stop sending
      // heartbeats before that. It is killed only if it fails to exit, such as
      // when its event loop is blocked.
      clearTimeout(timer)
      timer = setTimeout(() => {
        kill('exit timeout')
      }, (config.exitTimeout ?? DEFAULT_EXIT_TIMEOUT) + (config.heartbeatTimeout ?? 0))
    }
  })

  function shouldExit(code: number | null, signal: NodeJS.Signals | null) {
    if (!started) return true
    if (exiting) return true
    if (unresponsive) return !config.autoRestart
    if (code === 0) return true
    if (signal && signals.includes(signal)) return true
    if (code === 51) return false
    if (code === 52) return true
    return !config.autoRestart
  }

  child.on('exit', (code, signal) => {
    clearTimeout(timer)
    if (shouldExit(code, signal)) {
      options.exit(code ?? 128 + constants.signals[signal!])
    } else {
      supervise(config, options)
    }
  })
}
