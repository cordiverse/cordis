import { Component, Context } from 'cordis'

export interface DaemonConfig {
  /** Enable daemon supervision and IPC heartbeats. */
  enabled?: boolean
  /** Restart the worker process after it exits with a non-zero code or stops sending heartbeats. */
  autoRestart?: boolean
  /** Interval in milliseconds between heartbeat IPC messages. Required when `heartbeatTimeout` is set, and must be less than `heartbeatTimeout`. */
  heartbeatInterval?: number
  /** Timeout in milliseconds before an unresponsive worker is killed. */
  heartbeatTimeout?: number
  /** Maximum time in milliseconds to wait for the root context to unload before forcing exit. */
  exitTimeout?: number
}

/**
 * Default of `DaemonConfig.exitTimeout`.
 * @internal
 */
export const DEFAULT_EXIT_TIMEOUT = 10000

// errors raised by writing to an IPC channel whose peer has gone
const closedErrors = ['EPIPE', 'ECONNRESET', 'ERR_IPC_CHANNEL_CLOSED']

export default Component.define({
  name: 'daemon',
  * apply(ctx, config: DaemonConfig = {}) {
    let exiting = false

    // `process.send` is undefined when the worker is not forked with an IPC channel
    function send(message: any) {
      // A callback receives write errors that would otherwise be emitted on `process`.
      // `process.connected` may still be true when the peer has already closed.
      process.send?.(message, (error: any) => {
        if (!error || closedErrors.includes(error.code)) return
        ctx.get('std:logger')?.warn(error)
      })
    }

    function exit(reason: string) {
      if (exiting) return
      exiting = true
      // An unloading that never settles must not keep the worker alive. The timer
      // is not unref'd, so that the worker does not exit normally while unloading.
      setTimeout(() => process.exit(1), config.exitTimeout ?? DEFAULT_EXIT_TIMEOUT)
      ctx.get('std:logger')?.info(reason)
      ctx[Context.root].fiber.dispose().finally(() => process.exit())
    }

    function handleSignal(signal: NodeJS.Signals) {
      // the parent process receives the exit request only once
      if (exiting) return
      process.stderr.write('\x1b[2K\r')
      // the parent process must not restart a worker that is exiting on request,
      // regardless of the exit code produced by the cleanup
      send({ type: 'exit' })
      exit(`terminated by ${signal}`)
    }

    // the parent process has exited, so no one supervises or restarts this worker
    function handleDisconnect() {
      exit('parent process disconnected')
    }

    process.on('SIGINT', handleSignal)
    yield () => process.off('SIGINT', handleSignal)
    process.on('SIGTERM', handleSignal)
    yield () => process.off('SIGTERM', handleSignal)
    process.on('disconnect', handleDisconnect)
    yield () => process.off('disconnect', handleDisconnect)

    // `disconnect` is not emitted again for a channel that closed before the
    // listener was registered, such as during module loading or preloading
    if (process.send && !process.connected) {
      handleDisconnect()
      return
    }

    send({ type: 'start', body: config })
    if (config.heartbeatInterval) {
      const timer = setInterval(() => {
        send({ type: 'heartbeat' })
      }, config.heartbeatInterval)
      yield () => clearInterval(timer)
    }
  },
})
