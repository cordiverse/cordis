import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const bin = fileURLToPath(new URL('../bin.js', import.meta.url))
// The unit-test job runs without building packages, so resolve workspace
// dependencies through tsconfig paths instead of the generated lib entries.
const tsx = createRequire(import.meta.url).resolve('tsx/cli')
const tsconfig = fileURLToPath(new URL('../../../tsconfig.json', import.meta.url))

interface Result { code: number | null; stdout: string; stderr: string; timedOut: boolean }

function runBin(cwd: string, timeout = 8000): Promise<Result> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [tsx, '--tsconfig', tsconfig, bin], { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    child.stdout.on('data', (chunk) => stdout += chunk)
    child.stderr.on('data', (chunk) => stderr += chunk)
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL') }, timeout)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr, timedOut })
    })
  })
}

async function withConfig(source: string | null, files: Record<string, string> = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'cordis-bin-'))
  try {
    if (source !== null) await writeFile(join(cwd, 'cordis.yml'), source)
    for (const [name, content] of Object.entries(files)) await writeFile(join(cwd, name), content)
    return await runBin(cwd)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}

describe('cordis CLI entry', () => {
  it('reports a missing config file without an uncaught exception', async () => {
    const result = await withConfig(null)
    expect(result.timedOut).toBe(false)
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('config file not found')
    expect(result.stderr).not.toContain('triggerUncaughtException')
    expect(result.stderr).not.toContain('ctx.logger')
  }, 15000)

  it('reports an invalid config file without an uncaught exception', async () => {
    const result = await withConfig('foo: bar\n')
    expect(result.timedOut).toBe(false)
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('ConfigFileError')
    expect(result.stderr).toContain('top-level array')
    expect(result.stderr).not.toContain('triggerUncaughtException')
  }, 15000)

  it('reports a component that fails to load', async () => {
    const result = await withConfig('- id: broken\n  name: ./missing-component\n')
    expect(result.timedOut).toBe(false)
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('AggregateError')
    expect(result.stderr).toContain('missing-component')
    expect(result.stderr).not.toContain('Cannot read properties of undefined')
  }, 15000)

  it('disposes started components before exiting after a bootstrap failure', async () => {
    const result = await withConfig([
      '- id: hold',
      '  name: ./hold.mjs',
      '- id: broken',
      '  name: ./missing-component',
      '',
    ].join('\n'), {
      'hold.mjs': [
        "import { setInterval } from 'node:timers'",
        'export const name = "hold"',
        'export function apply(ctx) {',
        '  const timer = setInterval(() => {}, 1000)',
        '  ctx.effect(() => () => clearInterval(timer))',
        '}',
        '',
      ].join('\n'),
    })
    expect(result.timedOut).toBe(false)
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('AggregateError')
    expect(result.stderr).toContain('missing-component')
  }, 15000)

  it('exits cleanly with an empty config', async () => {
    const result = await withConfig('[]\n')
    expect(result.timedOut).toBe(false)
    expect(result.code).toBe(0)
    expect(result.stdout).toBe('')
    expect(result.stderr).toBe('')
  }, 15000)
})
