import assert from 'node:assert'
import { start } from './index.ts'

assert.ok(process.env.CORDIS_LOADER_OPTIONS)

start(JSON.parse(process.env.CORDIS_LOADER_OPTIONS)).catch((error) => {
  // eslint-disable-next-line no-console
  console.error(error)
  process.exit(1)
})
