import { Component } from 'cordis'
import { parse } from 'dotenv'
import { expand } from 'dotenv-expand'
import { FsError } from '@cordisjs/fs'
import z from 'schemastery'

declare module 'cordis' {
  interface Services {
    /**
     * Frozen environment variables merged from `.env` files and `process.env`.
     * @rename std.env
     */
    'std:env': Readonly<Record<string, string | undefined>>
  }
}

namespace Env {
  export interface Config {
    /** Also assign variables loaded from `.env` files to `process.env` while active. */
    populate?: boolean
  }
}

const schema: z<Env.Config> = z.object({
  populate: z.boolean().default(false).description('Also assign the variables of the env files to `process.env` while the component is active.'),
})

/**
 * Component that loads `.env` files, merges them with `process.env`, and provides
 * the frozen map on `ctx.std.env`.
 *
 * - Files are merged from lowest to highest priority: `.env`, `.env.local`, `.env.{mode}`, `.env.{mode}.local` (missing files are skipped).
 * - Variables already present in `process.env` take precedence over file values.
 * - When `config.populate` is enabled, loaded variables are written to `process.env` and restored on unload if unchanged.
 */
const Env = Component.define({
  name: 'env',
  provide: ['std:env'],
  inject: ['std:fs'],
  schema,
  async apply(ctx, config: Env.Config = {}) {
    const mode = process.env.NODE_ENV ?? 'development'

    // Load in priority order (low to high):
    // 1. .env
    // 2. .env.local
    // 3. .env.{mode}
    // 4. .env.{mode}.local
    const files = [
      './.env',
      './.env.local',
      `./.env.${mode}`,
      `./.env.${mode}.local`,
    ]

    // a missing file is skipped
    const contents = await Promise.all(files.map(async (file) => {
      try {
        return await ctx.std.fs.file(file).text()
      } catch (error) {
        if (error instanceof FsError && error.code === 'NotFound') return
        throw error
      }
    }))

    const merged: Record<string, string> = {}
    for (const content of contents) {
      if (content !== undefined) Object.assign(merged, parse(content))
    }

    const env: Record<string, string | undefined> = { ...process.env }
    // Look up file keys on process.env itself for case-insensitive access on Windows.
    // Keep existing values, including empty strings, out of expansion and population.
    for (const key of Object.keys(merged)) {
      const value = process.env[key]
      if (value === undefined) continue
      env[key] = value
      delete merged[key]
    }
    expand({ parsed: merged, processEnv: env as Record<string, string> })

    if (config.populate) {
      ctx.effect(() => {
        // the values that the assignment replaces
        const previous = new Map<string, string | undefined>()
        for (const key of Object.keys(merged)) {
          if (process.env[key] === env[key]) continue
          previous.set(key, process.env[key])
          process.env[key] = env[key]
        }
        // A variable is restored only if it still has the assigned value, so
        // that a later change by others is kept.
        return () => {
          for (const [key, value] of previous) {
            if (process.env[key] !== env[key]) continue
            if (value === undefined) {
              delete process.env[key]
            } else {
              process.env[key] = value
            }
          }
        }
      }, 'env.populate')
    }

    // frozen, so that the values compared at the restoration are the assigned ones
    ctx.std.env = Object.freeze(env)
  },
})

export default Env
