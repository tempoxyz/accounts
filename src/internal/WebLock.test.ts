/**
 * Tests the `lock` on Web Locks with the runtime's own lock manager.
 * @module
 */
import * as ChildProcess from 'node:child_process'
import * as Url from 'node:url'
import * as Util from 'node:util'
import { describe, expect, test } from 'vite-plus/test'
import * as WebLock from './WebLock.js'

describe('create', () => {
  test('keeps a wait behind two holders whose holds together outlast the longest hold', async () => {
    const key = crypto.randomUUID()
    const { lock } = WebLock.create(navigator.locks, { longest: 400 })
    const log: string[] = []
    /** Holds the lock until `ms` passed. */
    const hold = (name: string, ms: number) =>
      lock(key, async () => {
        log.push(`${name}:start`)
        const startedAt = performance.now()
        await expect
          .poll(() => performance.now() - startedAt, { timeout: 2_000 })
          .toBeGreaterThan(ms)
        log.push(`${name}:end`)
      })

    await Promise.all([hold('a', 280), hold('b', 280), hold('c', 0)])

    expect(log).toMatchInlineSnapshot(`
      [
        "a:start",
        "a:end",
        "b:start",
        "b:end",
        "c:start",
        "c:end",
      ]
    `)
  })

  test('rejects a wait whose holder keeps the lock past the longest hold, named or not', async () => {
    const { lock } = WebLock.create(navigator.locks, { longest: 100 })
    const { promise, resolve } = Promise.withResolvers<void>()
    const named = crypto.randomUUID()
    const unnamed = crypto.randomUUID()
    const holds = [
      lock(named, () => promise),
      navigator.locks.request(unnamed, () => promise),
    ]

    const waits = await Promise.allSettled([
      lock(named, () => Promise.resolve()),
      lock(unnamed, () => Promise.resolve()),
    ])
    resolve()
    await Promise.all(holds)

    expect(
      waits.map((wait) => (wait.status === 'rejected' ? wait.reason : wait)),
    ).toMatchInlineSnapshot(`
      [
        [Error: The holder of the lock did not end it in time.],
        [Error: The holder of the lock did not end it in time.],
      ]
    `)
  })

  test('keeps a wait at two checks that each find the hold of another tab before it has a name', async () => {
    const key = crypto.randomUUID()
    const a = Promise.withResolvers<void>()
    const b = Promise.withResolvers<void>()
    const first = navigator.locks.request(key, () => a.promise)
    const second = navigator.locks.request(key, () => b.promise)
    let checks = 0
    // One process is one client of the lock manager, so each check names the tab of the hold.
    let tab = 'a'
    const { lock } = WebLock.create(
      {
        async query() {
          const { held = [], pending = [] } = await navigator.locks.query()
          checks += 1
          return {
            held: held.map((lock) => ({ ...lock, clientId: tab })),
            pending,
          }
        },
        request: navigator.locks.request.bind(navigator.locks),
      },
      { longest: 200 },
    )

    const wait = lock(key, () => Promise.resolve('locked')).catch(
      (error: unknown) => error,
    )
    await expect.poll(() => checks, { interval: 5 }).toBe(1)
    tab = 'b'
    a.resolve()
    await first
    await expect.poll(() => checks, { interval: 5 }).toBe(2)
    b.resolve()
    await second

    expect(await wait).toMatchInlineSnapshot(`"locked"`)
  })

  test('rejects a wait with the reason of its signal, and runs no function', async () => {
    const key = crypto.randomUUID()
    const { lock } = WebLock.create(navigator.locks, { longest: 5_000 })
    const { promise, resolve } = Promise.withResolvers<void>()
    const held = lock(key, () => promise)
    const controller = new AbortController()
    let ran = false

    const wait = lock(
      key,
      () => {
        ran = true
        return Promise.resolve()
      },
      { signal: controller.signal },
    )
    controller.abort(new Error('The fill ended.'))
    const error = await wait.catch((error: unknown) => error)
    resolve()
    await held

    expect({ error, ran }).toMatchInlineSnapshot(`
      {
        "error": [Error: The fill ended.],
        "ran": false,
      }
    `)
  })

  test('orders two calls in a runtime without `AbortSignal.any` and `AbortSignal.timeout`', async () => {
    const module = Url.pathToFileURL(
      Url.fileURLToPath(new URL('./WebLock.ts', import.meta.url)),
    ).href
    const script = `
      delete AbortSignal.any
      delete AbortSignal.timeout
      const { registerHooks } = await import('node:module')
      registerHooks({
        resolve: (specifier, context, next) =>
          next(specifier.startsWith('./') ? specifier.replace(/\\.js$/, '.ts') : specifier, context),
      })
      const WebLock = await import(${JSON.stringify(module)})
      const { lock } = WebLock.create(navigator.locks, { longest: 5000 })
      const log = []
      const { signal } = new AbortController()
      const run = (name) => lock('key', async () => {
        log.push(name + ':start')
        await new Promise((resolve) => setImmediate(resolve))
        log.push(name + ':end')
      }, { signal })
      await Promise.all([run('a'), run('b')])
      console.log(log.join(' '))
    `

    const { stdout } = await Util.promisify(ChildProcess.execFile)(
      process.execPath,
      ['--input-type=module', '--eval', script],
    )

    expect(stdout.trim()).toMatchInlineSnapshot(`"a:start a:end b:start b:end"`)
  })
})
