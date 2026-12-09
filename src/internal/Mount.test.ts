/**
 * Runs the wait of the dialog's preload for the page's mount against a session, outside a page,
 * where the load already ended and the idle main thread is the next task.
 * @module
 */
import * as Store from '../Store.js'
import { describe, expect, test } from 'vite-plus/test'
import * as Mount from './Mount.js'
import { create } from './Session.js'

describe('settled', () => {
  /** Returns a session on a store of its own. */
  const session = () =>
    create({
      chainId: () => 42431,
      enabled: true,
      name: 'tempo-id:session',
      signOut: () => Promise.resolve(),
      store: Store.memory(),
    })

  /** Returns a promise with the function that resolves it. */
  const deferred = () => {
    let resolve = () => {}
    const promise = new Promise<void>((resolve_) => {
      resolve = resolve_
    })
    return { promise, resolve }
  }

  test('resolves without a read or an authorization', async () => {
    await expect(Mount.settled(session())).resolves.toMatchInlineSnapshot(
      `undefined`,
    )
  })

  test('waits for an authorization that the page starts after its first read ends', async () => {
    const instance = session()
    const events: string[] = []
    const first = deferred()
    const second = deferred()
    // The page awaits a first `session.get`, then starts a `session.get` with `reauthorize`,
    // whose authorization runs.
    const page = (async () => {
      await instance.read(() => first.promise)
      events.push('first')
      await instance.read(() => instance.authorize(() => second.promise))
      events.push('second')
    })()

    const settled = Mount.settled(instance).then(() => {
      events.push('settled')
    })
    // The idle main thread comes while the first read still waits for the store.
    await new Promise((resolve) => setTimeout(resolve, 10))
    first.resolve()
    await new Promise((resolve) => setTimeout(resolve, 10))
    events.push('authorizing')
    second.resolve()
    await Promise.all([page, settled])

    expect(events).toMatchInlineSnapshot(`
      [
        "first",
        "authorizing",
        "second",
        "settled",
      ]
    `)
  })
})
