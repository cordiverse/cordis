import { fork } from 'node:child_process'
import { extname, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { Component } from 'cordis'
import type {} from '@cordisjs/cli'
import type {} from '@cordisjs/fs'
import type { Config } from './worker/index.ts'
import { supervise } from './supervisor.ts'

/** Component that registers the root `--version` option and `run` command on `ctx.std.cli`. */
const CliCordis = Component.define({
  name: 'cli-cordis',
  inject: ['std:cli', 'std:fs'],
  apply(ctx, config: Config) {
    ctx.std.cli
      .command('', 'Meta-framework of spatiotemporal composability')
      .option('-v, --version', 'Show version')
      .action(({ options }) => {
        if (options.version) {
          const require = createRequire(import.meta.url)
          const { version } = require('cordis/package.json')
          return `cordis ${version}`
        }
      })

    ctx.std.cli
      .command('run [url]', 'Start a Cordis application')
      .option('-d, --daemon', 'Run as daemon', { default: config.daemon.enabled })
      .action(async ({ args, options }) => {
        const workerConfig: Config = { ...config }
        workerConfig.baseUrl ??= ctx.std.fs.baseUrl?.href
        if (args[0]) {
          workerConfig.path = args[0]
        }

        if (options.daemon) {
          createWorker(workerConfig)
        } else {
          // Direct mode: load in the same process
          const { start } = await import('./worker/index.ts')
          await start(workerConfig)
        }
      })
  },
})

export default CliCordis

function createWorker(config: Config) {
  const filename = fileURLToPath(import.meta.url)
  supervise(config.daemon, {
    fork() {
      process.env.CORDIS_SHARED = JSON.stringify({
        startTime: Date.now(),
      })
      return fork(resolve(filename, `../worker/main${extname(filename)}`), [], {
        execArgv: [
          ...process.execArgv,
          ...config.execArgv || [],
          '--expose-internals',
        ],
        env: {
          ...process.env,
          CORDIS_LOADER_OPTIONS: JSON.stringify(config),
        },
      })
    },
    exit: code => process.exit(code),
  })
}
