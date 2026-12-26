#!/usr/bin/env node

import { Context } from 'cordis'
import Fs from '@cordisjs/fs'
import NodeFs from '@cordisjs/fs-node'
import Include from '@cordisjs/include'
import { Spec } from '@cordisjs/spec'

const ctx = new Context()

try {
  await ctx.use(Fs)
  await ctx.use(NodeFs)
  const fiber = await ctx.use(Include, {
    path: './cordis.yml',
  })
  await fiber.ctx[Spec.hostKey].settle()
} catch (error) {
  console.error(error)
  await ctx.fiber.dispose().catch(() => {})
  process.exitCode = 1
}
