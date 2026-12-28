// Writes the cache key of the Corepack store, named after the versions it contains.

import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

// the location that Corepack resolves
const home = process.env.COREPACK_HOME ?? join(
  process.env.XDG_CACHE_HOME ?? process.env.LOCALAPPDATA ?? join(homedir(), process.platform === 'win32' ? 'AppData/Local' : '.cache'),
  'node/corepack',
)

// only a completed download contains `.corepack`
const versions = []
const store = join(home, 'v1')
if (existsSync(store)) {
  for (const name of readdirSync(store)) {
    for (const version of readdirSync(join(store, name))) {
      if (existsSync(join(store, name, version, '.corepack'))) versions.push(`${name}@${version}`)
    }
  }
}
versions.sort()

const hash = createHash('sha256').update(versions.join('\n')).digest('hex')
appendFileSync(process.env.GITHUB_OUTPUT, `key=corepack-${process.env.RUNNER_OS}-${hash}\n`)
console.log(versions.join('\n'))
