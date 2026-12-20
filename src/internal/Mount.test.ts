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

  /**
   * Resolves on the next task, as a store that answers after the page's first task does. The
   * wait's own check of the idle main thread, queued before, runs first.
   */
  const store = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

  test('resolves without a read or an authorization', async () => {
    await expect(Mount.settled(session())).resolves.toMatchInlineSnapshot(
      `undefined`,
    )
  })

  test('waits for an authorization that the page starts after its first read ends', async () => {
    const instance = session()
    const events: string[] = []
    // The wait starts at the page's mount, so its check of the idle main thread comes while the
    // page's first read still waits for the store.
    const settled = Mount.settled(instance).then(() => {
      events.push('settled')
    })
    // The page awaits a first `session.get`, then starts a `session.get` with `reauthorize`,
    // whose authorization runs.
    const page = (async () => {
      await instance.read(store)
      events.push('first')
      await instance.read(() => instance.authorize(store))
      events.push('second')
    })()
    await Promise.all([page, settled])

    expect(events).toMatchInlineSnapshot(`
      [
        "first",
        "second",
        "settled",
      ]
    `)
  })
})
