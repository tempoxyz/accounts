/**
 * Tests the default dialog plugin's lazy chunk preload timing with `Store.memory` and mount-time
 * reauthorization, without stubbing globals.
 * @module
 */
import { describe, expect, test } from 'vite-plus/test'
import { Account } from 'viem/tempo'
import { KeyAuthorization } from 'ox/tempo'
import * as Accounts from '../Accounts.js'
import * as Plugin from '../Plugin.js'
import * as Session from '../Session.js'
import * as Store from '../Store.js'
import * as DefaultDialog from './DefaultDialog.js'

/** Adds a `commit` action so tests can commit sessions inside `reauthorize`. */
function committer() {
  return Plugin.from({
    actions: (context) => ({
      commit: (session: Session.Any) =>
        context.session.change().commit(session),
    }),
    id: 'test',
  })
}

/** Creates a minimal dialog plugin stub that records loads and `extend` calls. */
function loader(loads: string[]) {
  return () => {
    loads.push('load')
    return Promise.resolve(
      Plugin.from({
        extend: () => {
          loads.push('extend')
          return {}
        },
        id: 'dialog',
      }) as unknown as DefaultDialog.Dialog,
    )
  }
}

describe('DefaultDialog.plugin', () => {
  test('loads no dialog chunk on mount when reauthorize restores a session from an empty Store.memory', async () => {
    const loads: string[] = []
    const rendered = Promise.withResolvers<void>()
    const store = Store.memory()
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'first-party-app',
      plugins: [
        committer(),
        DefaultDialog.plugin({
          browser: true,
          load: loader(loads),
          rendered: () => rendered.promise,
          visibility: () => true,
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    const restored = Session.from({
      accessToken: 'access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      user: { email: 'user@example.com', id: 'user_1' },
    })
    const gate = Promise.withResolvers<void>()

    // Simulate a page component mounting and calling `session.get({ reauthorize })` after the
    // initial empty store read completes.
    await Promise.resolve()
    await Promise.resolve()
    const authorizing = accounts.session.get({
      reauthorize: async () => {
        await gate.promise
        await accounts.test.commit(restored)
        return restored
      },
    })
    rendered.resolve()
    gate.resolve()
    await authorizing
    await Promise.resolve()
    await Promise.resolve()

    expect({
      loads,
      status: accounts.session.status.get().status,
    }).toMatchInlineSnapshot(`
      {
        "loads": [],
        "status": "signedIn",
      }
    `)

    // A later sign-out loads the default dialog chunk so the sign-in frame can preload.
    await accounts.signOut()
    await expect.poll(() => loads).toEqual(['load', 'extend'])
  })

  test('loads no dialog chunk on mount when reauthorize renews an expired session', async () => {
    const owner = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890123',
    )
    const accessKey = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890124',
    )
    const keyAuthorization = await owner.signKeyAuthorization(
      { address: accessKey.address, type: 'secp256k1' },
      { chainId: 42431n, expiry: Math.floor(Date.now() / 1000) - 60 },
    )
    const store = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","first-party-app",42431]'
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessKey: {
            account: owner.address,
            chainId: 42431,
            keyAuthorization: KeyAuthorization.toRpc(keyAuthorization),
          },
          accessToken: 'expired-access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const loads: string[] = []
    const rendered = Promise.withResolvers<void>()
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'first-party-app',
      plugins: [
        committer(),
        DefaultDialog.plugin({
          browser: true,
          load: loader(loads),
          rendered: () => rendered.promise,
          visibility: () => true,
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    const renewed = Session.from({
      accessToken: 'renewed-access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      user: { email: 'user@example.com', id: 'user_1' },
    })
    const gate = Promise.withResolvers<void>()

    // Simulate mount-time reauthorization starting after the store reload resolved.
    await Promise.resolve()
    await Promise.resolve()
    const authorizing = accounts.session.get({
      reauthorize: async () => {
        await gate.promise
        await accounts.test.commit(renewed)
        return renewed
      },
    })
    rendered.resolve()
    gate.resolve()
    await authorizing
    await Promise.resolve()
    await Promise.resolve()

    expect({
      loads,
      status: accounts.session.status.get().status,
    }).toMatchInlineSnapshot(`
      {
        "loads": [],
        "status": "signedIn",
      }
    `)
  })

  test('loads the dialog chunk after render when no session restores, and after a later signOut', async () => {
    const loads: string[] = []
    const rendered = Promise.withResolvers<void>()
    const store = Store.memory()
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      plugins: [
        DefaultDialog.plugin({
          browser: true,
          load: loader(loads),
          rendered: () => rendered.promise,
          visibility: () => true,
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })

    // Before render completes, the chunk has not loaded yet.
    await accounts.session.get()
    const beforeRender = [...loads]
    rendered.resolve()
    await expect.poll(() => loads).toEqual(['load', 'extend'])

    expect({ beforeRender, loads }).toMatchInlineSnapshot(`
      {
        "beforeRender": [],
        "loads": [
          "load",
          "extend",
        ],
      }
    `)
  })
})
