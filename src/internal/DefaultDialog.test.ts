/**
 * Tests the default dialog plugin while its lazy chunk loads: signal aborts, concurrent sign-outs,
 * and synchronous popup reservation.
 * @module
 */
import { describe, expect, test } from 'vite-plus/test'
import * as Accounts from '../Accounts.js'
import * as Plugin from '../Plugin.js'
import * as Session from '../Session.js'
import * as Store from '../Store.js'
import * as DefaultDialog from './DefaultDialog.js'
import * as PopupWindow from './PopupWindow.js'

describe('DefaultDialog.plugin', () => {
  test('rejects signIn, signMessage, revokeAccessKey, and updateAccessKey with an already-aborted signal without loading the chunk', async () => {
    let loads = 0
    const store = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      plugins: [
        DefaultDialog.plugin({
          browser: true,
          load: () => {
            loads++
            return Promise.reject(new Error('offline chunk load'))
          },
          visibility: () => true,
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    const controller = new AbortController()
    const reason = new DOMException('caller aborted', 'AbortError')
    controller.abort(reason)

    const results = await Promise.all([
      accounts.dialog
        .signIn({ signal: controller.signal })
        .catch((error: unknown) => error === reason),
      accounts.dialog
        .signMessage({ message: 'hi', signal: controller.signal })
        .catch((error: unknown) => error === reason),
      accounts.dialog
        .revokeAccessKey({ signal: controller.signal })
        .catch((error: unknown) => error === reason),
      accounts.dialog
        .updateAccessKey({ limits: [], signal: controller.signal })
        .catch((error: unknown) => error === reason),
    ])

    expect({ loads, results }).toMatchInlineSnapshot(`
      {
        "loads": 0,
        "results": [
          true,
          true,
          true,
          true,
        ],
      }
    `)
  })

  test('rejects signIn with SupersededError and closes a reserved popup when signOut completes while the chunk loads', async () => {
    const gate = Promise.withResolvers<DefaultDialog.Dialog>()
    let called = 0
    let closed = 0
    let reserved = 0
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      plugins: [
        Plugin.from({
          actions: (context) => ({
            commit: (session: Session.Any) =>
              context.session.change().commit(session),
          }),
          id: 'test',
        }),
        DefaultDialog.plugin({
          browser: true,
          load: () => gate.promise,
          reserve: () => {
            reserved++
            return {
              popup: {
                close() {
                  closed++
                },
              } as unknown as Window,
            }
          },
        }),
      ],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    await accounts.test.commit(
      Session.from({
        accessToken: 'access-token',
        expiresAt: Date.now() + 60 * 60 * 1000,
        user: { email: 'user@example.com', id: 'user_1' },
      }),
    )

    const pending = accounts.dialog
      .signIn({ mode: 'popup' })
      .catch((error: unknown) => error)
    await accounts.signOut()
    gate.resolve(
      Plugin.from({
        actions: () => ({
          signIn: () => {
            called++
            return Promise.resolve()
          },
        }),
        id: 'dialog',
      }) as unknown as DefaultDialog.Dialog,
    )
    const error = await pending

    expect({
      called,
      closed,
      error: error instanceof Accounts.SupersededError,
      reserved,
    }).toMatchInlineSnapshot(`
      {
        "called": 0,
        "closed": 1,
        "error": true,
        "reserved": 1,
      }
    `)
  })

  test('reserves a popup synchronously before awaiting the lazy chunk and attaches it to the loaded signIn action', async () => {
    const gate = Promise.withResolvers<DefaultDialog.Dialog>()
    const events: string[] = []
    const popup = { close() {} } as unknown as Window
    let receivedPopup: Window | null | undefined
    const store = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      plugins: [
        DefaultDialog.plugin({
          browser: true,
          load: () => {
            events.push('load')
            return gate.promise
          },
          reserve: () => {
            events.push('reserve')
            return { popup: popup }
          },
          visibility: () => true,
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })

    const pending = accounts.dialog.signIn({ mode: 'popup' })
    events.push('after-sync-call')
    gate.resolve(
      Plugin.from({
        actions: () => ({
          signIn: (parameters?: object) => {
            events.push('loaded.signIn')
            receivedPopup = parameters
              ? PopupWindow.read(parameters)?.popup
              : undefined
            return Promise.resolve()
          },
        }),
        id: 'dialog',
      }) as unknown as DefaultDialog.Dialog,
    )
    await pending

    expect({
      events,
      samePopup: receivedPopup === popup,
    }).toMatchInlineSnapshot(`
      {
        "events": [
          "reserve",
          "load",
          "after-sync-call",
          "loaded.signIn",
        ],
        "samePopup": true,
      }
    `)
  })
})
