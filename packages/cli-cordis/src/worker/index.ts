import { Context } from 'cordis'
import { noop } from 'cosmokit'
import Fs from '@cordisjs/fs'
import NodeFs from '@cordisjs/fs-node'
import Include from '@cordisjs/include'
import Logger from '@cordisjs/logger'
import { Spec, SpecConfig } from '@cordisjs/spec'
import daemon, { DaemonConfig } from './daemon.ts'

export type { DaemonConfig }

export interface Config {
  /** Base URL used to initialize the filesystem service. */
  baseUrl?: string
  /** Extra Node.js arguments passed when spawning a daemon worker. */
  execArgv?: string[]
  /** Entry configuration path passed to `@cordisjs/include`. */
  path: string
  /** Daemon supervision options. */
  daemon: DaemonConfig
  /** Spec components loaded before the entry configuration. */
  prelude?: SpecConfig[]
}

/**
 * Boot a Cordis application context inside the worker process, installing the
 * logger service, stdio error guards, optional daemon supervision, filesystem
 * services, prelude specs and the entry configuration.
 * @experimental
 */
export async function start(config: Config) {
  const ctx = new Context()
  await ctx.use(Logger)

  // Output to stdio is best-effort. A write error, such as EPIPE after the
  // reader has gone, would otherwise become an uncaught exception, whose log
  // entry is written to the same stream and raises the next one.
  process.stdout.on('error', noop)
  process.stderr.on('error', noop)

  process.on('uncaughtException', (error) => {
    ctx.get('std:logger')?.error(error)
    process.exitCode = 1
  })

  process.on('unhandledRejection', (error) => {
    ctx.get('std:logger')?.warn(error)
  })

  if (config.daemon.enabled) {
    await ctx.use(daemon, config.daemon)
  }
  await ctx.use(Fs, { baseUrl: config.baseUrl })
  await ctx.use(NodeFs)
  if (config.prelude?.length) {
    const hosted = ctx.extend({ [Spec.hostKey]: { ctx } })
    for (const item of config.prelude) {
      const spec = await hosted.use(Spec, item)
      await spec?.settle().catch(noop)
    }
  }
  await ctx.use(Include, {
    path: config.path,
    logger: true,
  })
}
