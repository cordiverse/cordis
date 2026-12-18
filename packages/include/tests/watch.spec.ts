import MemoryFs from '@cordisjs/fs-memory'
import { Watcher } from '@cordisjs/fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fileURLToPath } from 'node:url'
import { harness, component, dump } from './utils.ts'

// records the watches that it serves
class WatchedFs extends MemoryFs {
  static paths: string[] = []
  static watchers: Watcher[] = []

  watch(watcher: Watcher) {
    WatchedFs.paths.push(fileURLToPath(watcher.url))
    WatchedFs.watchers.push(watcher)
    return super.watch(watcher)
  }
}

describe('Include watch', () => {
  const { setup } = harness({ Provider: WatchedFs })

  afterEach(() => {
    WatchedFs.paths = []
    WatchedFs.watchers = []
  })

  it('does not watch the config file by default', async () => {
    await setup('watch.yml', '[]\n')
    expect(WatchedFs.paths).to.deep.equal([])
  })

  it('watches the config file with `watch: true`', async () => {
    const app = await setup('watch.yml', '[]\n', { watch: true })
    expect(WatchedFs.paths).to.deep.equal([app.filename])
  })

  it('restarts when `watch` is toggled', async () => {
    const app = await setup('watch.yml', '[]\n')
    await app.fiber.update({ path: './fixtures/watch.yml', watch: true })
    await app.fiber
    expect(WatchedFs.paths).to.deep.equal([app.filename])
  })

  it('keeps watching the file across its own rename-based writes', async () => {
    const app = await setup('watch-fs.yml', [component('a', 0)], { watch: true })
    const refresh = vi.spyOn(app.include(), 'refresh')

    // two runtime writes, each replacing the file through a rename
    for (const value of [1, 2]) {
      app.update('a', { config: { tag: 'a', value } })
      await app.include().refresh()
    }
    expect(await app.text()).toContain('value: 2')

    // an external edit reaches the tree through the watch alone
    const external = dump([component('a', 3)])
    await app.write(external)
    await app.include()['flush']()
    await app.include().settle()
    expect(app.config('a')?.value).toBe(3)

    // let the confirm timer of the external edit fire before taking the baseline
    await new Promise(resolve => setTimeout(resolve, 100))
    // and the writes of the include itself do not start a feedback loop
    const calls = refresh.mock.calls.length
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(refresh.mock.calls.length).toBe(calls)
    expect(await app.text()).toBe(external)
  }, 10000)

  it('reads again after the confirm window when one change covers a second write', async () => {
    const app = await setup('watch.yml', [component('a', 0)], { watch: true })
    const watcher = WatchedFs.watchers[WatchedFs.watchers.length - 1]
    const refresh = vi.spyOn(app.include(), 'refresh')

    // one `change` event covers two writes whose second event chokidar's throttle dropped
    watcher.emit('change', app.url)
    expect(refresh).toHaveBeenCalledTimes(1)

    // the second read comes after CONFIRM, not from a second event
    for (let i = 0; i < 40 && refresh.mock.calls.length < 2; i++) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    expect(refresh.mock.calls.length).toBeGreaterThanOrEqual(2)
  }, 10000)
})
