import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { expect, describe, it } from 'vitest'
import { ModuleLoader } from '../src/runtime/index.ts'

describe('ModuleLoader.fromInternal', () => {
  it('tags the running loader with the resolver signature it accepts', () => {
    const loader = ModuleLoader.fromInternal()
    expect(loader, 'node module internals are unreachable; hmr partial reload needs them').to.be.ok
    // Resolving through the tag is exactly what `resolveRequest()` does. A tag
    // taken from the node major instead of the loader's own API rejects every
    // call on 24.0-24.11.1, which report major 24 while carrying the v1 loader.
    const resolved = loader!.version === 'v2'
      ? loader!.resolveSync(import.meta.url, { specifier: 'node:path', attributes: {} })
      : loader!.resolveSync('node:path', import.meta.url, {})
    expect(resolved.url).to.equal('node:path')
  })
})

describe('requireInternal', () => {
  it('loads the module under the spelling with an underscore', () => {
    // `--expose_internals` reaches the module, while `--expose-internals` is the
    // spelling a check for the flag would look for.
    const internal = pathToFileURL(fileURLToPath(new URL('../src/runtime/internal.ts', import.meta.url))).href
    const script = `
      import { requireInternal } from ${JSON.stringify(internal)}
      console.log(requireInternal('internal/modules/esm/loader') ? 'ok' : 'no')
    `
    const output = execFileSync(process.execPath, ['--expose_internals', '--import', 'tsx', '--input-type=module', '-e', script], {
      encoding: 'utf8',
      env: { ...process.env, NODE_OPTIONS: '' },
    })
    expect(output.trim()).to.equal('ok')
  }, 30000)
})
