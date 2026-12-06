import { Context } from 'cordis'
import { noop } from 'cosmokit'
import Fs from '@cordisjs/fs'
import NodeFs from '@cordisjs/fs-node'
import Include from '@cordisjs/include'
import spec, { Spec, SpecConfig } from '@cordisjs/spec'
import daemon, { DaemonConfig } from './daemon.ts'

export type { DaemonConfig }

export interface Config {
  baseUrl?: string
  execArgv?: string[]
  path: string
  daemon: DaemonConfig
  prelude?: SpecConfig[]
}

export async function start(config: Config) {
  const ctx = new Context()

  // Output to stdio is best-effort. A write error, such as EPIPE after the
  // reader has gone, would otherwise become an uncaught exception, whose log
  // entry is written to the same stream and raises the next one.
  process.stdout.on('error', noop)
  process.stderr.on('error', noop)

  process.on('uncaughtException', (error) => {
    ctx.logger.error(error)
    process.exitCode = 1
  })

  process.on('unhandledRejection', (error) => {
    ctx.logger.warn(error)
  })

  if (config.daemon.enabled) {
    await ctx.use(daemon, config.daemon)
  }
  await ctx.use(Fs, { baseUrl: config.baseUrl })
  await ctx.use(NodeFs)
  for (const item of config.prelude ?? []) {
    const fiber = ctx.use(spec, item)
    await fiber
    await fiber.ctx[Spec.key]?.settle().catch(noop)
  }
  await ctx.use(Include, {
    path: config.path,
    logger: true,
  })
}
