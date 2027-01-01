/**
 * Runs \`Accounts.create\` with a store, without a server: the access token that \`session.fetch\`
 * sends after another context on the store signs out, its abort with React Native's `AbortSignal`,
 * the refresh token of an expired session whose revocation receives no response, the one refresh of
 * two instances on one store without Web Locks, and the refusal of a
 * third-party app's `authorize` before any request, and the reasons of `RequestError`.
 * @module
 */
import { PGlite } from '@electric-sql/pglite'
import { AbortController as NativeAbortController } from 'abort-controller'
import * as Esbuild from 'esbuild'
import * as ChildProcess from 'node:child_process'
import * as Fs from 'node:fs'
import * as Http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as Os from 'node:os'
import * as Path from 'node:path'
import * as Url from 'node:url'
import * as Util from 'node:util'
import * as Vm from 'node:vm'
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  onTestFinished,
  test,
} from 'vite-plus/test'
import { calculateJwkThumbprint, EmbeddedJWK, jwtVerify } from 'jose'
import { http } from 'viem'
import { Account } from 'viem/tempo'
import { Address, Base64, Bytes, Hash, Json, Secp256k1 } from 'ox'
import { KeyAuthorization } from 'ox/tempo'
import * as Accounts from './Accounts.js'
import * as ClientAssertion from './internal/ClientAssertion.js'
import * as DefaultAccounts from './internal/DefaultAccounts.js'
import * as DeviceStore from './internal/DeviceStore.js'
import * as Dpop from './internal/Dpop.js'
import * as Refresh from './internal/Refresh.js'
import * as SignIn from './internal/SignIn.js'
import * as StoreValue from './internal/StoreValue.js'
import * as Plugin from './Plugin.js'
import * as Session from './Session.js'
import * as Store from './Store.js'
import { device } from './plugins/device.js'
import { dpop } from './plugins/dpop.js'
import { local } from './plugins/local.js'
import { relay } from './plugins/relay.js'
import { viem } from './plugins/viem.js'
import { wagmi } from './wagmi/index.js'

describe('account.get', () => {
  test('throws SignedOutError outside a page without a session, and sends no account read, since no cookie reaches Tempo ID', async () => {
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        requests.push(
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        return globalThis.fetch(input, init)
      },
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    const error = await accounts.account.get().catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(
      `[Accounts.SignedOutError: The client's account is signed out. Sign in before sending.]`,
    )
    expect(requests).toMatchInlineSnapshot(`[]`)
  })

  test('rejects with `rejected`, and sends no request, for a third-party client ID with a session', async () => {
    const clientIds = [
      'https://app.example.com',
      'app_01JZ8Q4N6T0W3X5Y7Z9A1B2C3D',
      'cli:acme-deploy',
    ]

    const results = await Promise.all(
      clientIds.map(async (clientId) => {
        const memory = Store.memory()
        await memory.setItem(
          `tempo-id:session:["http://127.0.0.1:9","${clientId}",42431]`,
          {
            state: {
              session: Session.from({
                accessToken: 'access-token',
                expiresAt: Date.now() + 60 * 60 * 1000,
                refreshToken: 'refresh-token',
                user: { email: 'user@example.com', id: 'user_1' },
              }),
            },
            version: 0,
          },
        )
        const requests: string[] = []
        const accounts = Accounts.create({
          chain: 42431,
          clientId,
          fetch: (input, init) => {
            requests.push(
              `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
            )
            return globalThis.fetch(input, init)
          },
          store: memory,
          url: 'http://127.0.0.1:9',
        })
        const error = await accounts.account.get().then(
          () => undefined,
          (error: Accounts.RequestError) => error,
        )
        return {
          clientId,
          message: error?.message,
          reason: error?.reason,
          requests,
          session: accounts.session.status.get().status,
          status: error?.status,
        }
      }),
    )

    expect(results).toMatchInlineSnapshot(`
      [
        {
          "clientId": "https://app.example.com",
          "message": "Account read refused: the client ID names a third-party app, which reads no account. Sign in with an access key on the chain, and read \`session.accessKey.account\`.",
          "reason": "rejected",
          "requests": [],
          "session": "signedIn",
          "status": 400,
        },
        {
          "clientId": "app_01JZ8Q4N6T0W3X5Y7Z9A1B2C3D",
          "message": "Account read refused: the client ID names a third-party app, which reads no account. Sign in with an access key on the chain, and read \`session.accessKey.account\`.",
          "reason": "rejected",
          "requests": [],
          "session": "signedIn",
          "status": 400,
        },
        {
          "clientId": "cli:acme-deploy",
          "message": "Account read refused: the client ID names a third-party app, which reads no account. Sign in with an access key on the chain, and read \`session.accessKey.account\`.",
          "reason": "rejected",
          "requests": [],
          "session": "signedIn",
          "status": 400,
        },
      ]
    `)
  })

  test('rejects with `rejected`, and sends no refresh, for a third-party client ID whose access token expired', async () => {
    const memory = Store.memory()
    await memory.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]',
      {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() - 1000,
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        requests.push(
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        return globalThis.fetch(input, init)
      },
      store: memory,
      url: 'http://127.0.0.1:9',
    })

    const error = await accounts.account.get().then(
      () => undefined,
      (error: Accounts.RequestError) => error,
    )

    expect({
      reason: error?.reason,
      requests,
      status: error?.status,
    }).toMatchInlineSnapshot(`
      {
        "reason": "rejected",
        "requests": [],
        "status": 400,
      }
    `)
  })

  test('throws SignedOutError outside a page without a session, from the `fetch` of an authorization that waits for the read', async () => {
    const reads: unknown[] = []
    const requests: string[] = []
    const accounts = create()
    function create() {
      return Accounts.create({
        chain: 42431,
        clientId: 'client_1',
        // The transport reads the account before it forwards each request, so the authorization's
        // request waits for the read.
        fetch: async (input, init) => {
          reads.push(await accounts.account.get().catch((error) => error))
          requests.push(
            `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
          )
          return globalThis.fetch(input, init)
        },
        store: Store.memory(),
        url: 'http://127.0.0.1:9',
      })
    }

    const error = await accounts.authorize().catch((error) => error)

    expect({ error, reads, requests }).toMatchInlineSnapshot(`
      {
        "error": [Accounts.RequestError: The authorization received no response. Check the connection, then authorize again.],
        "reads": [
          [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
        ],
        "requests": [
          "GET /v1/auth/session",
        ],
      }
    `)
  })

  test('throws SignedOutError outside a page for a session whose access key expired, after one read of the store, and sends no request', async () => {
    const owner = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890123',
    )
    const accessKey = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890124',
    )
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const memory = Store.memory()
    const reads: string[] = []
    const store = Store.from({
      async getItem(key) {
        reads.push(key.slice(name.length) || 'session')
        return memory.getItem(key)
      },
      removeItem: (key) => memory.removeItem(key),
      setItem: (key, value) => memory.setItem(key, value),
    })
    // The access key expired a minute ago, so the load empties the session and keeps it to renew.
    // The session holds no refresh token, so no revocation runs beside the read.
    const keyAuthorization = await owner.signKeyAuthorization(
      { address: accessKey.address, type: 'secp256k1' },
      { chainId: 42431n, expiry: Math.floor(Date.now() / 1000) - 60 },
    )
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessKey: {
            account: owner.address,
            chainId: 42431,
            keyAuthorization: KeyAuthorization.toRpc(keyAuthorization),
          },
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        requests.push(
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        return globalThis.fetch(input, init)
      },
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()
    reads.length = 0

    const error = await accounts.account.get().catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(
      `[Accounts.SignedOutError: The client's account is signed out. Sign in before sending.]`,
    )
    expect(reads).toMatchInlineSnapshot(`
      [
        "session",
      ]
    `)
    expect(requests).toMatchInlineSnapshot(`[]`)
  })

  test('refreshes once when Tempo ID refuses the live access token, and signs out when it refuses the refresh token too', async () => {
    const memory = Store.memory()
    const name = 'tempo-id:session:["http://127.0.0.1:9","client_test",42431]'
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'client_test',
      // The user's Tempo ID session ended elsewhere, so Tempo ID refuses both tokens.
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        requests.push(`${request.method} ${pathname}`)
        if (pathname === '/oauth2/token')
          return Promise.resolve(
            Response.json(
              {
                error: 'invalid_grant',
                error_description: 'invalid refresh token',
              },
              { status: 400 },
            ),
          )
        return Promise.resolve(
          Response.json(
            {
              error: 'invalid_token',
              error_description: 'Invalid access token',
              reason: 'invalid_token',
            },
            { status: 401 },
          ),
        )
      }) as typeof globalThis.fetch,
      store: memory,
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const error = await accounts.account.get().catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(
      `[Accounts.SignedOutError: The client's account is signed out. Sign in before sending.]`,
    )
    expect({
      requests,
      status: accounts.session.status.get().status,
    }).toMatchInlineSnapshot(`
      {
        "requests": [
          "GET /v1/account",
          "POST /oauth2/token",
        ],
        "status": "signedOut",
      }
    `)
  })

  test('refreshes once more, and signs out, when Tempo ID refuses the tokens that another context received during the read too, and their refresh token', async () => {
    const memory = Store.memory()
    const name = 'tempo-id:session:["http://127.0.0.1:9","client_test",42431]'
    const requests: string[] = []
    const user = { email: 'user@example.com', id: 'user_1' }
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'client_test',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        // A revocation of a replaced refresh token runs in the background, so the test ignores it.
        if (pathname === '/oauth2/revoke') return new Response(null)
        if (pathname === '/oauth2/token') {
          requests.push(`${request.method} ${pathname}`)
          // The user's Tempo ID session ended after the other context's refresh, so Tempo ID
          // refuses its refresh token.
          return Response.json(
            {
              error: 'invalid_grant',
              error_description: 'invalid refresh token',
            },
            { status: 400 },
          )
        }
        const authorization = request.headers.get('authorization')
        requests.push(`${request.method} ${pathname} ${authorization}`)
        // Another context, such as another tab, refreshed during the read, in a later millisecond
        // than the read selected its token, and saved its tokens.
        if (authorization === 'Bearer access-token') {
          const sentAt = Date.now()
          await expect.poll(() => Date.now()).toBeGreaterThan(sentAt)
          await memory.setItem(name, {
            state: {
              session: Session.from({
                accessToken: 'access-token-other',
                expiresAt: Date.now() + 300_000,
                receivedAt: Date.now(),
                refreshToken: 'refresh-token-other',
                user,
              }),
            },
            version: 0,
          })
        }
        return Response.json(
          {
            error: 'invalid_token',
            error_description: 'Invalid access token',
            reason: 'invalid_token',
          },
          { status: 401 },
        )
      }) as typeof globalThis.fetch,
      store: memory,
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 290_000,
          receivedAt: Date.now() - 10_000,
          refreshToken: 'refresh-token',
          user,
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const error = await accounts.account.get().catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(
      `[Accounts.SignedOutError: The client's account is signed out. Sign in before sending.]`,
    )
    expect({
      requests: requests.toSorted(),
      status: accounts.session.status.get().status,
    }).toMatchInlineSnapshot(`
      {
        "requests": [
          "GET /v1/account Bearer access-token",
          "GET /v1/account Bearer access-token-other",
          "POST /oauth2/token",
        ],
        "status": "signedOut",
      }
    `)
  })

  test('refreshes once more, and signs out, when Tempo ID refuses the tokens that a third context received during the second read too, and their refresh token', async () => {
    const memory = Store.memory()
    const name = 'tempo-id:session:["http://127.0.0.1:9","client_test",42431]'
    const requests: string[] = []
    const user = { email: 'user@example.com', id: 'user_1' }
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'client_test',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        // A revocation of a replaced refresh token runs in the background, so the test ignores it.
        if (pathname === '/oauth2/revoke') return new Response(null)
        if (pathname === '/oauth2/token') {
          requests.push(`${request.method} ${pathname}`)
          // The user's Tempo ID session ended after the other context's refresh, so Tempo ID
          // refuses its refresh token.
          return Response.json(
            {
              error: 'invalid_grant',
              error_description: 'invalid refresh token',
            },
            { status: 400 },
          )
        }
        const authorization = request.headers.get('authorization')
        requests.push(`${request.method} ${pathname} ${authorization}`)
        // Another context, such as another tab, refreshed during the read, in a later millisecond
        // than the read selected its token, and saved its tokens.
        if (authorization === 'Bearer access-token') {
          const sentAt = Date.now()
          await expect.poll(() => Date.now()).toBeGreaterThan(sentAt)
          await memory.setItem(name, {
            state: {
              session: Session.from({
                accessToken: 'access-token-other',
                expiresAt: Date.now() + 300_000,
                receivedAt: Date.now(),
                refreshToken: 'refresh-token-other',
                user,
              }),
            },
            version: 0,
          })
        }
        // A third context saved other tokens during the second read, in a later millisecond than
        // the second read its token.
        if (authorization === 'Bearer access-token-other') {
          const sentAt = Date.now()
          await expect.poll(() => Date.now()).toBeGreaterThan(sentAt)
          await memory.setItem(name, {
            state: {
              session: Session.from({
                accessToken: 'access-token-third',
                expiresAt: Date.now() + 300_000,
                receivedAt: Date.now(),
                refreshToken: 'refresh-token-third',
                user,
              }),
            },
            version: 0,
          })
        }
        return Response.json(
          {
            error: 'invalid_token',
            error_description: 'Invalid access token',
            reason: 'invalid_token',
          },
          { status: 401 },
        )
      }) as typeof globalThis.fetch,
      store: memory,
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 290_000,
          receivedAt: Date.now() - 10_000,
          refreshToken: 'refresh-token',
          user,
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const error = await accounts.account.get().catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(
      `[Accounts.SignedOutError: The client's account is signed out. Sign in before sending.]`,
    )
    expect({
      requests: requests.toSorted(),
      status: accounts.session.status.get().status,
    }).toMatchInlineSnapshot(`
      {
        "requests": [
          "GET /v1/account Bearer access-token",
          "GET /v1/account Bearer access-token-other",
          "POST /oauth2/token",
        ],
        "status": "signedOut",
      }
    `)
  })

  test('refreshes once more for a later refusal of the access token that a refresh after an earlier refusal replaced with the tokens of another context, when Tempo ID refuses them', async () => {
    const memory = Store.memory()
    const name = 'tempo-id:session:["http://127.0.0.1:9","client_test",42431]'
    const requests: string[] = []
    const user = { email: 'user@example.com', id: 'user_1' }
    let release = () => {}
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'client_test',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        // A revocation of a replaced refresh token runs in the background, so the test ignores it.
        if (pathname === '/oauth2/revoke') return new Response(null)
        if (pathname === '/oauth2/token') {
          requests.push(`${request.method} ${pathname}`)
          return Response.json({
            access_token: 'access-token-1',
            expires_in: 300,
            refresh_token: 'refresh-token-1',
            token_type: 'Bearer',
          })
        }
        const authorization = request.headers.get('authorization')
        requests.push(`${request.method} ${pathname} ${authorization}`)
        const reads = requests.filter(
          (entry) => entry === `GET ${pathname} ${authorization}`,
        ).length
        if (authorization === 'Bearer access-token' && reads === 1) {
          // Another context, such as another tab, refreshed after both reads selected their token,
          // in a later millisecond, and saved its tokens.
          await expect.poll(() => requests.length).toBe(2)
          const sentAt = Date.now()
          await expect.poll(() => Date.now()).toBeGreaterThan(sentAt)
          await memory.setItem(name, {
            state: {
              session: Session.from({
                accessToken: 'access-token-other',
                expiresAt: Date.now() + 300_000,
                receivedAt: Date.now(),
                refreshToken: 'refresh-token-other',
                user,
              }),
            },
            version: 0,
          })
        }
        // The second refusal arrives after the first read sent the adopted tokens.
        if (authorization === 'Bearer access-token' && reads === 2)
          await expect
            .poll(() =>
              requests.includes('GET /v1/account Bearer access-token-other'),
            )
            .toBe(true)
        // The first read's second request answers at the end of the test.
        if (authorization === 'Bearer access-token-other' && reads === 1)
          await released
        return Response.json(
          {
            error: 'invalid_token',
            error_description: 'Invalid access token',
            reason: 'invalid_token',
          },
          { status: 401 },
        )
      }) as typeof globalThis.fetch,
      store: memory,
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 290_000,
          receivedAt: Date.now() - 10_000,
          refreshToken: 'refresh-token',
          user,
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const first = accounts.account.get().catch((error: unknown) => error)
    const second = await accounts.account.get().catch((error: unknown) => error)
    const sent = [...requests]
    release()
    await first

    expect(second).toMatchInlineSnapshot(
      `[Accounts.RequestError: Invalid access token]`,
    )
    expect(sent).toMatchInlineSnapshot(`
      [
        "GET /v1/account Bearer access-token",
        "GET /v1/account Bearer access-token",
        "GET /v1/account Bearer access-token-other",
        "GET /v1/account Bearer access-token-other",
        "POST /oauth2/token",
        "GET /v1/account Bearer access-token-1",
      ]
    `)
  })

  test('throws SignedOutError at each of two overlapping reads that Tempo ID refuses, after one refresh', async () => {
    const memory = Store.memory()
    const name = 'tempo-id:session:["http://127.0.0.1:9","client_test",42431]'
    const requests: string[] = []
    // The reads of the account, which answer at their release.
    const reads: (() => void)[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'client_test',
      // The user's Tempo ID session ended elsewhere, so Tempo ID refuses both tokens.
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        requests.push(`${request.method} ${pathname}`)
        if (pathname === '/oauth2/token')
          return Response.json(
            {
              error: 'invalid_grant',
              error_description: 'invalid refresh token',
            },
            { status: 400 },
          )
        await new Promise<void>((resolve) => reads.push(resolve))
        return Response.json(
          {
            error: 'invalid_token',
            error_description: 'Invalid access token',
            reason: 'invalid_token',
          },
          { status: 401 },
        )
      }) as typeof globalThis.fetch,
      store: memory,
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const first = accounts.account.get().catch((error: unknown) => error)
    const second = accounts.account.get().catch((error: unknown) => error)
    await expect.poll(() => reads.length).toBe(2)
    // The first refusal ends the session before the second one arrives.
    reads[0]!()
    await expect
      .poll(() => accounts.session.status.get().status)
      .toBe('signedOut')
    reads[1]!()

    expect([await first, await second]).toMatchInlineSnapshot(`
      [
        [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
        [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
      ]
    `)
    expect(requests).toMatchInlineSnapshot(`
      [
        "GET /v1/account",
        "GET /v1/account",
        "POST /oauth2/token",
      ]
    `)
  })

  test('throws SignedOutError, and reads no account of another user, when another context signs in another user during the refused read', async () => {
    const memory = Store.memory()
    const name = 'tempo-id:session:["http://127.0.0.1:9","client_test",42431]'
    const requests: string[] = []
    let release = () => {}
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'client_test',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        requests.push(
          `${request.method} ${pathname} ${new URLSearchParams(await request.text()).get('refresh_token') ?? ''}`.trim(),
        )
        // The other user's refresh token is live.
        if (pathname === '/oauth2/token')
          return Response.json({
            access_token: 'other-new',
            expires_in: 300,
            refresh_token: 'other-refresh-new',
            token_type: 'Bearer',
          })
        if (pathname !== '/v1/account')
          return new Response(null, { status: 200 })
        await new Promise<void>((resolve) => {
          release = resolve
        })
        return Response.json(
          {
            error: 'invalid_token',
            error_description: 'Invalid access token',
            reason: 'invalid_token',
          },
          { status: 401 },
        )
      }) as typeof globalThis.fetch,
      store: memory,
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const read = accounts.account.get().catch((error: unknown) => error)
    await expect.poll(() => requests.length).toBe(1)
    // Another context, such as another tab, signs in another user before the refusal arrives.
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'other-access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'other-refresh-token',
          user: { email: 'other@example.com', id: 'user_2' },
        }),
      },
      version: 1,
    })
    release()

    const error = await read
    // The adoption of the other user's session revokes the dropped refresh token beside the call.
    await expect.poll(() => requests.length).toBe(3)

    expect(error).toMatchInlineSnapshot(
      `[Accounts.SignedOutError: The client's account is signed out. Sign in before sending.]`,
    )
    expect({
      requests,
      user: (await accounts.session.get())?.user?.id,
    }).toMatchInlineSnapshot(`
      {
        "requests": [
          "GET /v1/account",
          "POST /oauth2/token other-refresh-token",
          "POST /oauth2/revoke",
        ],
        "user": "user_2",
      }
    `)
  })

  test('throws SignedOutError, and reads no account without a token, when another context signs out during the refused read', async () => {
    const memory = Store.memory()
    const name = 'tempo-id:session:["http://127.0.0.1:9","client_test",42431]'
    const requests: string[] = []
    let release = () => {}
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'client_test',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        requests.push(`${request.method} ${pathname}`)
        if (pathname !== '/v1/account')
          return new Response(null, { status: 200 })
        await new Promise<void>((resolve) => {
          release = resolve
        })
        return Response.json(
          {
            error: 'invalid_token',
            error_description: 'Invalid access token',
            reason: 'invalid_token',
          },
          { status: 401 },
        )
      }) as typeof globalThis.fetch,
      store: memory,
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const read = accounts.account.get().catch((error: unknown) => error)
    await expect.poll(() => requests.length).toBe(1)
    // Another context, such as another process on the store, signs out before the refusal arrives.
    await memory.setItem(name, { state: { session: undefined }, version: 1 })
    release()

    expect(await read).toMatchInlineSnapshot(
      `[Accounts.SignedOutError: The client's account is signed out. Sign in before sending.]`,
    )
    expect({
      requests,
      status: accounts.session.status.get().status,
    }).toMatchInlineSnapshot(`
      {
        "requests": [
          "GET /v1/account",
        ],
        "status": "signedOut",
      }
    `)
  })
})

describe('authorize', () => {
  test('throws SupersededError, and sends no request, after a sign-out during its wait for the authorization of another tab', async () => {
    const requests: string[] = []
    const name =
      'tempo-id:session:["http://127.0.0.1:9","tempo-example-web",42431]'
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'tempo-example-web',
      fetch: (input, init) => {
        requests.push(new URL(String(input)).pathname)
        return globalThis.fetch(input, init)
      },
      redirectUri: 'https://app.example/',
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    const released = Promise.withResolvers<void>()
    // Another context, such as another tab, holds the authorization.
    await new Promise<void>((resolve) => {
      void navigator.locks.request(`${name}:authorize`, () => {
        resolve()
        return released.promise
      })
    })
    const authorized = accounts.authorize().then(
      () => undefined,
      (error: Error) => error.name,
    )
    await expect
      .poll(async () =>
        ((await navigator.locks.query()).pending ?? []).some(
          (lock) => lock.name === `${name}:authorize`,
        ),
      )
      .toBe(true)

    await accounts.signOut()
    released.resolve()

    expect(await authorized).toMatchInlineSnapshot(`"Accounts.SupersededError"`)
    expect(requests).toMatchInlineSnapshot(`[]`)
    expect(accounts.session.status.get().status).toMatchInlineSnapshot(
      `"signedOut"`,
    )
  })

  test('sends the session check of a visitor without a session beside the load of the authorization, before its first step', async () => {
    const steps: string[] = []
    // Nothing listens at the URL, so the session check rejects with `server_error`.
    const accounts = Accounts.create({
      // The authorization reads the instance's access key first, once its module loaded.
      accessKey: () => {
        steps.push('accessKey')
        return { expiry: '1d', limits: [{ limit: '100', token: 'ousd' }] }
      },
      chain: 42431,
      clientId: 'client_test',
      fetch: (input, init) => {
        steps.push(
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        return globalThis.fetch(input, init)
      },
      redirectUri: 'https://app.example.com/callback',
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    const code = await accounts.authorize().then(
      () => undefined,
      (error: Accounts.RequestError) => error.code,
    )

    expect({ code, steps }).toMatchInlineSnapshot(`
      {
        "code": "server_error",
        "steps": [
          "GET /v1/auth/session",
          "accessKey",
        ],
      }
    `)
  })

  test('sends the session check of a call with `check: true` beside the load of the authorization, and none with `check: false` or an instance with `resource`', async () => {
    const authorize = async (
      parameters: { check: boolean },
      resource?: readonly string[],
    ) => {
      const steps: string[] = []
      const accounts = Accounts.create({
        accessKey: () => {
          steps.push('accessKey')
          return { expiry: '1d', limits: [{ limit: '100', token: 'ousd' }] }
        },
        chain: 42431,
        clientId: 'client_test',
        fetch: (input, init) => {
          steps.push(
            `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
          )
          return globalThis.fetch(input, init)
        },
        redirectUri: 'https://app.example.com/callback',
        resource,
        store: Store.memory(),
        url: 'http://127.0.0.1:9',
      })
      const code = await accounts.authorize(parameters).then(
        () => undefined,
        (error: Accounts.RequestError) => error.code,
      )
      return { code, steps }
    }

    expect({
      check: await authorize({ check: true }),
      // The authorization counts each entry of the list, also an empty one.
      resource: await authorize({ check: true }, Array(1)),
      skip: await authorize({ check: false }),
    }).toMatchInlineSnapshot(`
      {
        "check": {
          "code": "server_error",
          "steps": [
            "GET /v1/auth/session",
            "accessKey",
          ],
        },
        "resource": {
          "code": "interaction_required",
          "steps": [],
        },
        "skip": {
          "code": "server_error",
          "steps": [
            "accessKey",
            "POST /v1/authorize",
          ],
        },
      }
    `)
  })

  test('checks the session at the `url` of the authorization, after a change of `url` during the load of its module', async () => {
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'client_test',
      fetch: (input) => {
        const { origin, pathname } = new URL(String(input))
        requests.push(`${origin}${pathname}`)
        // The first request goes out before the module loads.
        accounts.config.url = 'https://second.example.com'
        const user =
          origin === 'https://second.example.com' ? { id: 'user_1' } : null
        return Promise.resolve(Response.json({ user }))
      },
      redirectUri: 'https://app.example.com/callback',
      store: Store.memory(),
      url: 'https://first.example.com',
    })

    // The response of the authorization holds no tokens, so the call rejects after its request.
    await accounts.authorize({ accessKey: false }).catch(() => undefined)

    expect(requests).toMatchInlineSnapshot(`
      [
        "https://first.example.com/v1/auth/session",
        "https://second.example.com/v1/auth/session",
        "https://second.example.com/v1/authorize",
      ]
    `)
  })

  test('rejects with `rejected`, and sends no request, for a third-party client ID', async () => {
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'http://localhost:5190',
      fetch: (input, init) => {
        requests.push(
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        return globalThis.fetch(input, init)
      },
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    // Tempo ID grants an origin client ID no CORS for the browser's session, so a page's request
    // could only fail.
    const error = await accounts
      .authorize({
        accessKey: {
          expiry: '1d',
          limits: [{ limit: '500', token: 'ousd' }],
        },
      })
      .then(
        () => undefined,
        (error: Accounts.RequestError) => error,
      )

    expect({
      message: error?.message,
      name: error?.name,
      reason: error?.reason,
      status: error?.status,
    }).toMatchInlineSnapshot(`
      {
        "message": "Headless authorization refused: the client ID names a third-party app, which signs in only on an approval page. Sign in with \`dialog.signIn\` or \`redirect.signIn\`.",
        "name": "Accounts.RequestError",
        "reason": "rejected",
        "status": 400,
      }
    `)
    expect(requests).toMatchInlineSnapshot(`[]`)
  })

  test('rejects a CLI client ID with `rejected` that names `device.signIn`, and sends no request', async () => {
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'cli:acme-deploy',
      fetch: (input, init) => {
        requests.push(String(input))
        return globalThis.fetch(input, init)
      },
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    const error = await accounts.authorize().then(
      () => undefined,
      (error: Accounts.RequestError) => error,
    )

    expect(error?.message).toMatchInlineSnapshot(
      `"Headless authorization refused: the client ID names a third-party app, which signs in only on an approval page. Sign in with \`device.signIn\`."`,
    )
    expect(requests).toMatchInlineSnapshot(`[]`)
  })

  test('keeps the status of a third-party app, signed out or signed in, when it rejects with `rejected`', async () => {
    const memory = Store.memory()
    await memory.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]',
      {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const statuses: Record<string, string[]> = { signedIn: [], signedOut: [] }
    const instances = {
      signedIn: Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        store: memory,
        url: 'http://127.0.0.1:9',
      }),
      signedOut: Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        store: Store.memory(),
        url: 'http://127.0.0.1:9',
      }),
    }
    for (const [key, accounts] of Object.entries(instances)) {
      await accounts.session.get()
      accounts.session.status.subscribe((status) => {
        statuses[key]!.push(status.status)
      })
    }

    const reasons = await Promise.all(
      Object.values(instances).map((accounts) =>
        accounts.authorize().then(
          () => undefined,
          (error: Accounts.RequestError) => error.reason,
        ),
      ),
    )

    expect({ reasons, statuses }).toMatchInlineSnapshot(`
      {
        "reasons": [
          "rejected",
          "rejected",
        ],
        "statuses": {
          "signedIn": [],
          "signedOut": [],
        },
      }
    `)
  })

  test('returns the held session of a third-party app for a resource, from the instance or the token', async () => {
    const payload = Base64.fromString(
      JSON.stringify({
        aud: 'https://mcp.example/mcp',
        iss: 'http://127.0.0.1:9',
      }),
      { pad: false, url: true },
    )
    const tokens = {
      instance: 'access-token',
      token: `header.${payload}.signature`,
    }
    const resources = {
      instance: 'https://mcp.example/mcp',
      token: undefined,
    }

    const results = await Promise.all(
      (['instance', 'token'] as const).map(async (key) => {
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
          ],
          resource: resources[key],
          store: Store.memory(),
          url: 'http://127.0.0.1:9',
        })
        await accounts.test.commit(
          Session.from({
            accessToken: tokens[key],
            expiresAt: Date.now() + 60 * 60 * 1000,
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        )
        return accounts.authorize().then(
          (session) => session?.accessToken === tokens[key],
          (error: Accounts.RequestError) => error.reason,
        )
      }),
    )

    expect(results).toMatchInlineSnapshot(`
      [
        true,
        true,
      ]
    `)
  })

  test('rejects a third-party renewal of an access key that the session holds no signer of with `missing_key`, expired before or after the load or read', async () => {
    const owner = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890123',
    )
    const accessKey = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890124',
    )
    const create = async (expiry: number) => {
      const store = Store.memory()
      const keyAuthorization = await owner.signKeyAuthorization(
        { address: accessKey.address, type: 'secp256k1' },
        { chainId: 42431n, expiry },
      )
      await store.setItem(
        'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]',
        {
          state: {
            session: Session.from({
              accessKey: {
                account: owner.address,
                chainId: 42431,
                keyAuthorization: KeyAuthorization.toRpc(keyAuthorization),
                lifetime: 3600,
              },
              accessToken: 'access-token',
              expiresAt: Date.now() + 60 * 60 * 1000,
              refreshToken: 'refresh-token',
              user: { email: 'user@example.com', id: 'user_1' },
            }),
          },
          version: 0,
        },
      )
      return Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        store,
        url: 'http://127.0.0.1:9',
      })
    }
    const before = await create(Math.floor(Date.now() / 1000) - 60)
    const after = await create(Math.floor(Date.now() / 1000) + 2)
    const read = await create(Math.floor(Date.now() / 1000) - 60)
    // A read finds the session expired and keeps it as the renewing session.
    await read.session.get()
    // The session loads while its access key holds, and the access key then expires.
    await after.session.get()
    await expect
      .poll(() => after.session.status.get().status, { timeout: 5_000 })
      .toBe('signedOut')

    const reasons = await Promise.all(
      [before, after, read].map((accounts) =>
        accounts.authorize().then(
          () => undefined,
          (error: Accounts.RequestError) => error.reason,
        ),
      ),
    )

    expect(reasons).toMatchInlineSnapshot(`
      [
        "missing_key",
        "missing_key",
        "missing_key",
      ]
    `)
  })
  test('returns the session for a resource that another context commits while it holds the authorization of a third-party app, which `session.settled` waits for', async () => {
    const payload = Base64.fromString(
      JSON.stringify({
        aud: 'https://mcp.example/mcp',
        iss: 'http://127.0.0.1:9',
      }),
      { pad: false, url: true },
    )
    const accessToken = `header.${payload}.signature`
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const store = Store.memory()
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      plugins: [
        Plugin.from({
          actions: (context) => ({
            settled: () => context.session.settled(),
          }),
          id: 'test',
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    let release = () => {}
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    // Another context, such as another tab, holds the authorization until it commits its session.
    await new Promise<void>((resolve) => {
      void navigator.locks.request(`${name}:authorize`, () => {
        resolve()
        return released
      })
    })

    let settled = false
    const result = accounts.authorize().then(
      (session) => session?.accessToken === accessToken,
      (error: Accounts.RequestError) => error.reason,
    )
    void result.finally(() => {
      settled = true
    })
    // A plugin reads the session after the call, so it waits for the authorization.
    const waited = accounts.test.settled()
    await expect
      .poll(
        async () =>
          settled ||
          ((await navigator.locks.query()).pending ?? []).some(
            (lock) => lock.name === `${name}:authorize`,
          ),
      )
      .toBe(true)
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken,
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    release()

    expect({ result: await result, waited: await waited })
      .toMatchInlineSnapshot(`
      {
        "result": true,
        "waited": true,
      }
    `)
  })

  test("settles the status that a restore's read left `pending` when a third-party authorize rejects with `rejected`", async () => {
    const memory = Store.memory()
    await memory.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]',
      {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    let release = () => {}
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      plugins: [
        Plugin.from({
          actions: (context) => ({
            held: () => context.session.get() !== undefined,
          }),
          // A restore, such as a redirect's callback, runs after the read of the stored session,
          // which sets no status.
          hooks: { restore: () => released },
          id: 'test',
        }),
      ],
      store: memory,
      url: 'http://127.0.0.1:9',
    })
    const restored = accounts.session.get()
    await expect.poll(() => accounts.test.held()).toBe(true)

    const reason = await accounts.authorize().then(
      () => undefined,
      (error: Accounts.RequestError) => error.reason,
    )
    const status = accounts.session.status.get().status
    release()
    await restored

    expect({ reason, status }).toMatchInlineSnapshot(`
      {
        "reason": "rejected",
        "status": "signedIn",
      }
    `)
  })

  test('returns the session for a resource that another context commits during a third-party authorize to a token read that overlaps it', async () => {
    const payload = Base64.fromString(
      JSON.stringify({
        aud: 'https://mcp.example/mcp',
        iss: 'http://127.0.0.1:9',
      }),
      { pad: false, url: true },
    )
    const accessToken = `header.${payload}.signature`
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const store = Store.memory()
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()
    let release = () => {}
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    // Another context, such as another tab, holds the authorization until it commits its session.
    await new Promise<void>((resolve) => {
      void navigator.locks.request(`${name}:authorize`, () => {
        resolve()
        return released
      })
    })

    const authorized = accounts.authorize().then(
      (session) => session?.accessToken === accessToken,
      (error: Accounts.RequestError) => error.reason,
    )
    const read = accounts.session.accessToken().then(
      (token) => token === accessToken,
      (error: Error) => error.name,
    )
    await expect
      .poll(async () =>
        ((await navigator.locks.query()).pending ?? []).some(
          (lock) => lock.name === `${name}:authorize`,
        ),
      )
      .toBe(true)
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken,
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    release()

    expect({ authorized: await authorized, read: await read })
      .toMatchInlineSnapshot(`
        {
          "authorized": true,
          "read": true,
        }
      `)
  })

  test('reads the store once for a third-party renewal that a read kept as renewing', async () => {
    const owner = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890123',
    )
    const accessKey = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890124',
    )
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const memory = Store.memory()
    let reads = 0
    const store: Store.Store = {
      ...memory,
      getItem: (key) => {
        if (key === name) reads++
        return memory.getItem(key)
      },
    }
    const keyAuthorization = await owner.signKeyAuthorization(
      { address: accessKey.address, type: 'secp256k1' },
      { chainId: 42431n, expiry: Math.floor(Date.now() / 1000) - 60 },
    )
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessKey: {
            account: owner.address,
            chainId: 42431,
            keyAuthorization: KeyAuthorization.toRpc(keyAuthorization),
            lifetime: 3600,
          },
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      store,
      url: 'http://127.0.0.1:9',
    })
    // A read finds the session expired and keeps it as the renewing session.
    await accounts.session.get()
    reads = 0

    const reason = await accounts.authorize().then(
      () => undefined,
      (error: Accounts.RequestError) => error.reason,
    )

    expect({ reads, reason }).toMatchInlineSnapshot(`
      {
        "reads": 1,
        "reason": "missing_key",
      }
    `)
  })

  test("sends no `skip_passkey` with `passkey: 'skip'` for the renewal of an access key that the sign-in named, and returns its refusal", async () => {
    const owner = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890123',
    )
    const privateKey =
      '0x0123456789012345678901234567890123456789012345678901234567890124'
    const accessKey = Account.fromSecp256k1(privateKey)
    const name =
      'tempo-id:session:["http://127.0.0.1:9","tempo-example-web",42431]'
    const store = Store.memory()
    const keyAuthorization = await owner.signKeyAuthorization(
      { address: accessKey.address, type: 'secp256k1' },
      { chainId: 42431n, expiry: Math.floor(Date.now() / 1000) - 60 },
    )
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessKey: {
            account: owner.address,
            chainId: 42431,
            keyAuthorization: KeyAuthorization.toRpc(keyAuthorization),
            lifetime: 3600,
            privateKey,
          },
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const sent: boolean[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'tempo-example-web',
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        if (new URL(String(input)).pathname !== '/v1/authorize')
          return Promise.resolve(new Response(null, { status: 404 }))
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        sent.push('skip_passkey' in body)
        return Promise.resolve(
          Response.json(
            { error: 'access_denied', reason: 'webauthn_required' },
            { status: 403 },
          ),
        )
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    // A read finds the session expired and keeps it as the renewing session.
    await accounts.session.get()

    const reason = await accounts.authorize({ passkey: 'skip' }).then(
      () => undefined,
      (error: Accounts.RequestError) => error.reason,
    )

    expect({ reason, sent }).toMatchInlineSnapshot(`
      {
        "reason": "webauthn_required",
        "sent": [
          false,
        ],
      }
    `)
  })
})

describe('connection.get', () => {
  test('throws SignedOutError, and sends no request, when a renewal commits another user while connection.get loads', async () => {
    const owner = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890123',
    )
    const accessKey = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890124',
    )
    const store = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const keyAuthorization = await owner.signKeyAuthorization(
      { address: accessKey.address, type: 'secp256k1' },
      { chainId: 42431n, expiry: Math.floor(Date.now() / 1000) - 60 },
    )
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessKey: {
            account: owner.address,
            chainId: 42431,
            keyAuthorization: KeyAuthorization.toRpc(keyAuthorization),
          },
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        requests.push(`${init?.method ?? 'GET'} ${String(input)}`)
        return globalThis.fetch(input, init)
      },
      plugins: [
        Plugin.from({
          actions: (context) => ({
            commit: (session: Session.Any) =>
              context.session.change().commit(session),
          }),
          id: 'test',
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    const other = Session.from({
      accessToken: 'other-access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      user: { email: 'other@example.com', id: 'user_2' },
    })
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const renewing = accounts.session.get({
      reauthorize: async () => {
        entered.resolve()
        await gate.promise
        return other
      },
    })
    await entered.promise

    // Start connection.get during the renewal, then commit the other user's session synchronously
    // before the lazy account actions import resolves.
    const pending = accounts.connection.get().catch((error: unknown) => error)
    const committed = accounts.test.commit(other)
    gate.resolve()
    await Promise.all([committed, renewing])
    const error = await pending

    expect({ error, requests }).toMatchInlineSnapshot(`
      {
        "error": [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
        "requests": [],
      }
    `)
  })

  test('refreshes once and retries with a fresh DPoP proof when Tempo ID refuses the live access token', async () => {
    const dpop = await Dpop.create()
    const jkt = Dpop.thumbprint(dpop)
    const requests: string[] = []
    let origin = ''
    let first = ''
    let second = ''
    const server = Http.createServer((request, response) => {
      const parsed = new URL(
        request.url ?? '/',
        `http://${request.headers.host}`,
      )
      const url = `${parsed.origin}${parsed.pathname}`
      const auth = String(request.headers.authorization ?? '')
      const proof = String(request.headers.dpop ?? '')
      const token = auth.startsWith('DPoP ') ? auth.slice(5) : undefined
      jwtVerify(proof, EmbeddedJWK, { typ: 'dpop+jwt' })
        .then(async ({ payload, protectedHeader }) => {
          const expectedAth = token
            ? Base64.fromBytes(Hash.sha256(Bytes.fromString(token)), {
                pad: false,
                url: true,
              })
            : undefined
          const bound =
            (await calculateJwkThumbprint(protectedHeader.jwk!)) === jkt &&
            payload.htm === request.method &&
            payload.htu === url &&
            payload.ath === expectedAth
          requests.push(
            `${request.method} ${parsed.pathname} scheme=${auth.split(' ')[0] || 'none'} token=${token === second ? 'v2' : token === first ? 'v1' : 'none'} bound=${bound}`,
          )
          response.setHeader('content-type', 'application/json')
          if (parsed.pathname === '/oauth2/token') {
            response.writeHead(200)
            return response.end(
              JSON.stringify({
                access_token: second,
                expires_in: 300,
                refresh_token: 'refresh-token-2',
                token_type: 'DPoP',
              }),
            )
          }
          if (token === first) {
            response.writeHead(401)
            return response.end(
              JSON.stringify({
                error: 'invalid_token',
                error_description: 'Invalid access token',
                reason: 'invalid_token',
              }),
            )
          }
          response.writeHead(200)
          response.end(
            JSON.stringify({
              accessKeys: [],
              app: { clientId: 'https://app.example.com', name: 'Example' },
            }),
          )
        })
        .catch(() => {
          requests.push(`${request.method} ${parsed.pathname} invalid proof`)
          response.writeHead(401).end()
        })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    origin = `http://127.0.0.1:${port}`
    const jwt = (version: number) =>
      [
        { alg: 'RS256', typ: 'at+jwt' },
        { aud: [origin], cnf: { jkt }, iss: origin, sub: 'user_1', version },
      ]
        .map((part) =>
          Base64.fromString(JSON.stringify(part), { pad: false, url: true }),
        )
        .concat('signature')
        .join('.')
    first = jwt(1)
    second = jwt(2)
    const memory = Store.memory()
    const name = `tempo-id:session:["${origin}","https://app.example.com",42431]`
    try {
      const accounts = Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        dpop,
        store: memory,
        url: origin,
      })
      await memory.setItem(name, {
        state: {
          session: Session.from({
            accessToken: first,
            expiresAt: Date.now() + 60 * 60 * 1000,
            refreshToken: 'refresh-token-1',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      })
      await accounts.session.get()

      const connection = await accounts.connection.get()

      expect({
        app: connection.app.name,
        requests,
        token: (await accounts.session.get())?.accessToken === second,
      }).toMatchInlineSnapshot(`
        {
          "app": "Example",
          "requests": [
            "GET /v1/connection scheme=DPoP token=v1 bound=true",
            "POST /oauth2/token scheme=none token=none bound=true",
            "GET /v1/connection scheme=DPoP token=v2 bound=true",
          ],
          "token": true,
        }
      `)
    } finally {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  })

  test('throws SignedOutError and signs out when Tempo ID refuses both the access token and the refresh token', async () => {
    const memory = Store.memory()
    const requests: string[] = []
    const server = Http.createServer((request, response) => {
      const parsed = new URL(
        request.url ?? '/',
        `http://${request.headers.host}`,
      )
      requests.push(`${request.method} ${parsed.pathname}`)
      response.setHeader('content-type', 'application/json')
      if (parsed.pathname === '/oauth2/token') {
        response.writeHead(400)
        return response.end(
          JSON.stringify({
            error: 'invalid_grant',
            error_description: 'invalid refresh token',
          }),
        )
      }
      response.writeHead(401)
      response.end(
        JSON.stringify({
          error: 'invalid_token',
          error_description: 'Invalid access token',
          reason: 'invalid_token',
        }),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const origin = `http://127.0.0.1:${port}`
    const name = `tempo-id:session:["${origin}","https://app.example.com",42431]`
    try {
      const accounts = Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        store: memory,
        url: origin,
      })
      await memory.setItem(name, {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      })
      await accounts.session.get()

      const error = await accounts.connection
        .get()
        .catch((error: unknown) => error)

      expect(error).toMatchInlineSnapshot(
        `[Accounts.SignedOutError: The client's account is signed out. Sign in before sending.]`,
      )
      expect({
        requests,
        status: accounts.session.status.get().status,
      }).toMatchInlineSnapshot(`
        {
          "requests": [
            "GET /v1/connection",
            "POST /oauth2/token",
          ],
          "status": "signedOut",
        }
      `)
    } finally {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  })

  test('skips refresh and retry when Tempo ID refuses a resource-audience access token', async () => {
    const memory = Store.memory()
    const requests: string[] = []
    const server = Http.createServer((request, response) => {
      const parsed = new URL(
        request.url ?? '/',
        `http://${request.headers.host}`,
      )
      requests.push(`${request.method} ${parsed.pathname}`)
      response.writeHead(401, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({
          error: 'invalid_token',
          error_description: 'Invalid access token',
          reason: 'invalid_token',
        }),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const origin = `http://127.0.0.1:${port}`
    const name = `tempo-id:session:["${origin}","https://app.example.com",42431]`
    const resourceToken = [
      { alg: 'RS256', typ: 'at+jwt' },
      { aud: ['https://api.example.com'], iss: origin, sub: 'user_1' },
    ]
      .map((part) =>
        Base64.fromString(JSON.stringify(part), { pad: false, url: true }),
      )
      .concat('signature')
      .join('.')
    try {
      const accounts = Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        store: memory,
        url: origin,
      })
      await memory.setItem(name, {
        state: {
          session: Session.from({
            accessToken: resourceToken,
            expiresAt: Date.now() + 60 * 60 * 1000,
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      })
      await accounts.session.get()

      const error = await accounts.connection
        .get()
        .catch((error: unknown) => error)

      expect({
        reason:
          error instanceof Accounts.RequestError ? error.reason : undefined,
        requests,
        status: accounts.session.status.get().status,
      }).toMatchInlineSnapshot(`
        {
          "reason": "invalid_token",
          "requests": [
            "GET /v1/connection",
          ],
          "status": "signedIn",
        }
      `)
    } finally {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  })

  test('rejects without deadlocking when an afterSignIn hook read is refused during refresh', async () => {
    const memory = Store.memory()
    const requests: string[] = []
    let origin = ''
    let second = ''
    const server = Http.createServer((request, response) => {
      const parsed = new URL(
        request.url ?? '/',
        `http://${request.headers.host}`,
      )
      requests.push(`${request.method} ${parsed.pathname}`)
      response.setHeader('content-type', 'application/json')
      if (parsed.pathname === '/oauth2/token') {
        response.writeHead(200)
        return response.end(
          JSON.stringify({
            access_token: second,
            expires_in: 300,
            refresh_token: 'refresh-token-2',
            token_type: 'Bearer',
          }),
        )
      }
      response.writeHead(401)
      response.end(
        JSON.stringify({
          error: 'invalid_token',
          error_description: 'Invalid access token',
          reason: 'invalid_token',
        }),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    origin = `http://127.0.0.1:${port}`
    const name = `tempo-id:session:["${origin}","https://app.example.com",42431]`
    const jwt = (version: number) =>
      [
        { alg: 'RS256', typ: 'at+jwt' },
        { aud: [origin], iss: origin, sub: 'user_1', version },
      ]
        .map((part) =>
          Base64.fromString(JSON.stringify(part), { pad: false, url: true }),
        )
        .concat('signature')
        .join('.')
    const first = jwt(1)
    second = jwt(2)
    let hookError: unknown
    let accounts!: ReturnType<typeof Accounts.create>
    try {
      accounts = Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        plugins: [
          Plugin.from({
            hooks: {
              afterSignIn: async () => {
                hookError = await accounts.connection
                  .get()
                  .catch((error: unknown) => error)
              },
            },
            id: 'probe',
          }),
        ],
        store: memory,
        url: origin,
      })
      await memory.setItem(name, {
        state: {
          session: Session.from({
            accessToken: first,
            expiresAt: Date.now() + 60 * 60 * 1000,
            refreshToken: 'refresh-token-1',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      })
      await accounts.session.get()

      await accounts.session.refresh()

      expect({
        reason:
          hookError instanceof Accounts.RequestError
            ? hookError.reason
            : undefined,
        requests,
      }).toMatchInlineSnapshot(`
        {
          "reason": "invalid_token",
          "requests": [
            "POST /oauth2/token",
            "GET /v1/connection",
          ],
        }
      `)
    } finally {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  })

  test('does not deadlock when an afterSignIn hook calls connection.get during a direct Refresh.refresh', async () => {
    const memory = Store.memory()
    const requests: string[] = []
    let origin = ''
    let second = ''
    const server = Http.createServer((request, response) => {
      const url = new URL(request.url!, origin)
      requests.push(`${request.method} ${url.pathname}`)
      response.setHeader('content-type', 'application/json')
      if (url.pathname === '/oauth2/token') {
        response.writeHead(200)
        return response.end(
          JSON.stringify({
            access_token: second,
            expires_in: 300,
            refresh_token: 'refresh-token-2',
            token_type: 'Bearer',
          }),
        )
      }
      response.writeHead(401)
      response.end(
        JSON.stringify({
          error: 'invalid_token',
          error_description: 'Invalid access token',
          reason: 'invalid_token',
        }),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    origin = `http://127.0.0.1:${port}`
    const name = `tempo-id:session:["${origin}","https://app.example.com",42431]`
    const jwt = (version: number) =>
      [
        { alg: 'RS256', typ: 'at+jwt' },
        { aud: [origin], iss: origin, sub: 'user_1', version },
      ]
        .map((part) =>
          Base64.fromString(JSON.stringify(part), { pad: false, url: true }),
        )
        .concat('signature')
        .join('.')
    const first = jwt(1)
    second = jwt(2)
    let hookError: unknown
    let pluginContext: Plugin.Context | undefined
    let accounts!: ReturnType<typeof Accounts.create>
    try {
      accounts = Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        plugins: [
          Plugin.from({
            hooks: {
              afterSignIn: async () => {
                hookError = await accounts.connection
                  .get()
                  .catch((error: unknown) => error)
              },
            },
            id: 'probe',
            setup(context) {
              pluginContext = context
            },
          }),
        ],
        store: memory,
        url: origin,
      })
      await memory.setItem(name, {
        state: {
          session: Session.from({
            accessToken: first,
            expiresAt: Date.now() + 60 * 60 * 1000,
            refreshToken: 'refresh-token-1',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      })
      await accounts.session.get()

      await Refresh.refresh(pluginContext!)

      expect({
        reason:
          hookError instanceof Accounts.RequestError
            ? hookError.reason
            : undefined,
        requests,
      }).toMatchInlineSnapshot(`
        {
          "reason": "invalid_token",
          "requests": [
            "POST /oauth2/token",
            "GET /v1/connection",
          ],
        }
      `)
    } finally {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  })

  test('retries across instances sharing a session lock when an afterSignIn hook calls connection.get on a second instance', async () => {
    const backing = Store.memory()
    const queues = new Map<string, Promise<void>>()
    const shared = Store.from({
      getItem: (key) => backing.getItem(key),
      lock: async (key, fn) => {
        const previous = queues.get(key) ?? Promise.resolve()
        let release!: () => void
        const next = new Promise<void>((resolve) => {
          release = resolve
        })
        const tail = previous.then(() => next)
        queues.set(key, tail)
        await previous
        try {
          return await fn()
        } finally {
          release()
          if (queues.get(key) === tail) queues.delete(key)
        }
      },
      removeItem: (key) => backing.removeItem(key),
      setItem: (key, value, options) => backing.setItem(key, value, options),
    })
    const requests: string[] = []
    let origin = ''
    let first = ''
    let second = ''
    const server = Http.createServer((request, response) => {
      const url = new URL(request.url!, origin)
      const auth = request.headers.authorization ?? ''
      const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
      requests.push(
        `${request.method} ${url.pathname} ${token === second ? 'v2' : token === first ? 'v1' : 'none'}`,
      )
      response.setHeader('content-type', 'application/json')
      if (url.pathname === '/oauth2/token') {
        response.writeHead(200)
        return response.end(
          JSON.stringify({
            access_token: second,
            expires_in: 300,
            refresh_token: 'refresh-token-2',
            token_type: 'Bearer',
          }),
        )
      }
      if (token === first) {
        response.writeHead(401)
        return response.end(
          JSON.stringify({
            error: 'invalid_token',
            error_description: 'Invalid access token',
            reason: 'invalid_token',
          }),
        )
      }
      response.writeHead(200)
      response.end(
        JSON.stringify({
          accessKeys: [],
          app: { clientId: 'https://app.example.com', name: 'Example' },
        }),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    origin = `http://127.0.0.1:${port}`
    const name = `tempo-id:session:["${origin}","https://app.example.com",42431]`
    const jwt = (version: number) =>
      [
        { alg: 'RS256', typ: 'at+jwt' },
        { aud: [origin], iss: origin, sub: 'user_1', version },
      ]
        .map((part) =>
          Base64.fromString(JSON.stringify(part), { pad: false, url: true }),
        )
        .concat('signature')
        .join('.')
    first = jwt(1)
    second = jwt(2)
    try {
      const secondInstance = Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        store: shared,
        url: origin,
      })
      let hookResult:
        | Awaited<ReturnType<typeof secondInstance.connection.get>>
        | undefined
      const firstInstance = Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        plugins: [
          Plugin.from({
            hooks: {
              afterSignIn: async () => {
                hookResult = await secondInstance.connection.get()
              },
            },
            id: 'probe',
          }),
        ],
        store: shared,
        url: origin,
      })
      await shared.setItem(name, {
        state: {
          session: Session.from({
            accessToken: first,
            expiresAt: Date.now() + 60 * 60 * 1000,
            refreshToken: 'refresh-token-1',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      })
      await Promise.all([
        firstInstance.session.get(),
        secondInstance.session.get(),
      ])

      await firstInstance.session.refresh()

      expect({
        app: hookResult?.app,
        requests,
      }).toMatchInlineSnapshot(`
        {
          "app": {
            "clientId": "https://app.example.com",
            "name": "Example",
          },
          "requests": [
            "POST /oauth2/token none",
            "GET /v1/connection v1",
            "POST /oauth2/token none",
            "GET /v1/connection v2",
          ],
        }
      `)
    } finally {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  })
})

describe('connection.disconnect', () => {
  test('refreshes once and retries without revoking the refreshed token again when Tempo ID refuses the live access token', async () => {
    const requests: string[] = []
    let origin = ''
    let first = ''
    let second = ''
    const server = Http.createServer((request, response) => {
      const parsed = new URL(
        request.url ?? '/',
        `http://${request.headers.host}`,
      )
      const auth = String(request.headers.authorization ?? '')
      requests.push(
        `${request.method} ${parsed.pathname} token=${auth.includes(second) ? 'v2' : auth.includes(first) ? 'v1' : 'none'}`,
      )
      response.setHeader('content-type', 'application/json')
      if (parsed.pathname === '/oauth2/token') {
        response.writeHead(200)
        return response.end(
          JSON.stringify({
            access_token: second,
            expires_in: 300,
            refresh_token: 'refresh-token-2',
            token_type: 'Bearer',
          }),
        )
      }
      if (
        parsed.pathname === '/v1/connection/disconnect' &&
        auth === `Bearer ${first}`
      ) {
        response.writeHead(401)
        return response.end(
          JSON.stringify({
            error: 'invalid_token',
            error_description: 'Invalid access token',
            reason: 'invalid_token',
          }),
        )
      }
      if (parsed.pathname === '/v1/connection/disconnect') {
        response.writeHead(200)
        return response.end(JSON.stringify({ remaining: [] }))
      }
      response.writeHead(200).end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    origin = `http://127.0.0.1:${port}`
    const jwt = (version: number) =>
      [
        { alg: 'RS256', typ: 'at+jwt' },
        { aud: [origin], iss: origin, sub: 'user_1', version },
      ]
        .map((part) =>
          Base64.fromString(JSON.stringify(part), { pad: false, url: true }),
        )
        .concat('signature')
        .join('.')
    first = jwt(1)
    second = jwt(2)
    const memory = Store.memory()
    const name = `tempo-id:session:["${origin}","https://app.example.com",42431]`
    try {
      const accounts = Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        store: memory,
        url: origin,
      })
      await memory.setItem(name, {
        state: {
          session: Session.from({
            accessToken: first,
            expiresAt: Date.now() + 60 * 60 * 1000,
            refreshToken: 'refresh-token-1',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      })
      await accounts.session.get()

      const result = await accounts.connection.disconnect()

      expect({
        remaining: result.remaining,
        requests,
        status: accounts.session.status.get().status,
      }).toMatchInlineSnapshot(`
        {
          "remaining": [],
          "requests": [
            "POST /v1/connection/disconnect token=v1",
            "POST /oauth2/token token=none",
            "POST /v1/connection/disconnect token=v2",
          ],
          "status": "signedOut",
        }
      `)
    } finally {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  })

  test('rejects with SignedOutError when signed out even if a sign-in commits concurrently', async () => {
    const memory = Store.memory()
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
      ],
      store: memory,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()

    const pending = accounts.connection
      .disconnect()
      .catch((error: unknown) => error)
    await accounts.test.commit(
      Session.from({
        accessToken: 'access-token',
        expiresAt: Date.now() + 60 * 60 * 1000,
        refreshToken: 'refresh-token',
        user: { email: 'user@example.com', id: 'user_1' },
      }),
    )
    const error = await pending

    expect({
      error,
      status: accounts.session.status.get().status,
    }).toMatchInlineSnapshot(`
      {
        "error": [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
        "status": "signedIn",
      }
    `)
  })
})

describe('connections.get', () => {
  test('returns the access keys of a connection that an earlier release stored as `keys`', async () => {
    const owner = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890123',
    )
    const accessKey = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890124',
    )
    const store = Store.memory()
    await store.setItem(
      'tempo-id:api:["https://api.example.com","https://app.example.com","user_1"]',
      {
        keys: [
          {
            account: owner.address,
            chainId: 42431,
            keyAuthorization: KeyAuthorization.toRpc(
              await owner.signKeyAuthorization(
                { address: accessKey.address, type: 'secp256k1' },
                { chainId: 42431n },
              ),
            ),
          },
        ],
      },
    )
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://api.example.com',
      connections: { resource: 'https://api.example.com', store },
      url: 'http://127.0.0.1:9',
    })

    const connection = await accounts.connections.get({
      clientId: 'https://app.example.com',
      userId: 'user_1',
    })

    expect({
      accessKey: connection?.accessKey.chainId,
      accessKeys: connection?.accessKeys.map((entry) => entry.chainId),
    }).toMatchInlineSnapshot(`
      {
        "accessKey": 42431,
        "accessKeys": [
          42431,
        ],
      }
    `)
  })
})

describe('create', () => {
  const name = 'tempo-id:session:["http://127.0.0.1:9","cli:acme-deploy",42431]'
  const before = process.env.TEMPO_HOME
  let home: string

  beforeEach(() => {
    home = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'accounts-'))
    process.env.TEMPO_HOME = home
  })

  afterEach(() => {
    if (before === undefined) delete process.env.TEMPO_HOME
    else process.env.TEMPO_HOME = before
    Fs.rmSync(home, { force: true, recursive: true })
  })

  /** Returns an instance whose `test.commit` commits a session, as a sign-in does. */
  function create(
    options: Pick<Accounts.create.Options, 'clientId' | 'resource' | 'store'>,
  ) {
    return Accounts.create({
      chain: 42431,
      plugins: [
        Plugin.from({
          actions: (context) => ({
            commit: (session: Session.Any) =>
              context.session.change().commit(session),
          }),
          id: 'test',
        }),
      ],
      url: 'http://127.0.0.1:9',
      ...options,
    })
  }

  /** Returns the files and folders under `TEMPO_HOME`, with the mode of each. */
  function files() {
    return (Fs.readdirSync(home, { recursive: true }) as string[])
      .sort()
      .map(
        (path) =>
          `${path} ${(Fs.statSync(Path.join(home, path)).mode & 0o777).toString(8)}`,
      )
  }

  const session = () =>
    Session.from({
      accessToken: 'access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      refreshToken: 'refresh-token',
      user: { email: 'user@example.com', id: 'user_1' },
    })

  test('saves a sign-in that a plugin commits with `stored`, which applies only to an update', async () => {
    const store = Store.memory()
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'cli:acme-deploy',
      plugins: [
        Plugin.from({
          actions: (context) => ({
            commit: (session: Session.Any) =>
              context.session.change({ stored: true }).commit(session),
          }),
          id: 'test',
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })

    await accounts.test.commit(session())

    expect(
      ((await store.getItem(name)) as { state: { session: Session.Any } }).state
        .session.refreshToken,
    ).toMatchInlineSnapshot(`"refresh-token"`)
  })

  test('throws for the `dpop` plugin without a store on an instance that keeps its session in `Store.file`, whose next run could not refresh the session', async () => {
    // Outside a browser, `dpop()` without a store creates a DPoP key for the process only.
    const plugin = await dpop()
    // `Store.memory` keeps the DPoP key as long as the process too.
    const memoryPlugin = await dpop({ store: Store.memory() })
    const errors = [
      // A `cli:` client ID keeps its session in the shared file by default.
      { clientId: 'cli:acme-deploy', plugins: [plugin] },
      { clientId: 'cli:acme-deploy', plugins: [plugin], store: Store.file() },
      { clientId: 'cli:acme-deploy', plugins: [memoryPlugin] },
      // A plugin's store, such as the `expo` preset's, keeps the session across runs too.
      {
        clientId: 'cli:acme-deploy',
        plugins: [
          Plugin.from({
            config: () => ({ store: Store.file() }),
            id: 'platform',
          }),
          plugin,
        ],
      },
    ].map((options) => {
      try {
        Accounts.create({
          chain: 42431,
          url: 'http://127.0.0.1:9',
          ...options,
        })
        return undefined
      } catch (error) {
        return `${(error as Error).name}: ${(error as Error).message}`
      }
    })

    // A store that lasts as long as the process, or none, keeps the session no longer than the key.
    const memory = Accounts.create({
      chain: 42431,
      clientId: 'cli:acme-deploy',
      plugins: [plugin],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    const none = Accounts.create({
      chain: 42431,
      clientId: 'cli:acme-deploy',
      plugins: [plugin],
      store: false,
      url: 'http://127.0.0.1:9',
    })

    // With the file passed to the plugin, each run holds the DPoP key that bound the session.
    const runs = await Promise.all(
      [0, 1].map(async () =>
        Accounts.create({
          chain: 42431,
          clientId: 'cli:acme-deploy',
          plugins: [await dpop({ store: Store.file() })],
          url: 'http://127.0.0.1:9',
        }),
      ),
    )

    expect({
      errors,
      memory: Boolean(memory.config.dpop),
      none: Boolean(none.config.dpop),
      same:
        Dpop.thumbprint(runs[0]!.config.dpop!) ===
        Dpop.thumbprint(runs[1]!.config.dpop!),
    }).toMatchInlineSnapshot(`
      {
        "errors": [
          "TypeError: Conflicting options: the \`dpop\` plugin holds a DPoP key that lasts as long as the process, but the instance keeps its session in a store across runs, such as the file of a \`cli:\` client ID, so the next run could not refresh the session. Pass the instance's store to the plugin, such as \`dpop({ store: Store.file() })\` for a \`cli:\` client ID.",
          "TypeError: Conflicting options: the \`dpop\` plugin holds a DPoP key that lasts as long as the process, but the instance keeps its session in a store across runs, such as the file of a \`cli:\` client ID, so the next run could not refresh the session. Pass the instance's store to the plugin, such as \`dpop({ store: Store.file() })\` for a \`cli:\` client ID.",
          "TypeError: Conflicting options: the \`dpop\` plugin holds a DPoP key that lasts as long as the process, but the instance keeps its session in a store across runs, such as the file of a \`cli:\` client ID, so the next run could not refresh the session. Pass the instance's store to the plugin, such as \`dpop({ store: Store.file() })\` for a \`cli:\` client ID.",
          "TypeError: Conflicting options: the \`dpop\` plugin holds a DPoP key that lasts as long as the process, but the instance keeps its session in a store across runs, such as the file of a \`cli:\` client ID, so the next run could not refresh the session. Pass the instance's store to the plugin, such as \`dpop({ store: Store.file() })\` for a \`cli:\` client ID.",
        ],
        "memory": true,
        "none": true,
        "same": true,
      }
    `)
  })

  test('throws for a DPoP key of the process on an instance that keeps its session in a shared or durable store, whose next run could not refresh the session', async () => {
    const database = new PGlite()
    const shared = Store.postgres({
      query: (text, values) => database.query(text, [...values]),
    })
    // The storage of a Durable Object keeps its values across restarts, as this store states.
    const durable = Store.from({ ...Store.memory(), durable: true })
    // A database keeps no private key, so the plugin creates one for the process, also with `store`.
    const plugins = {
      none: await dpop(),
      shared: await dpop({ store: shared }),
    }
    const create = (options: Partial<Accounts.create.Options>) =>
      Accounts.create({
        chain: 42431,
        clientId: 'cli:acme-deploy',
        url: 'http://127.0.0.1:9',
        ...options,
      })
    const attempt = (options: Partial<Accounts.create.Options>) => {
      try {
        create(options)
        return undefined
      } catch (error) {
        return String(error)
      }
    }

    // A DPoP key that each run loads, such as from a secret, refreshes the session of each run.
    const created = await Dpop.create({ extractable: true })
    const jwk = await crypto.subtle.exportKey('jwk', created.privateKey)
    const loaded = create({ dpop: await Dpop.fromJwk(jwk), store: shared })
    await database.close()

    expect({
      durable: attempt({ plugins: [plugins.none], store: durable }),
      loaded: Dpop.thumbprint(loaded.config.dpop!) === Dpop.thumbprint(created),
      shared: attempt({ plugins: [plugins.none], store: shared }),
      sharedInPlugin: attempt({ plugins: [plugins.shared], store: shared }),
    }).toMatchInlineSnapshot(`
      {
        "durable": "TypeError: Conflicting options: the \`dpop\` plugin holds a DPoP key that lasts as long as the process, but the instance keeps its session in a store across runs, such as the file of a \`cli:\` client ID, so the next run could not refresh the session. Pass the instance's store to the plugin, such as \`dpop({ store: Store.file() })\` for a \`cli:\` client ID.",
        "loaded": true,
        "shared": "TypeError: Conflicting options: the DPoP key lasts as long as the process, but the instance keeps its session in a shared store, such as a database, which keeps no private key, so the next run could not refresh the session. Set \`dpop\` to a DPoP key that each run loads, such as with \`Dpop.fromJwk\` from a secret.",
        "sharedInPlugin": "TypeError: Conflicting options: the DPoP key lasts as long as the process, but the instance keeps its session in a shared store, such as a database, which keeps no private key, so the next run could not refresh the session. Set \`dpop\` to a DPoP key that each run loads, such as with \`Dpop.fromJwk\` from a secret.",
      }
    `)
  })

  test('keeps the session of a `cli:` client ID without a store in the shared file of `TEMPO_HOME`, which a later instance restores', async () => {
    const first = create({ clientId: 'cli:acme-deploy' })
    await first.test.commit(session())

    // A later run of the CLI is a new instance, which holds nothing but the file.
    const restored = await create({ clientId: 'cli:acme-deploy' }).session.get()

    expect({
      files: files(),
      keys: Object.keys(
        JSON.parse(
          Fs.readFileSync(Path.join(home, 'id', 'store.json'), 'utf8'),
        ),
      ),
      refreshToken: restored?.refreshToken,
      user: restored?.user,
    }).toMatchInlineSnapshot(`
      {
        "files": [
          "id 700",
          "id/store.json 600",
        ],
        "keys": [
          "tempo-id:session:["http://127.0.0.1:9","cli:acme-deploy",42431]",
        ],
        "refreshToken": "refresh-token",
        "user": {
          "email": "user@example.com",
          "id": "user_1",
        },
      }
    `)
  })

  test('keeps the sessions of two CLIs in the one file, each under its own client ID', async () => {
    await create({ clientId: 'cli:acme-deploy' }).test.commit(session())
    await create({ clientId: 'cli:acme-status' }).test.commit(
      Session.from({
        ...session(),
        user: { email: 'other@example.com', id: 'user_2' },
      }),
    )

    const [deploy, status] = await Promise.all([
      create({ clientId: 'cli:acme-deploy' }).session.get(),
      create({ clientId: 'cli:acme-status' }).session.get(),
    ])

    expect({
      deploy: deploy?.user?.email,
      files: files(),
      status: status?.user?.email,
    }).toMatchInlineSnapshot(`
      {
        "deploy": "user@example.com",
        "files": [
          "id 700",
          "id/store.json 600",
        ],
        "status": "other@example.com",
      }
    `)
  })

  test('keeps sessions for different configured resources apart in a shared store and shares equivalent resource sets', async () => {
    const entry = (accessToken: string) =>
      Session.from({
        ...session(),
        accessToken,
        refreshToken: `refresh-${accessToken}`,
      })
    await create({
      clientId: 'cli:mcp-example',
      resource: 'https://mcp-a.example/mcp',
    }).test.commit(entry('token-a'))
    await create({
      clientId: 'cli:mcp-example',
      resource: 'https://mcp-b.example/mcp',
    }).test.commit(entry('token-b'))
    await create({
      clientId: 'cli:mcp-example',
      resource: ['https://mcp-a.example/mcp', 'https://mcp-b.example/mcp'],
    }).test.commit(entry('token-ab'))

    const [mcpA, mcpAArray, mcpB, multiBA, plain] = await Promise.all([
      create({
        clientId: 'cli:mcp-example',
        resource: 'https://mcp-a.example/mcp',
      }).session.get(),
      create({
        clientId: 'cli:mcp-example',
        resource: ['https://mcp-a.example/mcp'],
      }).session.get(),
      create({
        clientId: 'cli:mcp-example',
        resource: 'https://mcp-b.example/mcp',
      }).session.get(),
      create({
        clientId: 'cli:mcp-example',
        resource: ['https://mcp-b.example/mcp', 'https://mcp-a.example/mcp'],
      }).session.get(),
      create({
        clientId: 'cli:mcp-example',
      }).session.get(),
    ])

    expect({
      mcpA: mcpA?.accessToken,
      mcpAArray: mcpAArray?.accessToken,
      mcpB: mcpB?.accessToken,
      multiBA: multiBA?.accessToken,
      plain: plain?.accessToken,
    }).toMatchInlineSnapshot(`
      {
        "mcpA": "token-a",
        "mcpAArray": "token-a",
        "mcpB": "token-b",
        "multiBA": "token-ab",
        "plain": undefined,
      }
    `)
  })

  test('removes the session from the shared file at a sign-out of a later instance', async () => {
    await create({ clientId: 'cli:acme-deploy' }).test.commit(session())
    const before = await create({ clientId: 'cli:acme-deploy' }).session.get()

    // Nothing listens at the URL, so the revocation rejects with a network error.
    await create({ clientId: 'cli:acme-deploy' })
      .signOut()
      .catch(() => undefined)

    expect({
      after: await create({ clientId: 'cli:acme-deploy' }).session.get(),
      before: before?.user?.email,
    }).toMatchInlineSnapshot(`
      {
        "after": undefined,
        "before": "user@example.com",
      }
    `)
  })

  test('empties at once the sessions of the other instances in the process on the shared file, at a sign-out of a `cli:` instance without a store', async () => {
    await create({ clientId: 'cli:acme-deploy' }).test.commit(session())
    const first = create({ clientId: 'cli:acme-deploy' })
    const second = create({ clientId: 'cli:acme-deploy' })
    // An instance on `Store.file()` holds the same file, so it hears the sign-out too.
    const third = create({ clientId: 'cli:acme-deploy', store: Store.file() })
    await Promise.all([
      first.session.get(),
      second.session.get(),
      third.session.get(),
    ])

    // Nothing listens at the URL, so the revocation rejects with a network error. The other
    // instances read no file before their next refresh, so only a message tells them of the
    // sign-out.
    await first.signOut().catch(() => undefined)
    await expect
      .poll(
        () => [
          second.session.status.get().status,
          third.session.status.get().status,
        ],
        { timeout: 1_000 },
      )
      .toEqual(['signedOut', 'signedOut'])

    expect({
      second: await second.session.get(),
      third: await third.session.get(),
    }).toMatchInlineSnapshot(`
      {
        "second": undefined,
        "third": undefined,
      }
    `)
  })

  test('empties at once the session of an instance on `Store.file()`, at a sign-out of a `cli:` instance without a store, for a `TEMPO_HOME` that starts with `~/`', async () => {
    const folder = Fs.mkdtempSync(Path.join(Os.homedir(), '.accounts-test-'))
    process.env.TEMPO_HOME = `~/${Path.relative(Os.homedir(), folder)}`
    try {
      await create({ clientId: 'cli:acme-deploy' }).test.commit(session())
      const first = create({ clientId: 'cli:acme-deploy' })
      const second = create({
        clientId: 'cli:acme-deploy',
        store: Store.file(),
      })
      await Promise.all([first.session.get(), second.session.get()])

      // Nothing listens at the URL, so the revocation rejects with a network error.
      await first.signOut().catch(() => undefined)
      await expect
        .poll(() => second.session.status.get().status, { timeout: 1_000 })
        .toBe('signedOut')

      expect(await second.session.get()).toMatchInlineSnapshot(`undefined`)
    } finally {
      Fs.rmSync(folder, { force: true, recursive: true })
    }
  })

  test('holds no session, and writes no file, for a registered client ID without a store, as a backend creates it', async () => {
    const accounts = create({ clientId: 'client_0123456789abcdef' })
    await accounts.test.commit(session())

    expect({
      files: files(),
      session: await accounts.session.get(),
      store: accounts.config.store,
    }).toMatchInlineSnapshot(`
      {
        "files": [],
        "session": undefined,
        "store": undefined,
      }
    `)
  })

  test('holds no session, and writes no file, for a `cli:` client ID with `store: false`, as a service of many users creates it', async () => {
    const accounts = create({ clientId: 'cli:acme-deploy', store: false })
    await accounts.test.commit(session())

    expect({
      files: files(),
      later: await create({ clientId: 'cli:acme-deploy' }).session.get(),
      session: await accounts.session.get(),
      store: accounts.config.store,
    }).toMatchInlineSnapshot(`
      {
        "files": [],
        "later": undefined,
        "session": undefined,
        "store": undefined,
      }
    `)
  })

  test('saves to the given store, and writes no file, for a `cli:` client ID with a store', async () => {
    const store = Store.memory()
    const accounts = create({ clientId: 'cli:acme-deploy', store })
    await accounts.test.commit(session())

    expect({
      files: files(),
      given: accounts.config.store === store,
      saved: (await store.getItem(name)) !== undefined,
    }).toMatchInlineSnapshot(`
      {
        "files": [],
        "given": true,
        "saved": true,
      }
    `)
  })

  test('adds no plugin, and the root entry adds the `dialog`, `funding`, and `mpp` plugins that `plugins` lacks', () => {
    const options = {
      chain: 42431,
      clientId: 'example',
      plugins: [Plugin.from({ actions: () => ({}), id: 'test' })],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    } satisfies Accounts.create.Options
    const names = ['dialog', 'fetch', 'funding', 'mpp', 'test']

    const lite = Accounts.create(options)
    const root = DefaultAccounts.create(options)

    expect({
      lite: names.filter((name) => name in lite),
      root: names.filter((name) => name in root),
    }).toMatchInlineSnapshot(`
      {
        "lite": [
          "test",
        ],
        "root": [
          "dialog",
          "fetch",
          "funding",
          "mpp",
          "test",
        ],
      }
    `)
  })

  test('holds `fetch` and `mpp` of the `mpp` plugin without one in `plugins`, which load the plugin at the first request', async () => {
    const accounts = DefaultAccounts.create({
      chain: 42431,
      clientId: 'example',
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    const errors = await Promise.all([
      accounts.fetch('http://127.0.0.1:9/fortune').then(
        () => 'sent',
        (error: Error) => error.name,
      ),
      accounts
        .mpp({ maxAmount: '1' })
        .fetch('http://127.0.0.1:9/fortune')
        .then(
          () => 'sent',
          (error: Error) => error.name,
        ),
    ])

    // The loaded plugin reads the stored session before it sends a request.
    expect(errors).toMatchInlineSnapshot(`
      [
        "Accounts.SignedOutError",
        "Accounts.SignedOutError",
      ]
    `)
    expect(accounts.mpp.session().state).toMatchInlineSnapshot(`
      {
        "status": "idle",
      }
    `)
  })

  test('ends a session manager of the default `mpp` plugin at a change of user or of access key before its first request, so it never pays with another access key', async () => {
    const accounts = DefaultAccounts.create({
      chain: 42431,
      clientId: 'example',
      plugins: [
        Plugin.from({
          actions: (context) => ({
            commit: (session: Session.Any) =>
              context.session.change().commit(session),
          }),
          id: 'test',
        }),
      ],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    /** Returns a session of `id` whose access key spends any token on Tempo testnet. */
    const signedIn = async (id: string) => {
      const owner = Account.fromSecp256k1(Secp256k1.randomPrivateKey())
      const privateKey = Secp256k1.randomPrivateKey()
      const accessKey = Account.fromSecp256k1(privateKey, { access: owner })
      return Session.from({
        accessKey: {
          account: owner.address,
          chainId: 42431,
          keyAuthorization: KeyAuthorization.toRpc(
            await owner.signKeyAuthorization(accessKey, {
              chainId: 42431n,
              expiry: Math.floor(Date.now() / 1000) + 86_400,
            }),
          ),
          privateKey,
        },
        accessToken: 'access-token',
        expiresAt: Date.now() + 3_600_000,
        user: { email: `${id}@example.com`, id },
      })
    }
    /** Returns the outcome of the first request of a manager created before a sign-in of `id`. */
    const refused = async (id: string) => {
      await accounts.test.commit(await signedIn('user_1'))
      const manager = accounts.mpp.session()

      await accounts.test.commit(await signedIn(id))
      return manager.fetch('http://127.0.0.1:9/stream').then(
        () => 'sent',
        (error: Error) => error.name,
      )
    }

    // Neither manager sends a request with the later access key.
    expect({
      otherKey: await refused('user_1'),
      otherUser: await refused('user_2'),
    }).toMatchInlineSnapshot(`
      {
        "otherKey": "Accounts.SignedOutError",
        "otherUser": "Accounts.SignedOutError",
      }
    `)
  })

  test('keeps the client secret out of a log or JSON of the instance and its `config`', () => {
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'client_acme',
      clientSecret: 'cs_secret',
      url: 'http://127.0.0.1:9',
    })

    const logged = [
      Util.inspect(accounts, { depth: Number.POSITIVE_INFINITY }),
      Util.inspect(accounts.config),
      JSON.stringify(accounts),
      JSON.stringify(accounts.config),
    ]

    expect(
      logged.some((value) => value.includes('cs_secret')),
    ).toMatchInlineSnapshot(`false`)
    expect(JSON.stringify(accounts.config)).toMatchInlineSnapshot(
      `"{"clientId":"client_acme","clientSecret":"[redacted]","chainId":42431,"scope":"openid email offline_access","url":"http://127.0.0.1:9"}"`,
    )
    expect(accounts.config.clientSecret).toMatchInlineSnapshot(`"cs_secret"`)
  })

  test('keeps a client secret set after creation, or on a descriptor copy, out of a log or JSON of `config`', () => {
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'client_acme',
      url: 'http://127.0.0.1:9',
    })
    accounts.config.clientSecret = 'cs_later'
    const copy = Object.defineProperties(
      {} as Accounts.Config,
      Object.getOwnPropertyDescriptors(accounts.config),
    )
    copy.clientSecret = 'cs_copy'

    const logged = [
      Util.inspect(accounts.config),
      JSON.stringify(accounts.config),
      Util.inspect(copy),
      JSON.stringify(copy),
    ]

    expect(
      logged.some(
        (value) => value.includes('cs_later') || value.includes('cs_copy'),
      ),
    ).toMatchInlineSnapshot(`false`)
    expect(
      Util.inspect({ config: { nested: accounts.config } }, { depth: 1 }),
    ).toMatchInlineSnapshot(`"{ config: { nested: [Object] } }"`)
  })

  test('keeps circular detection in a log or JSON of a `config` that reaches itself', () => {
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'client_acme',
      clientSecret: 'cs_secret',
      url: 'http://127.0.0.1:9',
    })
    const config = Object.assign(accounts.config, { self: accounts.config })

    const json = (() => {
      try {
        return JSON.stringify(config)
      } catch (error) {
        return (error as Error).name
      }
    })()

    expect(json).toMatchInlineSnapshot(`"TypeError"`)
    expect(
      Util.inspect(config).includes('[Circular *1]'),
    ).toMatchInlineSnapshot(`true`)
  })

  test('lets a plugin replace the `toJSON` of `config`', () => {
    const plugin = Plugin.from({
      actions: (context) => {
        Object.assign(context.config, {
          toJSON: () => ({ clientId: context.config.clientId }),
        })
        return {}
      },
      id: 'json',
    })

    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'client_acme',
      clientSecret: 'cs_secret',
      plugins: [plugin],
      url: 'http://127.0.0.1:9',
    })

    expect(JSON.stringify(accounts.config)).toMatchInlineSnapshot(
      `"{"clientId":"client_acme"}"`,
    )
  })

  test('gives plugins `config.account` of `account: false`, no default access key for `account: false` or `accessKey: false`, and the default access key without either', () => {
    const resolve = (options: Accounts.create.Options) => {
      let seen: unknown[] = []
      Accounts.create({
        ...options,
        clientId: 'client_acme',
        plugins: [
          Plugin.from({
            actions: (context) => {
              seen = [context.config.account, context.defaultAccessKey()]
              return {}
            },
            id: 'probe',
          }),
        ],
        store: false,
      })
      return seen
    }

    expect([
      resolve({}),
      resolve({ accessKey: false }),
      resolve({ account: false }),
    ]).toMatchInlineSnapshot(`
      [
        [
          undefined,
          {
            "expiry": "1d",
            "limits": [
              {
                "limit": "5",
                "token": "ousd",
              },
            ],
          },
        ],
        [
          undefined,
          undefined,
        ],
        [
          false,
          undefined,
        ],
      ]
    `)
  })

  test('throws a TypeError for `accessKey` beside `account: false`, which the type refuses too', () => {
    const typed = () =>
      Accounts.create({
        accessKey: { limits: [] },
        // @ts-expect-error An access key acts for a Tempo Account.
        account: false,
        clientId: 'client_acme',
        store: false,
      })
    const create = (accessKey: object | false) => () =>
      Accounts.create({
        ...({
          accessKey,
          account: false,
        } as unknown as Accounts.create.Options),
        clientId: 'client_acme',
        store: false,
      })

    expect(typed).toThrow(TypeError)
    expect(create(() => undefined)).toThrow(TypeError)
    expect(create(false)).toThrow(TypeError)
  })

  test('throws for `handler.relay` without the `relay` plugin, whose route would answer each fill with 404', async () => {
    const create = (plugins: readonly Plugin.Option[]) =>
      Accounts.create({
        clientId: 'https://app.example',
        handler: { relay: true },
        plugins,
        store: false,
      })

    const error = (() => {
      try {
        create([])
        return undefined
      } catch (error) {
        return String(error)
      }
    })()
    const response = await create([
      relay({ apiKey: 'tempo:sk:test', verify: false }),
    ]).handler.fetch(new Request('https://app.example/api/relay'))

    expect(error).toMatchInlineSnapshot(
      `"Error: Invalid \`handler.relay\`: \`plugins\` holds no \`relay\` plugin, so the handler answers each relay request with 404. Add \`relay()\` to \`plugins\`, or remove \`handler.relay\`."`,
    )
    expect(response.status).toMatchInlineSnapshot(`405`)
  })

  test('throws for a `handler.basePath` without `connections.metadata` that does not start with / or that URL parsing changes, whose routes would match no request', () => {
    const results = [
      '',
      '/accounts/',
      '//accounts',
      'accounts',
      '/api/../accounts',
      '/api/%2e%2e/accounts',
      '/./accounts',
      '/api\\accounts',
      '/my accounts',
    ].map((basePath) => {
      try {
        Accounts.create({
          clientId: 'https://app.example',
          handler: { basePath },
          store: false,
        })
        return 'created'
      } catch (error) {
        return (error as Error).message
      }
    })

    expect(results).toMatchInlineSnapshot(`
      [
        "created",
        "created",
        "created",
        "Invalid \`handler.basePath\`: accounts does not start with /. Use a \`basePath\` that starts with /, such as /api.",
        "Invalid \`handler.basePath\`: /api/../accounts changes when a URL parses it, as with a . or .. segment, an encoded dot, or a backslash. Use a \`basePath\` without them, such as /api.",
        "Invalid \`handler.basePath\`: /api/%2e%2e/accounts changes when a URL parses it, as with a . or .. segment, an encoded dot, or a backslash. Use a \`basePath\` without them, such as /api.",
        "Invalid \`handler.basePath\`: /./accounts changes when a URL parses it, as with a . or .. segment, an encoded dot, or a backslash. Use a \`basePath\` without them, such as /api.",
        "Invalid \`handler.basePath\`: /api\\accounts changes when a URL parses it, as with a . or .. segment, an encoded dot, or a backslash. Use a \`basePath\` without them, such as /api.",
        "Invalid \`handler.basePath\`: /my accounts changes when a URL parses it, as with a . or .. segment, an encoded dot, or a backslash. Use a \`basePath\` without them, such as /api.",
      ]
    `)
  })

  test('throws ChainNameInvalidError for a `chain` that names no chain, such as an environment variable', () => {
    const errors = ['localnet', '1337', 'Testnet'].map((chain) => {
      try {
        return Accounts.from({ chain: chain as never, clientId: 'client_acme' })
          .chainId
      } catch (error) {
        return String(error)
      }
    })

    expect(errors).toMatchInlineSnapshot(`
      [
        "Accounts.ChainNameInvalidError: Invalid chain: "localnet" names no chain. Pass \`mainnet\`, \`testnet\`, or the chain's ID as a number.",
        "Accounts.ChainNameInvalidError: Invalid chain: "1337" names no chain. Pass \`mainnet\`, \`testnet\`, or the chain's ID as a number.",
        "Accounts.ChainNameInvalidError: Invalid chain: "Testnet" names no chain. Pass \`mainnet\`, \`testnet\`, or the chain's ID as a number.",
      ]
    `)
    expect(
      Accounts.from({ chain: 'testnet', clientId: 'client_acme' }).chainId,
    ).toMatchInlineSnapshot(`42431`)
    expect(
      Accounts.from({ chain: null as never, clientId: 'client_acme' }).chainId,
    ).toMatchInlineSnapshot(`4217`)
  })

  test('keeps an own `__proto__` member as a member of a log or JSON of `config`', () => {
    const config = Accounts.from({
      clientId: 'client_acme',
      clientSecret: 'cs_secret',
      ...JSON.parse('{"__proto__":{"scope":"readonly"}}'),
    })

    const json = JSON.stringify(config)

    expect(json).toMatchInlineSnapshot(
      `"{"clientId":"client_acme","clientSecret":"[redacted]","__proto__":{"scope":"readonly"},"chainId":4217,"scope":"openid email offline_access","url":"https://id.tempo.xyz"}"`,
    )
    expect(Util.inspect(config).includes('cs_secret')).toMatchInlineSnapshot(
      `false`,
    )
  })

  test('keeps the client secret and the private scalar of a DPoP key out of a log or JSON of `Accounts.from`', async () => {
    const pair = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify'],
    )
    const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey)
    const config = Accounts.from({
      clientId: 'client_acme',
      clientSecret: 'cs_secret',
      dpop: {
        jwk: {
          crv: jwk.crv!,
          d: jwk.d!,
          kty: jwk.kty!,
          x: jwk.x!,
          y: jwk.y!,
        } as never,
        privateKey: pair.privateKey,
      },
    })

    const logged = [
      Util.inspect(config, { depth: Number.POSITIVE_INFINITY }),
      JSON.stringify(config),
    ]

    expect(
      logged.some(
        (value) => value.includes('cs_secret') || value.includes(jwk.d!),
      ),
    ).toMatchInlineSnapshot(`false`)
    expect(Object.keys(JSON.parse(JSON.stringify(config)).dpop.jwk))
      .toMatchInlineSnapshot(`
      [
        "crv",
        "kty",
        "x",
        "y",
      ]
    `)
    expect(config.clientSecret).toMatchInlineSnapshot(`"cs_secret"`)
  })
})

describe('pay', () => {
  test('aborts while a headless payment waits for a second read of an empty store', async () => {
    const memory = Store.memory()
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const controller = new AbortController()
    let phase: 'load' | 'pay' = 'load'
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'client_1',
      store: Store.from({
        getItem: async (key) => {
          if (phase === 'pay' && key.startsWith('tempo-id:session:')) {
            entered.resolve()
            await gate.promise
          }
          return memory.getItem(key)
        },
        removeItem: (key) => memory.removeItem(key),
        setItem: (key, value, options) => memory.setItem(key, value, options),
      }),
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()

    phase = 'pay'
    const result = accounts
      .pay({
        amount: '1',
        signal: controller.signal,
        to: '0x0000000000000000000000000000000000000001',
        token: 'pathusd',
      })
      .catch((error: unknown) => error)
    try {
      await entered.promise
      controller.abort('cancelled')
      expect(await result).toMatchInlineSnapshot(`"cancelled"`)
    } finally {
      gate.resolve()
    }
  })

  test('pays from the guest session that another instance on the store starts after an empty read', async () => {
    const store = Store.memory()
    const requests: string[] = []
    const instance = () =>
      Accounts.create({
        chain: 1337,
        clientId: 'client_1',
        fetch: (input, init) => {
          requests.push(new URL(new Request(input, init).url).pathname)
          return Promise.resolve(Response.json({}, { status: 400 }))
        },
        guest: true,
        plugins: [
          Plugin.from({
            actions: (context) => ({
              guest: () =>
                SignIn.guest(context, { change: context.session.change() }),
            }),
            id: 'test',
          }),
          viem(),
        ],
        // Processes share the store without messages between them.
        store: Store.from({
          getItem: (key) => store.getItem(key),
          removeItem: (key) => store.removeItem(key),
          setItem: (key, value, options) => store.setItem(key, value, options),
        }),
        url: 'http://127.0.0.1:9',
      })
    const accounts = instance()
    await accounts.session.get()
    await instance().test.guest()

    const error = await accounts
      .pay({
        amount: '1',
        to: '0x0000000000000000000000000000000000000001',
        token: 'pathusd',
      })
      .catch((error: Error) => error.name)

    expect(error).toMatchInlineSnapshot(`"Accounts.RequestError"`)
    expect(requests).toMatchInlineSnapshot(`
      [
        "/i/guest/pay",
      ]
    `)
  })

  test('sends a payment of a named account through a plugin while the store fails', async () => {
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'client_1',
      plugins: [
        Plugin.from({
          hooks: {
            pay: () => {
              throw new Error('the plugin received the payment')
            },
          },
          id: 'app',
        }),
      ],
      store: Store.from({
        getItem: () => Promise.reject(new Error('the store failed')),
        removeItem: () => Promise.resolve(),
        setItem: () => Promise.resolve(),
      }),
      url: 'http://127.0.0.1:9',
    })

    await expect(
      accounts.pay({
        account: '0x0000000000000000000000000000000000000002',
        amount: '1',
        to: '0x0000000000000000000000000000000000000001',
        token: 'pathusd',
      }),
    ).rejects.toThrowErrorMatchingInlineSnapshot(
      `[Error: the plugin received the payment]`,
    )
  })

  test('reads the store once for two payments that share its unfinished first read', async () => {
    const memory = Store.memory()
    const gate = Promise.withResolvers<void>()
    const reads: string[] = []
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'client_1',
      store: Store.from({
        getItem: async (key) => {
          if (key.startsWith('tempo-id:session:')) {
            reads.push(key)
            await gate.promise
          }
          return memory.getItem(key)
        },
        removeItem: (key) => memory.removeItem(key),
        setItem: (key, value, options) => memory.setItem(key, value, options),
      }),
      url: 'http://127.0.0.1:9',
    })
    const pay = () =>
      accounts
        .pay({
          amount: '1',
          to: '0x0000000000000000000000000000000000000001',
          token: 'pathusd',
        })
        .catch((error: Error) => error.name)

    const payments = Promise.all([pay(), pay()])
    gate.resolve()

    expect(await payments).toMatchInlineSnapshot(`
      [
        "Accounts.SignedOutError",
        "Accounts.SignedOutError",
      ]
    `)
    expect(reads).toMatchInlineSnapshot(`
      [
        "tempo-id:session:["http://127.0.0.1:9","client_1",1337]",
        "tempo-id:session:["http://127.0.0.1:9","client_1",1337]:chain",
      ]
    `)
  })

  test.each([
    'account',
    'expired',
    'hook',
    'pending',
    'relay',
    'retryOff',
    'revoked',
    'signedOut',
    'switched',
    'wagmi',
  ] as const)(
    'checks payment after another instance on the store signs in for the same account: %s',
    async (state) => {
      const chainId = 1337
      const owner = Secp256k1.randomPrivateKey()
      const signIn = (options: { expiresAt: number; expiry: number }) => {
        const privateKey = Secp256k1.randomPrivateKey()
        const authorization = KeyAuthorization.from({
          address: Address.fromPublicKey(
            Secp256k1.getPublicKey({ privateKey }),
          ),
          chainId: BigInt(chainId),
          expiry: options.expiry,
          type: 'secp256k1',
        })
        const signature = Secp256k1.sign({
          payload: KeyAuthorization.getSignPayload(authorization),
          privateKey: owner,
        })
        return Session.from({
          accessKey: {
            account: Address.fromPublicKey(
              Secp256k1.getPublicKey({ privateKey: owner }),
            ),
            chainId,
            keyAuthorization: KeyAuthorization.toRpc(
              KeyAuthorization.from(authorization, { signature }),
            ),
            privateKey,
          },
          accessToken: 'access-token',
          expiresAt: options.expiresAt,
          user: { email: 'user@example.com', id: 'user_1' },
        })
      }
      const now = Math.floor(Date.now() / 1000)
      const first = signIn({
        expiresAt: Date.now() + 3_600_000,
        expiry: state === 'expired' ? now + 2 : now + 86_400,
      })
      // A later sign-in receives later tokens, which the read of the store adopts.
      const second = signIn({
        expiresAt: Date.now() + 3_601_000,
        expiry: now + 86_400,
      })
      const keyId = first.accessKey!.keyAuthorization.keyId.toLowerCase()
      // The access key of each fill. The node refuses the first one as revoked, and answers no other
      // call, so the payment fails after the fill that shows which access key pays.
      const fills: ('first' | 'second')[] = []
      const node = Http.createServer((request, response) => {
        let body = ''
        request.on('data', (chunk: Buffer) => (body += chunk))
        request.on('end', () => {
          const { id, method } = JSON.parse(body) as {
            id: number
            method: string
          }
          const revoked = body.toLowerCase().includes(keyId)
          if (method === 'eth_fillTransaction')
            fills.push(revoked ? 'first' : 'second')
          response.setHeader('content-type', 'application/json')
          response.end(
            JSON.stringify({
              error: {
                code: -32003,
                message:
                  revoked || state === 'switched'
                    ? 'keychain validation failed: AccountKeychainError(KeyAlreadyRevoked(KeyAlreadyRevoked))'
                    : 'the node answers no call',
              },
              id,
              jsonrpc: '2.0',
            }),
          )
        })
      })
      await new Promise<void>((resolve) => node.listen(0, '127.0.0.1', resolve))
      onTestFinished(
        () => new Promise<void>((resolve) => node.close(() => resolve())),
      )
      const { port } = node.address() as AddressInfo
      // Processes share the store, as they share `Store.redis`, without messages between them.
      const store = Store.memory()
      const name = `tempo-id:session:["http://127.0.0.1:9","client_1",${chainId}]`
      const submissions: string[] = []
      const app = Plugin.from({
        hooks: {
          pay: async (context) => {
            if (state === 'switched') {
              submissions.push('declined')
              await context.session.change().commit(second)
              return undefined
            }
            submissions.push('submitted')
            throw new Accounts.AccessKeyRequiredError()
          },
        },
        id: 'app',
      })
      const gate = Promise.withResolvers<void>()
      const entered = Promise.withResolvers<void>()
      let reads = 0
      const accounts = Accounts.create({
        chain: chainId,
        clientId: 'client_1',
        plugins: [
          ...(state === 'hook' || state === 'switched' ? [app] : []),
          viem({
            retry: state !== 'retryOff',
            transport: http(`http://127.0.0.1:${port}`, { retryCount: 0 }),
          }),
          ...(state === 'relay'
            ? [relay({ apiKey: 'key', verify: false })]
            : []),
          ...(state === 'wagmi' ? [wagmi()] : []),
        ],
        store: Store.from({
          getItem: async (key) => {
            if (state === 'pending' && key === name && ++reads === 2) {
              entered.resolve()
              await gate.promise
            }
            return store.getItem(key)
          },
          removeItem: (key) => store.removeItem(key),
          setItem: (key, value, options) => store.setItem(key, value, options),
        }),
        url: 'http://127.0.0.1:9',
      })
      if (state !== 'account' && state !== 'signedOut')
        await store.setItem(name, { state: { session: first }, version: 0 })
      await accounts.session.get()
      if (state === 'expired')
        await expect
          .poll(() => Session.expired(first), { timeout: 5_000 })
          .toBe(true)

      // Another process signs the user in, which writes its session to the store.
      await store.setItem(name, { state: { session: second }, version: 0 })
      const ending = state === 'pending' ? accounts.signOut() : undefined
      if (ending) await entered.promise
      const error = await accounts
        .pay({
          ...(state === 'account' && { account: second.accessKey!.account }),
          amount: '1',
          to: '0x0000000000000000000000000000000000000001',
          token: '0x20c0000000000000000000000000000000000000',
        })
        .catch((error: unknown) => error)

      if (ending) {
        gate.resolve()
        await ending
        expect(fills).toMatchInlineSnapshot(`
          [
            "first",
          ]
        `)
        return
      }
      if (state === 'retryOff') {
        expect((error as Error).name).toMatchInlineSnapshot(
          `"Accounts.AccessKeyRequiredError"`,
        )
        expect(fills).toMatchInlineSnapshot(`
          [
            "first",
          ]
        `)
        return
      }
      if (state === 'hook') {
        expect(submissions).toMatchInlineSnapshot(`
          [
            "submitted",
          ]
        `)
        return
      }
      if (state === 'switched') {
        expect(submissions).toMatchInlineSnapshot(`
          [
            "declined",
          ]
        `)
        expect(fills).toMatchInlineSnapshot(`
          [
            "second",
          ]
        `)
        return
      }
      expect({
        paidBy: fills.at(-1),
        refused:
          error instanceof Accounts.AccessKeyRequiredError ||
          error instanceof Accounts.SignedOutError,
      }).toMatchInlineSnapshot(`
        {
          "paidBy": "second",
          "refused": false,
        }
      `)
    },
  )

  test('rejects a payment of an instance without a store outside a browser with Accounts.SignedOutError that names the `session` parameter, before any request', async () => {
    const requests: string[] = []
    const accounts = DefaultAccounts.create({
      chain: 4217,
      clientId: 'client_1',
      // Records each request, and sends it, so a request would reach the closed port.
      fetch: (input, init) => {
        requests.push(String(input))
        return fetch(input, init)
      },
      plugins: [viem()],
      url: 'http://127.0.0.1:9',
    })

    const error = await accounts
      .pay({
        amount: '1',
        to: '0x0000000000000000000000000000000000000001',
        token: '0x20c0000000000000000000000000000000000000',
      })
      .catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(
      `[Accounts.SignedOutError: The instance keeps no session without a \`store\` outside a browser. Pass the sign-in's session as \`session\`, or create the instance with a \`store\`.]`,
    )
    expect(requests).toMatchInlineSnapshot(`[]`)
  })

  test("rejects a payment of a backend's session on the default instance outside a page with a PageRequiredError that names the `viem` plugin, before any request", async () => {
    const requests: string[] = []
    const owner = Secp256k1.randomPrivateKey()
    const privateKey = Secp256k1.randomPrivateKey()
    const authorization = KeyAuthorization.from({
      address: Address.fromPublicKey(Secp256k1.getPublicKey({ privateKey })),
      chainId: 4217n,
      expiry: Math.floor(Date.now() / 1000) + 86_400,
      type: 'secp256k1',
    })
    const signature = Secp256k1.sign({
      payload: KeyAuthorization.getSignPayload(authorization),
      privateKey: owner,
    })
    const session = Session.from({
      accessKey: {
        account: Address.fromPublicKey(
          Secp256k1.getPublicKey({ privateKey: owner }),
        ),
        chainId: 4217,
        keyAuthorization: KeyAuthorization.toRpc(
          KeyAuthorization.from(authorization, { signature }),
        ),
        privateKey,
      },
      accessToken: 'access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      user: { email: 'user@example.com', id: 'user_1' },
    })
    // The default instance holds the `dialog`, `funding`, and `mpp` plugins, and no `store`.
    const accounts = DefaultAccounts.create({
      chain: 4217,
      clientId: 'client_1',
      // Records each request, and sends it, so a request would reach the closed port.
      fetch: (input, init) => {
        requests.push(String(input))
        return fetch(input, init)
      },
      url: 'http://127.0.0.1:9',
    })

    const error = await accounts
      .pay({
        amount: '1',
        session,
        to: '0x0000000000000000000000000000000000000001',
        token: '0x20c0000000000000000000000000000000000000',
      })
      .catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(
      `[Actions.account.PageRequiredError: No browser window, and no plugin sends payments: the payment page opens only from a page. Outside a page, add the \`viem\` plugin, so the session's access key sends the payment.]`,
    )
    expect(requests).toMatchInlineSnapshot(`[]`)
  })

  test("rejects a payment within the access key's limit outside a page, on an instance without a plugin that sends it, with a PageRequiredError that names the missing plugin rather than a sign-in", async () => {
    const store = Store.memory()
    const owner = Secp256k1.randomPrivateKey()
    const privateKey = Secp256k1.randomPrivateKey()
    const authorization = KeyAuthorization.from({
      address: Address.fromPublicKey(Secp256k1.getPublicKey({ privateKey })),
      chainId: 4217n,
      expiry: Math.floor(Date.now() / 1000) + 86_400,
      limits: [
        {
          limit: 100_000_000n,
          token: '0x20c0000000000000000000000000000000000000',
        },
      ],
      type: 'secp256k1',
    })
    const signature = Secp256k1.sign({
      payload: KeyAuthorization.getSignPayload(authorization),
      privateKey: owner,
    })
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","client_1",4217]',
      {
        state: {
          session: Session.from({
            accessKey: {
              account: Address.fromPublicKey(
                Secp256k1.getPublicKey({ privateKey: owner }),
              ),
              chainId: 4217,
              keyAuthorization: KeyAuthorization.toRpc(
                KeyAuthorization.from(authorization, { signature }),
              ),
              privateKey,
            },
            accessToken: 'access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    // A native app's instance, with a session and its access key but no `viem` plugin.
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'client_1',
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()

    const error = await accounts
      .pay({
        amount: '1',
        to: '0x0000000000000000000000000000000000000001',
        token: '0x20c0000000000000000000000000000000000000',
      })
      .then(
        () => undefined,
        (error: Error) => error,
      )

    expect({ message: error?.message, name: error?.name })
      .toMatchInlineSnapshot(`
        {
          "message": "No browser window, and no plugin sends payments: the payment page opens only from a page. Outside a page, add the \`viem\` plugin, so the session's access key sends the payment.",
          "name": "Actions.account.PageRequiredError",
        }
      `)
  })
  test('rejects an amount of 100,000 digits and a letter, or a long fraction, in linear time', async () => {
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'client_1',
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    const start = performance.now()

    const reasons: (string | undefined)[] = []
    for (const amount of [
      `${'1'.repeat(100_000)}x`,
      `1.${'0'.repeat(100_000)}1`,
    ]) {
      const error = await accounts
        .pay({
          account: '0x7a3f0000000000000000000000000000000000aa',
          amount,
          to: '0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326',
          token: 'ousd',
        })
        .then(
          () => undefined,
          (error: Accounts.RequestError) => error,
        )
      reasons.push(error?.reason)
    }

    expect(reasons).toMatchInlineSnapshot(`
      [
        "invalid_field",
        "invalid_field",
      ]
    `)
    expect(performance.now() - start < 100).toMatchInlineSnapshot(`true`)
  })

  test('rejects an amount that is no positive decimal of 6 places with `invalid_field`, before it opens a page', async () => {
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'client_1',
      fetch: (input, init) => {
        requests.push(
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        return globalThis.fetch(input, init)
      },
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    const refusals: Record<string, unknown> = {}
    for (const amount of [
      '-5',
      '0',
      '0.0000001',
      '1e3',
      ' 5',
      '',
      '.5',
      '5.',
      '1.50000000',
      5_000_000n as never,
      5 as never,
    ]) {
      const error = await accounts
        .pay({
          account: '0x7a3f0000000000000000000000000000000000aa',
          amount,
          to: '0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326',
          token: 'ousd',
        })
        .then(
          () => undefined,
          (error: Accounts.RequestError) => error,
        )
      refusals[amount] =
        `${error?.name} ${error?.code} ${error?.reason} ${error?.field}`
    }

    expect(refusals).toMatchInlineSnapshot(`
      {
        "": "Accounts.RequestError invalid_request invalid_field amount",
        " 5": "Accounts.RequestError invalid_request invalid_field amount",
        "-5": "Accounts.RequestError invalid_request invalid_field amount",
        ".5": "Actions.account.PageRequiredError undefined undefined undefined",
        "0": "Accounts.RequestError invalid_request invalid_field amount",
        "0.0000001": "Accounts.RequestError invalid_request invalid_field amount",
        "1.50000000": "Actions.account.PageRequiredError undefined undefined undefined",
        "1e3": "Accounts.RequestError invalid_request invalid_field amount",
        "5": "Accounts.RequestError invalid_request invalid_field amount",
        "5.": "Actions.account.PageRequiredError undefined undefined undefined",
        "5000000": "Accounts.RequestError invalid_request invalid_field amount",
      }
    `)
    expect(requests).toMatchInlineSnapshot(`[]`)
  })

  test.each([
    '',
    '0x',
    'an order number that is longer than 32 bytes',
    // An app without types can pass the order number itself.
    123 as never,
  ])(
    'rejects the memo %j with `invalid_field` before it reads the account',
    async (memo) => {
      const requests: string[] = []
      const accounts = Accounts.create({
        chain: 42431,
        clientId: 'client_1',
        fetch: (input, init) => {
          requests.push(
            `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
          )
          return globalThis.fetch(input, init)
        },
        store: Store.memory(),
        url: 'http://127.0.0.1:9',
      })

      const error = await accounts
        .pay({
          account: '0x7a3f0000000000000000000000000000000000aa',
          amount: '5',
          memo,
          to: '0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326',
          token: 'ousd',
        })
        .then(
          () => undefined,
          (error: Accounts.RequestError) => error,
        )

      expect({
        code: error?.code,
        field: error?.field,
        message: error?.message,
        name: error?.name,
        reason: error?.reason,
        status: error?.status,
      }).toMatchInlineSnapshot(`
        {
          "code": "invalid_request",
          "field": "memo",
          "message": "Invalid \`memo\`: expected a string of 1 to 32 bytes. Pass text or hex, or omit the memo.",
          "name": "Accounts.RequestError",
          "reason": "invalid_field",
          "status": 0,
        }
      `)
      expect(requests).toMatchInlineSnapshot(`[]`)
    },
  )

  test('rejects a `to` that is no address with `invalid_field`, before it opens a page', async () => {
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'client_1',
      fetch: (input, init) => {
        requests.push(
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        return globalThis.fetch(input, init)
      },
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    const refusals: Record<string, unknown> = {}
    for (const to of [
      '0x123',
      '0x1f9090aae28b8a3dceadf281b0f12828e676c32',
      '0x1F9090aaE28b8a3dCeaDf281B0F12828e676c326',
      'alice.eth',
      '0x1f9090aae28b8a3dceadf281b0f12828e676c326',
    ]) {
      const error = await accounts
        .pay({
          account: '0x7a3f0000000000000000000000000000000000aa',
          amount: '5',
          to: to as `0x${string}`,
          token: 'ousd',
        })
        .then(
          () => undefined,
          (error: Accounts.RequestError) => error,
        )
      refusals[to] =
        `${error?.name} ${error?.code} ${error?.reason} ${error?.field}`
    }

    expect(refusals).toMatchInlineSnapshot(`
      {
        "0x123": "Accounts.RequestError invalid_request invalid_field to",
        "0x1F9090aaE28b8a3dCeaDf281B0F12828e676c326": "Accounts.RequestError invalid_request invalid_field to",
        "0x1f9090aae28b8a3dceadf281b0f12828e676c32": "Accounts.RequestError invalid_request invalid_field to",
        "0x1f9090aae28b8a3dceadf281b0f12828e676c326": "Actions.account.PageRequiredError undefined undefined undefined",
        "alice.eth": "Accounts.RequestError invalid_request invalid_field to",
      }
    `)
    expect(requests).toMatchInlineSnapshot(`[]`)
  })

  test('rejects outside a browser page with Actions.account.PageRequiredError', async () => {
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'client_1',
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    const error = await accounts
      .pay({
        account: '0x7a3f0000000000000000000000000000000000aa',
        amount: '5',
        memo: '0x696e762d31303432',
        to: '0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326',
        token: 'ousd',
      })
      .then(
        () => undefined,
        (error: Error) => error,
      )

    expect(error?.name).toMatchInlineSnapshot(
      `"Actions.account.PageRequiredError"`,
    )
  })

  test("rejects a payment above the access key's limit outside a page with a PageRequiredError whose message names the fix, and sends no request", async () => {
    const owner = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890123',
    )
    const privateKey =
      '0x0123456789012345678901234567890123456789012345678901234567890124'
    const accessKey = Account.fromSecp256k1(privateKey, { access: owner })
    const requests: string[] = []
    // A native app's instance, such as an Expo app's, whose access key sends up to 1 pathUSD.
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'client_1',
      fetch: (input, init) => {
        requests.push(
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        return globalThis.fetch(input, init)
      },
      plugins: [viem()],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    const session = Session.from({
      accessKey: {
        account: owner.address,
        chainId: 1337,
        keyAuthorization: KeyAuthorization.toRpc(
          await owner.signKeyAuthorization(accessKey, {
            chainId: 1337n,
            expiry: Math.floor(Date.now() / 1000) + 86_400,
            limits: [
              {
                limit: 1_000_000n,
                token: '0x20c0000000000000000000000000000000000000',
              },
            ],
          }),
        ),
        privateKey,
      },
      accessToken: 'access-token',
      expiresAt: Date.now() + 3_600_000,
      user: { email: 'user@example.com', id: 'user_1' },
    })

    const payment = {
      amount: '5',
      session,
      to: '0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326',
      token: '0x20c0000000000000000000000000000000000000',
    } as const
    const signal = AbortSignal.abort(new Error('Payment cancelled.'))

    const cancelled = await accounts
      .pay({ ...payment, signal })
      .catch((error: unknown) => error)
    const error = await accounts.pay(payment).then(
      () => undefined,
      (error: Error) => error,
    )

    expect(cancelled).toMatchInlineSnapshot(`[Error: Payment cancelled.]`)
    expect({ message: error?.message, name: error?.name })
      .toMatchInlineSnapshot(`
      {
        "message": "No browser window: the payment page opens only from a page. Outside a page, only the session's access key sends a payment, within its limits and before its expiry, so a payment above them needs a sign-in for an access key that holds it.",
        "name": "Actions.account.PageRequiredError",
      }
    `)
    expect(requests).toMatchInlineSnapshot(`[]`)
  })

  test("rejects a payment of a token that the access key's limits leave out outside a page with a PageRequiredError whose message names the token, and sends no request", async () => {
    const owner = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890123',
    )
    const privateKey =
      '0x0123456789012345678901234567890123456789012345678901234567890124'
    const accessKey = Account.fromSecp256k1(privateKey, { access: owner })
    const requests: string[] = []
    const session = Session.from({
      accessKey: {
        account: owner.address,
        chainId: 1337,
        keyAuthorization: KeyAuthorization.toRpc(
          await owner.signKeyAuthorization(accessKey, {
            chainId: 1337n,
            expiry: Math.floor(Date.now() / 1000) + 86_400,
            limits: [
              {
                limit: 100_000_000n,
                token: '0x20c0000000000000000000000000000000000000',
              },
            ],
          }),
        ),
        privateKey,
      },
      accessToken: 'access-token',
      expiresAt: Date.now() + 3_600_000,
      user: { email: 'user@example.com', id: 'user_1' },
    })

    const store = Store.memory()
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","client_1",1337]',
      {
        state: { session },
        version: 0,
      },
    )
    // A native app's instance, such as an Expo app's, whose access key sends up to 100 pathUSD.
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'client_1',
      fetch: (input, init) => {
        requests.push(
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        return globalThis.fetch(input, init)
      },
      plugins: [viem()],
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()

    // 1 alphaUSD, a listed token that the limits leave out, is below the limit of pathUSD.
    const error = await accounts
      .pay({
        amount: '1',
        session,
        to: '0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326',
        token: '0x20c0000000000000000000000000000000000001',
      })
      .then(
        () => undefined,
        (error: Error) => error,
      )

    expect({ message: error?.message, name: error?.name })
      .toMatchInlineSnapshot(`
        {
          "message": "No browser window: the payment page opens only from a page. Outside a page, only the session's access key sends a payment, and its limits leave out the payment's token, so this payment needs a sign-in for an access key whose limits name the token.",
          "name": "Actions.account.PageRequiredError",
        }
      `)
    const payment = {
      amount: '1',
      to: owner.address,
      token: '0x20c0000000000000000000000000000000000001',
    } as const
    const failures = await Promise.all(
      [
        accounts.pay({
          ...payment,
          account: '0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326',
        }),
        accounts.pay({
          ...payment,
          session: {
            ...session,
            accessKey: { ...session.accessKey!, privateKey: undefined },
          },
        }),
      ].map((result) => result.catch((error: Error) => error.name)),
    )
    expect(failures).toMatchInlineSnapshot(`
      [
        "Accounts.AccessKeyRequiredError",
        "Accounts.AccessKeyRequiredError",
      ]
    `)
    expect(requests).toMatchInlineSnapshot(`[]`)
  })

  test('reports the missing access key of a session that signs in between payment hooks', async () => {
    const account = '0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326'
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'client_1',
      plugins: [
        Plugin.from({
          hooks: {
            pay: async (context) => {
              await context.session.change().commit(
                Session.from({
                  accessToken: 'access-token',
                  expiresAt: Date.now() + 3_600_000,
                  user: { email: 'user@example.com', id: 'user_1' },
                }),
              )
              return undefined
            },
          },
          id: 'test',
        }),
        viem(),
      ],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()

    const error = await accounts
      .pay({ account, amount: '1', to: account, token: 'pathusd' })
      .catch((error: Error) => error.name)

    expect(error).toMatchInlineSnapshot(`"Accounts.AccessKeyRequiredError"`)
  })

  test("rejects a backend session's payment of a token that the chain does not list with invalid_field on `token`, rather than a sign-in, and sends no request", async () => {
    const owner = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890123',
    )
    const privateKey =
      '0x0123456789012345678901234567890123456789012345678901234567890124'
    const accessKey = Account.fromSecp256k1(privateKey, { access: owner })
    const requests: string[] = []
    // A backend's instance, whose request's session holds an access key that sends up to 100 OUSD.
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        requests.push(
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        return globalThis.fetch(input, init)
      },
      plugins: [viem()],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    const session = Session.from({
      accessKey: {
        account: owner.address,
        chainId: 42431,
        keyAuthorization: KeyAuthorization.toRpc(
          await owner.signKeyAuthorization(accessKey, {
            chainId: 42431n,
            expiry: Math.floor(Date.now() / 1000) + 86_400,
            limits: [
              {
                limit: 100_000_000n,
                token: '0x20c0000000000000000000006a37DA5C996874BE',
              },
            ],
          }),
        ),
        privateKey,
      },
      accessToken: 'access-token',
      expiresAt: Date.now() + 3_600_000,
      user: { email: 'user@example.com', id: 'user_1' },
    })
    const reject = (token: string) =>
      accounts
        .pay({
          amount: '1',
          session,
          to: '0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326',
          token,
        })
        .then(
          () => undefined,
          (error: Accounts.RequestError) =>
            `${error.name} ${error.reason} ${error.field}`,
        )

    const results = {
      symbol: await reject('ousdd'),
      unlisted: await reject('0x1111111111111111111111111111111111111111'),
    }

    expect(results).toMatchInlineSnapshot(`
      {
        "symbol": "Accounts.RequestError invalid_field token",
        "unlisted": "Accounts.RequestError invalid_field token",
      }
    `)
    expect(requests).toMatchInlineSnapshot(`[]`)
  })

  test("sends a payment of a token that the chain does not list through an app's plugin outside a page", async () => {
    const owner = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890123',
    )
    const privateKey =
      '0x0123456789012345678901234567890123456789012345678901234567890124'
    const accessKey = Account.fromSecp256k1(privateKey, { access: owner })
    const tokens: string[] = []
    // An app's own plugin sends its own token, which the chain does not list.
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      plugins: [
        Plugin.from({
          hooks: {
            pay: (_context, payment) => {
              tokens.push(payment.token)
              return Promise.resolve({
                transaction: `0x${'ab'.repeat(32)}` as const,
              })
            },
          },
          id: 'app',
        }),
      ],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    const session = Session.from({
      accessKey: {
        account: owner.address,
        chainId: 42431,
        keyAuthorization: KeyAuthorization.toRpc(
          await owner.signKeyAuthorization(accessKey, {
            chainId: 42431n,
            expiry: Math.floor(Date.now() / 1000) + 86_400,
          }),
        ),
        privateKey,
      },
      accessToken: 'access-token',
      expiresAt: Date.now() + 3_600_000,
      user: { email: 'user@example.com', id: 'user_1' },
    })

    const result = await accounts.pay({
      amount: '1',
      session,
      to: '0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326',
      token: '0x1111111111111111111111111111111111111111',
    })

    expect(result.transaction).toMatchInlineSnapshot(
      `"0xabababababababababababababababababababababababababababababababab"`,
    )
    expect(tokens).toMatchInlineSnapshot(`
      [
        "0x1111111111111111111111111111111111111111",
      ]
    `)
  })

  test('throws SignedOutError without a session outside a page, and sends no request', async () => {
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'client_1',
      fetch: (input, init) => {
        requests.push(
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        return globalThis.fetch(input, init)
      },
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    const error = await accounts
      .pay({
        amount: '5',
        to: '0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326',
        token: 'pathusd',
      })
      .then(
        () => undefined,
        (error: Error) => error,
      )

    expect(error?.name).toMatchInlineSnapshot(`"Accounts.SignedOutError"`)
    expect(requests).toMatchInlineSnapshot(`[]`)
  })

  test("pays from the stored session's account of an instance that has not read its session, and sends no request", async () => {
    const owner = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890123',
    )
    const accessKey = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890124',
      { access: owner },
    )
    const store = Store.memory()
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","client_1",1337]',
      {
        state: {
          session: Session.from({
            accessKey: {
              account: owner.address,
              chainId: 1337,
              keyAuthorization: KeyAuthorization.toRpc(
                await owner.signKeyAuthorization(accessKey, {
                  chainId: 1337n,
                  expiry: Math.floor(Date.now() / 1000) + 86_400,
                }),
              ),
            },
            accessToken: 'access-token',
            expiresAt: Date.now() + 3_600_000,
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const requests: string[] = []
    // A new instance on a stored session, as a server creates one for each request.
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'client_1',
      fetch: (input, init) => {
        requests.push(
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        return globalThis.fetch(input, init)
      },
      store,
      url: 'http://127.0.0.1:9',
    })

    // No plugin sends the payment, so it reaches the payment page, which needs a page.
    const error = await accounts
      .pay({
        amount: '5',
        to: '0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326',
        token: 'pathusd',
      })
      .then(
        () => undefined,
        (error: Error) => error,
      )

    expect(error?.name).toMatchInlineSnapshot(
      `"Actions.account.PageRequiredError"`,
    )
    expect(requests).toMatchInlineSnapshot(`[]`)
  })

  test('opens the payment page without a read of the account for a third-party client ID whose session holds no account', async () => {
    const store = Store.memory()
    // A sign-in without an access key, such as another demo's on the same origin, holds no account.
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","http://localhost:5190",42431]',
      {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() + 3_600_000,
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'http://localhost:5190',
      fetch: (input, init) => {
        requests.push(
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        return globalThis.fetch(input, init)
      },
      store,
      url: 'http://127.0.0.1:9',
    })

    // Tempo ID grants an origin client ID no CORS for the read, so a page's read could only fail.
    const error = await accounts
      .pay({
        amount: '1',
        to: '0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326',
        token: 'ousd',
      })
      .then(
        () => undefined,
        (error: Error) => error,
      )

    expect(error?.name).toMatchInlineSnapshot(
      `"Actions.account.PageRequiredError"`,
    )
    expect(requests).toMatchInlineSnapshot(`[]`)
  })

  test('pays on the stored chain selection from its stored account, and sends no request, for an instance that has not read its session', async () => {
    const owner = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890123',
    )
    const accessKey = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890124',
      { access: owner },
    )
    const signed = async (chainId: number) => ({
      account: owner.address,
      chainId,
      keyAuthorization: KeyAuthorization.toRpc(
        await owner.signKeyAuthorization(accessKey, {
          chainId: BigInt(chainId),
          expiry: Math.floor(Date.now() / 1000) + 86_400,
        }),
      ),
    })
    const store = Store.memory()
    const name = 'tempo-id:session:["http://127.0.0.1:9","client_1",1337]'
    // Another context switched the session to Tempo testnet.
    await store.setItem(`${name}:chain`, 42431)
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessKey: await signed(42431),
          accessKeys: [await signed(1337)],
          accessToken: 'access-token',
          expiresAt: Date.now() + 3_600_000,
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'client_1',
      fetch: (input, init) => {
        requests.push(
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        return globalThis.fetch(input, init)
      },
      store,
      url: 'http://127.0.0.1:9',
    })

    const error = await accounts
      .pay({
        amount: '5',
        to: '0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326',
        token: 'pathusd',
      })
      .then(
        () => undefined,
        (error: Error) => error,
      )

    expect(error?.name).toMatchInlineSnapshot(
      `"Actions.account.PageRequiredError"`,
    )
    expect(requests).toMatchInlineSnapshot(`[]`)
  })

  test("reads the account on the payment's chain for a stored session whose only access key is on another chain", async () => {
    const owner = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890123',
    )
    const accessKey = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890124',
      { access: owner },
    )
    const store = Store.memory()
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","client_1",1337]',
      {
        state: {
          session: Session.from({
            accessKey: {
              account: owner.address,
              chainId: 42431,
              keyAuthorization: KeyAuthorization.toRpc(
                await owner.signKeyAuthorization(accessKey, {
                  chainId: 42431n,
                  expiry: Math.floor(Date.now() / 1000) + 86_400,
                }),
              ),
            },
            accessToken: 'access-token',
            expiresAt: Date.now() + 3_600_000,
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'client_1',
      fetch: (input, init) => {
        requests.push(
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        return globalThis.fetch(input, init)
      },
      store,
      url: 'http://127.0.0.1:9',
    })

    await accounts
      .pay({
        amount: '5',
        to: '0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326',
        token: 'pathusd',
      })
      .catch(() => undefined)

    expect(requests).toMatchInlineSnapshot(`
      [
        "GET /v1/account",
      ]
    `)
  })

  test('throws AccessKeyRequiredError for a fixed session without an access key on the chain, with or without `account`, and sends no request', async () => {
    const owner = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890123',
    )
    const accessKey = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890124',
      { access: owner },
    )
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'client_1',
      fetch: (input, init) => {
        requests.push(
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        return globalThis.fetch(input, init)
      },
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    // The session's only access key is on another chain.
    const session = Session.from({
      accessKey: {
        account: owner.address,
        chainId: 42431,
        keyAuthorization: KeyAuthorization.toRpc(
          await owner.signKeyAuthorization(accessKey, {
            chainId: 42431n,
            expiry: Math.floor(Date.now() / 1000) + 86_400,
          }),
        ),
      },
      accessToken: 'access-token',
      expiresAt: Date.now() + 3_600_000,
      user: { email: 'user@example.com', id: 'user_1' },
    })

    const messages: (string | undefined)[] = []
    const names: (string | undefined)[] = []
    for (const account of [undefined, owner.address]) {
      const error = await accounts
        .pay({
          account,
          amount: '5',
          session,
          to: '0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326',
          token: 'pathusd',
        })
        .then(
          () => undefined,
          (error: Error) => error,
        )
      messages.push(error?.message)
      names.push(error?.name)
    }

    expect(names).toMatchInlineSnapshot(`
      [
        "Accounts.AccessKeyRequiredError",
        "Accounts.AccessKeyRequiredError",
      ]
    `)
    expect(messages).toMatchInlineSnapshot(`
      [
        "The call needs an access key, but the client's account holds no live access key on the chain. Sign in with an access key on the chain.",
        "The call needs an access key, but the client's account holds no live access key on the chain. Sign in with an access key on the chain.",
      ]
    `)
    expect(requests).toMatchInlineSnapshot(`[]`)
  })

  test("throws AccessKeyRequiredError outside a page for the instance's session without an access key, as its viem client and mpp payer do, and sends no request", async () => {
    const owner = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890123',
    )
    const requests: string[] = []
    const store = Store.memory()
    // A first-party sign-in with `accessKey: false` stores the account and no access key.
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","client_1",1337]',
      {
        state: {
          session: Session.from({
            account: {
              address: owner.address,
              keys: [{ address: owner.address, type: 'webAuthn' }],
              owner: 'webAuthn',
              owners: [],
              publicKey: '0x',
              realm: { id: 'default', name: 'Tempo' },
              source: 'configurable',
              type: 'local',
            } as never,
            accessToken: 'access-token',
            expiresAt: Date.now() + 3_600_000,
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const accounts = DefaultAccounts.create({
      chain: 1337,
      clientId: 'client_1',
      fetch: (input, init) => {
        requests.push(
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        return globalThis.fetch(input, init)
      },
      plugins: [viem()],
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()

    const errors = await Promise.all(
      [
        accounts.pay({
          amount: '1',
          to: '0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326',
          token: 'pathusd',
        }),
        accounts.fetch('http://127.0.0.1:9/paid'),
        accounts.token.transferSync({
          amount: 1n,
          to: '0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326',
          token: '0x20c0000000000000000000000000000000000000',
        }),
      ].map((promise) =>
        promise.then(
          () => undefined,
          (error: Error) => error.name,
        ),
      ),
    )

    expect(errors).toMatchInlineSnapshot(`
      [
        "Accounts.AccessKeyRequiredError",
        "Accounts.AccessKeyRequiredError",
        "Accounts.AccessKeyRequiredError",
      ]
    `)
    expect(requests).toMatchInlineSnapshot(`[]`)
  })

  test('throws AccessKeyRequiredError, not SignedOutError, for a transaction, a signature, and a payment of a signed-in user without a Tempo Account', async () => {
    const requests: string[] = []
    // A Tempo ID whose user signed in, and holds no Tempo Account yet.
    const server = Http.createServer((request, response) => {
      requests.push(
        `${request.method} ${new URL(request.url!, 'http://localhost').pathname}`,
      )
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ id: 'user_1', tempo: [] }))
    })
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve)
    })
    onTestFinished(() => {
      server.close()
    })
    const { port } = server.address() as AddressInfo
    const url = `http://127.0.0.1:${port}`
    const store = Store.memory()
    // A new user's sign-in with `accessKey: false` stores neither an account nor an access key.
    await store.setItem(`tempo-id:session:["${url}","client_1",1337]`, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 3_600_000,
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const accounts = DefaultAccounts.create({
      chain: 1337,
      clientId: 'client_1',
      plugins: [viem()],
      store,
      url,
    })
    await accounts.session.get()
    const transfer = {
      amount: 1n,
      to: '0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326',
      token: '0x20c0000000000000000000000000000000000000',
    } as const
    const attempt = () =>
      Promise.all(
        [
          () => accounts.token.transferSync(transfer),
          () => accounts.sendTransactionSync({ calls: [{ to: transfer.to }] }),
          () => accounts.signMessage({ message: 'hello' }),
          () => accounts.pay({ ...transfer, amount: '1' }),
        ].map(async (fn) => {
          try {
            await fn()
            return undefined
          } catch (error) {
            return (error as Error).name
          }
        }),
      )

    const signedIn = await attempt()
    const { status } = accounts.session.status.get()
    const sent = requests.splice(0)
    await accounts.signOut()
    const signedOut = await attempt()

    expect(status).toMatchInlineSnapshot(`"signedIn"`)
    expect(signedIn).toMatchInlineSnapshot(`
      [
        "Accounts.AccessKeyRequiredError",
        "Accounts.AccessKeyRequiredError",
        "Accounts.AccessKeyRequiredError",
        "Accounts.AccessKeyRequiredError",
      ]
    `)
    expect(sent).toMatchInlineSnapshot(`
      [
        "GET /v1/account",
      ]
    `)
    expect(signedOut).toMatchInlineSnapshot(`
      [
        "Accounts.SignedOutError",
        "Accounts.SignedOutError",
        "Accounts.SignedOutError",
        "Accounts.SignedOutError",
      ]
    `)
  })

  test("throws AccessKeyRequiredError outside a page for the instance's session whose access key holds no private key, as after a revocation, and sends no request", async () => {
    const owner = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890123',
    )
    const accessKey = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890124',
      { access: owner },
    )
    const requests: string[] = []
    const store = Store.memory()
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","client_1",1337]',
      {
        state: {
          session: Session.from({
            accessKey: {
              account: owner.address,
              chainId: 1337,
              keyAuthorization: KeyAuthorization.toRpc(
                await owner.signKeyAuthorization(accessKey, {
                  chainId: 1337n,
                  expiry: Math.floor(Date.now() / 1000) + 86_400,
                }),
              ),
            },
            accessToken: 'access-token',
            expiresAt: Date.now() + 3_600_000,
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const accounts = DefaultAccounts.create({
      chain: 1337,
      clientId: 'client_1',
      fetch: (input, init) => {
        requests.push(
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        return globalThis.fetch(input, init)
      },
      plugins: [viem()],
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()

    const error = await accounts
      .pay({
        amount: '1',
        to: '0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326',
        token: 'pathusd',
      })
      .then(
        () => undefined,
        (error: Error) => error.name,
      )

    expect(error).toMatchInlineSnapshot(`"Accounts.AccessKeyRequiredError"`)
    expect(requests).toMatchInlineSnapshot(`[]`)
  })

  test('throws SignedOutError for a fixed session whose only access key expired, as its viem client and mpp payer do, and sends no request', async () => {
    const owner = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890123',
    )
    const privateKey =
      '0x0123456789012345678901234567890123456789012345678901234567890124'
    const accessKey = Account.fromSecp256k1(privateKey, { access: owner })
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'client_1',
      fetch: (input, init) => {
        requests.push(
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        return globalThis.fetch(input, init)
      },
      plugins: [viem()],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    // A backend's session whose access key expired a minute ago, such as one past its `1d` expiry.
    const session = Session.from({
      accessKey: {
        account: owner.address,
        chainId: 1337,
        keyAuthorization: KeyAuthorization.toRpc(
          await owner.signKeyAuthorization(accessKey, {
            chainId: 1337n,
            expiry: Math.floor(Date.now() / 1000) - 60,
          }),
        ),
        privateKey,
      },
      accessToken: 'access-token',
      expiresAt: Date.now() + 3_600_000,
      user: { email: 'user@example.com', id: 'user_1' },
    })

    const error = await accounts
      .pay({
        amount: '5',
        session,
        to: '0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326',
        token: 'pathusd',
      })
      .then(
        () => undefined,
        (error: Error) => error,
      )

    expect(error?.name).toMatchInlineSnapshot(`"Accounts.SignedOutError"`)
    expect(requests).toMatchInlineSnapshot(`[]`)
  })

  test("throws SignedOutError once the session's only access key expires, as the session's status shows, and sends no request", async () => {
    const owner = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890123',
    )
    const privateKey =
      '0x0123456789012345678901234567890123456789012345678901234567890124'
    const accessKey = Account.fromSecp256k1(privateKey, { access: owner })
    const store = Store.memory()
    // A native app's session, whose access key expires after the load.
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","client_1",1337]',
      {
        state: {
          session: Session.from({
            accessKey: {
              account: owner.address,
              chainId: 1337,
              keyAuthorization: KeyAuthorization.toRpc(
                await owner.signKeyAuthorization(accessKey, {
                  chainId: 1337n,
                  expiry: Math.floor(Date.now() / 1000) + 2,
                }),
              ),
              privateKey,
            },
            accessToken: 'access-token',
            expiresAt: Date.now() + 3_600_000,
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'client_1',
      fetch: (input, init) => {
        requests.push(
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        return globalThis.fetch(input, init)
      },
      plugins: [viem()],
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()
    await expect
      .poll(() => accounts.session.status.get().status, { timeout: 5_000 })
      .toBe('signedOut')

    const error = await accounts
      .pay({
        amount: '5',
        to: '0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326',
        token: 'pathusd',
      })
      .then(
        () => undefined,
        (error: Error) => error,
      )

    expect(error?.name).toMatchInlineSnapshot(`"Accounts.SignedOutError"`)
    expect(requests).toMatchInlineSnapshot(`[]`)
  })

  test("rejects an `account` other than the account of a fixed session's access key with `invalid_field`, and sends no request", async () => {
    const owner = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890123',
    )
    const accessKey = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890124',
      { access: owner },
    )
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'client_1',
      fetch: (input, init) => {
        requests.push(
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        return globalThis.fetch(input, init)
      },
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    const session = Session.from({
      accessKey: {
        account: owner.address,
        chainId: 1337,
        keyAuthorization: KeyAuthorization.toRpc(
          await owner.signKeyAuthorization(accessKey, {
            chainId: 1337n,
            expiry: Math.floor(Date.now() / 1000) + 86_400,
          }),
        ),
      },
      accessToken: 'access-token',
      expiresAt: Date.now() + 3_600_000,
      user: { email: 'user@example.com', id: 'user_1' },
    })

    const error = await accounts
      .pay({
        account: '0x7a3f0000000000000000000000000000000000aa',
        amount: '5',
        session,
        to: '0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326',
        token: 'pathusd',
      })
      .then(
        () => undefined,
        (error: Accounts.RequestError) => error,
      )

    expect(
      `${error?.name} ${error?.code} ${error?.reason} ${error?.field}`,
    ).toMatchInlineSnapshot(
      `"Accounts.RequestError invalid_request invalid_field account"`,
    )
    expect(requests).toMatchInlineSnapshot(`[]`)
  })

  test('opens the payment page for a challenge without an account or a session, and reads no account', async () => {
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'client_1',
      fetch: (input, init) => {
        requests.push(
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        return globalThis.fetch(input, init)
      },
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    const error = await accounts
      .pay({
        amount: '5',
        challenge: 'app.example.com wants you to sign in',
        to: '0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326',
        token: 'ousd',
      })
      .then(
        () => undefined,
        (error: Error) => error,
      )

    // Outside a page, the payment page cannot open. A call without a challenge throws
    // `SignedOutError` without a session.
    expect(error?.name).toMatchInlineSnapshot(
      `"Actions.account.PageRequiredError"`,
    )
    expect(requests).toMatchInlineSnapshot(`[]`)
  })

  test('sends no account read outside a page for a session without a Tempo Account on an instance with account: false, and rejects with a PageRequiredError', async () => {
    const store = Store.memory()
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","client_1",4217]',
      {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const requests: string[] = []
    // A CLI's instance that signs users in without a Tempo Account, such as with the `device` plugin.
    const accounts = Accounts.create({
      account: false,
      chain: 4217,
      clientId: 'client_1',
      fetch: (input, init) => {
        requests.push(
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        return globalThis.fetch(input, init)
      },
      plugins: [viem()],
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()

    const error = await accounts
      .pay({
        amount: '1',
        to: '0x0000000000000000000000000000000000000001',
        token: '0x20c0000000000000000000000000000000000000',
      })
      .then(
        () => undefined,
        (error: Error) => error,
      )

    expect(error?.name).toMatchInlineSnapshot(
      `"Actions.account.PageRequiredError"`,
    )
    expect(requests).toMatchInlineSnapshot(`[]`)
  })

  test("keeps the status `pending` at a `pay.preload` at the start of a page with a plugin that restores, such as at a redirect's callback, and sends no request", async () => {
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        requests.push(String(input))
        return fetch(input, init)
      },
      plugins: [
        Plugin.from({
          hooks: { restore: () => Promise.resolve() },
          id: 'callback',
        }),
      ],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    await accounts.pay.preload({
      amount: '1',
      to: '0x0000000000000000000000000000000000000001',
      token: '0x20c0000000000000000000000000000000000000',
    })

    expect(accounts.session.status.get().status).toMatchInlineSnapshot(
      `"pending"`,
    )
    expect(requests).toMatchInlineSnapshot(`[]`)
  })

  test('resolves a `pay.preload` whose read of the stored session a sign-out overlaps, and keeps the session signed out', async () => {
    const store = Store.memory()
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","client_1",4217]',
      {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'client_1',
      store,
      url: 'http://127.0.0.1:9',
    })

    const preloading = accounts.pay.preload({
      amount: '1',
      to: '0x0000000000000000000000000000000000000001',
      token: '0x20c0000000000000000000000000000000000000',
    })
    await accounts.signOut().catch(() => undefined)
    const payment = await preloading

    expect(typeof payment.pay).toMatchInlineSnapshot(`"function"`)
    expect(accounts.session.status.get().status).toMatchInlineSnapshot(
      `"signedOut"`,
    )
  })

  test('resolves a `pay.preload` that waits for the stored session after a later `pay.preload` with `account`', async () => {
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'client_1',
      fetch: (input, init) => {
        requests.push(String(input))
        return fetch(input, init)
      },
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    const payment = {
      amount: '1',
      to: '0x0000000000000000000000000000000000000001',
      token: '0x20c0000000000000000000000000000000000000',
    } as const

    const [first, second] = await Promise.all([
      accounts.pay.preload(payment),
      accounts.pay.preload({
        ...payment,
        account: '0x0000000000000000000000000000000000000002',
      }),
    ])

    expect([typeof first.pay, typeof second.pay]).toMatchInlineSnapshot(`
      [
        "function",
        "function",
      ]
    `)
    expect(requests).toMatchInlineSnapshot(`[]`)
  })

  test('loads the stored chain selection alongside the stored session at a `pay.preload`, and reads nothing outside a page when `account` is given', async () => {
    const name = 'tempo-id:session:["http://127.0.0.1:9","client_1",4217]'
    const owner = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890123',
    )
    const accessKey = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890124',
      { access: owner },
    )
    const makeStore = async () => {
      const memory = Store.memory()
      await memory.setItem(`${name}:chain`, 42431)
      await memory.setItem(name, {
        state: {
          session: Session.from({
            accessKey: {
              account: owner.address,
              chainId: 42431,
              keyAuthorization: KeyAuthorization.toRpc(
                await owner.signKeyAuthorization(accessKey, {
                  chainId: 42431n,
                  expiry: Math.floor(Date.now() / 1000) + 86_400,
                }),
              ),
            },
            accessToken: 'access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      })
      const reads: string[] = []
      let inFlight = 0
      const store = Store.from({
        async getItem(key) {
          reads.push(`${key.slice(name.length) || 'session'} ${inFlight}`)
          inFlight++
          try {
            return await memory.getItem(key)
          } finally {
            inFlight--
          }
        },
        removeItem: (key) => memory.removeItem(key),
        setItem: (key, value) => memory.setItem(key, value),
      })
      return { reads, store }
    }
    const payment = {
      amount: '1',
      to: '0x0000000000000000000000000000000000000001',
      token: '0x20c0000000000000000000000000000000000000',
    } as const
    const requests: string[] = []
    const recordedFetch: typeof fetch = (input, init) => {
      requests.push(String(input))
      return fetch(input, init)
    }

    const first = await makeStore()
    const fromSession = Accounts.create({
      chain: 4217,
      clientId: 'client_1',
      fetch: recordedFetch,
      store: first.store,
      url: 'http://127.0.0.1:9',
    })
    await fromSession.pay.preload(payment)

    const second = await makeStore()
    const withAccount = Accounts.create({
      chain: 4217,
      clientId: 'client_1',
      fetch: recordedFetch,
      store: second.store,
      url: 'http://127.0.0.1:9',
    })
    await withAccount.pay.preload({
      ...payment,
      account: owner.address,
    })

    const third = await makeStore()
    const withAccountAndChain = Accounts.create({
      chain: 4217,
      clientId: 'client_1',
      fetch: recordedFetch,
      store: third.store,
      url: 'http://127.0.0.1:9',
    })
    await withAccountAndChain.pay.preload({
      ...payment,
      account: owner.address,
      chainId: 42431,
    })

    expect({
      fromSession: {
        chainId: fromSession.chain.get(),
        reads: first.reads,
        status: fromSession.session.status.get().status,
      },
      requests,
      withAccount: {
        chainId: withAccount.chain.get(),
        reads: second.reads,
        status: withAccount.session.status.get().status,
      },
      withAccountAndChain: {
        reads: third.reads,
        status: withAccountAndChain.session.status.get().status,
      },
    }).toMatchInlineSnapshot(`
      {
        "fromSession": {
          "chainId": 42431,
          "reads": [
            "session 0",
            ":chain 1",
          ],
          "status": "signedIn",
        },
        "requests": [],
        "withAccount": {
          "chainId": 4217,
          "reads": [],
          "status": "pending",
        },
        "withAccountAndChain": {
          "reads": [],
          "status": "pending",
        },
      }
    `)
  })
})

describe('RequestError', () => {
  test('names each reason of Tempo ID as `Reason`', () => {
    // Each `reason` of Tempo ID's OpenAPI document, `GET /openapi.json`.
    const reasons = [
      'access_key_changing',
      'access_key_endpoint_failed',
      'access_key_pending',
      'access_key_taken',
      'already_decided',
      'app_exists',
      'authorization_expired',
      'backend_sign_in_not_permitted',
      'body_too_large',
      'challenge_not_permitted',
      'checkout_cancelled',
      'claim_conflict',
      'claim_expired',
      'claim_pending',
      'config_conflict',
      'configurable_accounts_disabled',
      'configured_passkey',
      'connection_mismatch',
      'consent_required',
      'cross_site_request',
      'duplicate_limit',
      'duplicate_scope',
      'embed_not_permitted',
      'employee_required',
      'empty_limits',
      'empty_scopes',
      'events_expired',
      'expiry_exceeds_maximum',
      'expiry_passed',
      'foreign_account',
      'funding_unavailable',
      'google_unavailable',
      'guest_selected',
      'insufficient_balance',
      'invalid_access_key_endpoint',
      'invalid_app',
      'invalid_chain',
      'invalid_claim',
      'invalid_client',
      'invalid_client_attestation',
      'invalid_client_metadata',
      'invalid_code',
      'invalid_dpop_proof',
      'invalid_expiry',
      'invalid_field',
      'invalid_id_token_hint',
      'invalid_origin',
      'invalid_period',
      'invalid_public_key',
      'invalid_realm',
      'invalid_recipients',
      'invalid_redirect_uri',
      'invalid_resource',
      'invalid_scope',
      'invalid_session_grant',
      'invalid_signature',
      'invalid_sso_provider',
      'invalid_target',
      'invalid_token',
      'last_owner',
      'limit_exceeds_maximum',
      'localhost_not_permitted',
      'logout_not_permitted',
      'malformed_body',
      'member_exists',
      'missing_key',
      'missing_permissions',
      'name_unavailable',
      'open_app',
      'organization_app_access_required',
      'organization_exists',
      'organization_has_providers',
      'organization_membership_required',
      'organization_retired',
      'organization_role_required',
      'origin_required',
      'owner_exists',
      'passkey_limit',
      'passkey_link_expired',
      'passkey_not_permitted',
      'passkey_register_not_permitted',
      'payment_declined',
      'payment_pending',
      'payment_reverted',
      'post_logout_redirect_not_permitted',
      'public_app',
      'pushed_authorization_required',
      'quote_changed',
      'rate_limited',
      'realm_exists',
      'realm_in_use',
      'recipient_not_permitted',
      'registrar_required',
      'rejected',
      'relying_party_taken',
      'resource_exists',
      'scope_without_limit',
      'sentinel_unavailable',
      'session_changed',
      'session_required',
      'sign_not_permitted',
      'sign_out_link_expired',
      'signing_key_in_use',
      'sso_domain_verification_failed',
      'sso_provider_exists',
      'sso_required',
      'too_many_signing_keys',
      'unexpected',
      'unknown_allowance',
      'unknown_app',
      'unknown_code',
      'unknown_endpoint',
      'unknown_invitation',
      'unknown_key',
      'unknown_member',
      'unknown_order',
      'unknown_organization',
      'unknown_passkey',
      'unknown_realm',
      'unknown_resource',
      'unknown_screening',
      'unknown_session',
      'unknown_signing_key',
      'unknown_sso_provider',
      'unknown_user',
      'unsupported_call',
      'unsupported_token',
      'upgrade_required',
      'upstream_unavailable',
      'webauthn_rejected',
      'webauthn_required',
    ] as const

    expectTypeOf<
      (typeof reasons)[number]
    >().toEqualTypeOf<Accounts.RequestError.Reason>()
  })
})

describe('session.fetch', () => {
  // Read a copy as a diagnostics client would. The 401 body fails to decompress
  // before the SDK discards it, but the challenge headers remain readable.
  const readRefusal = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await fetch(input, init)
    if (response.status === 401)
      await expect(
        response.clone().text(),
      ).rejects.toThrowErrorMatchingInlineSnapshot(`[TypeError: terminated]`)
    return response
  }) as typeof globalThis.fetch

  test('loads no chunk at the first call, so the request waits for no download', async () => {
    // The program runs the package split into chunks, as an app's bundler splits it. A resolve hook
    // records each chunk that the program loads, so the program prints the chunks of the first call.
    // The real path, as Node reports the URL of each chunk, such as under `/private` on macOS.
    const directory = Fs.realpathSync(
      Fs.mkdtempSync(Path.join(Os.tmpdir(), 'accounts-')),
    )
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      metafile: true,
      outdir: directory,
      platform: 'node',
      splitting: true,
      stdin: {
        contents: [
          "import * as Accounts from './Accounts.ts'",
          "import * as Session from './Session.ts'",
          "import * as Store from './Store.ts'",
          'const store = Store.memory()',
          'await store.setItem(\'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]\', {',
          "  state: { session: Session.from({ accessToken: 'access-token', expiresAt: Date.now() + 3600000, refreshToken: 'refresh-token', user: { email: 'user@example.com', id: 'user_1' } }) },",
          '  version: 0,',
          '})',
          'const accounts = Accounts.create({',
          '  chain: 1337,',
          "  clientId: 'https://app.example.com',",
          '  fetch: async () => Response.json({ ok: true }),',
          '  store,',
          "  url: 'http://127.0.0.1:9',",
          '})',
          'await accounts.session.get()',
          'const before = new Set(globalThis.chunks)',
          "const response = await accounts.session.fetch({ url: 'https://api.example.com/notes' })",
          'const loaded = [...new Set(globalThis.chunks)].filter((url) => !before.has(url))',
          'console.log(JSON.stringify({ loaded, status: response.status }))',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: true,
    })
    const hook = [
      "import { registerHooks } from 'node:module'",
      'globalThis.chunks = []',
      'registerHooks({',
      '  resolve(specifier, context, next) {',
      '    const result = next(specifier, context)',
      '    globalThis.chunks.push(result.url)',
      '    return result',
      '  },',
      '})',
    ].join('\n')

    const result = ChildProcess.spawnSync(
      process.execPath,
      [
        '--import',
        `data:text/javascript,${encodeURIComponent(hook)}`,
        Path.join(directory, 'stdin.js'),
      ],
      { encoding: 'utf8' },
    )
    const { loaded, status } = JSON.parse(result.stdout) as {
      loaded: string[]
      status: number
    }
    // The modules of each loaded chunk: the package's own, and the name of each dependency.
    const modules = new Set<string>()
    for (const url of loaded) {
      // A file path, so a directory with a space, such as `%20` in the URL, still matches.
      const path = Url.fileURLToPath(url)
      const file = Path.relative(process.cwd(), path)
      const chunk = output.metafile.outputs[file]
      // A loaded chunk of the build without an entry would hide its modules, so it fails the test.
      if (!chunk && path.startsWith(directory + Path.sep))
        throw new Error(`No metafile entry for ${path}`)
      for (const input of Object.keys(chunk?.inputs ?? {}))
        modules.add(
          /node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?((?:@[^/]+\/)?[^/]+)\//.exec(
            input,
          )?.[1] ?? input,
        )
    }
    Fs.rmSync(directory, { force: true, recursive: true })

    expect({ modules: [...modules].sort(), status }).toMatchInlineSnapshot(`
      {
        "modules": [],
        "status": 200,
      }
    `)
  }, 20_000)

  test('refreshes once, and sends the request again with the new access token, when the API refuses the live access token', async () => {
    const store = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        if (pathname === '/oauth2/token') {
          requests.push(`${request.method} ${pathname}`)
          return Response.json({
            access_token: 'access-token-new',
            expires_in: 300,
            refresh_token: 'refresh-token-new',
            token_type: 'Bearer',
          })
        }
        requests.push(
          `${request.method} ${pathname} ${request.headers.get('authorization')} ${await request.text()}`,
        )
        // The access token expired at the API before its `expiresAt` on the device, such as with a
        // device clock that runs slow.
        if (request.headers.get('authorization') === 'Bearer access-token')
          return Response.json(
            { error: 'invalid_token' },
            {
              headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
              status: 401,
            },
          )
        return Response.json({ ok: true })
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const response = await accounts.session.fetch({
      init: { body: 'note', method: 'POST' },
      url: 'https://api.example.com/notes',
    })

    expect({
      body: await response.json(),
      requests,
      status: response.status,
    }).toMatchInlineSnapshot(`
      {
        "body": {
          "ok": true,
        },
        "requests": [
          "POST /notes Bearer access-token note",
          "POST /oauth2/token",
          "POST /notes Bearer access-token-new note",
        ],
        "status": 200,
      }
    `)
  })

  test('refreshes once per access token, and returns the refusal, when the API refuses the access token of the refresh too', async () => {
    const store = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    let refreshes = 0
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        if (pathname === '/oauth2/token') {
          refreshes++
          requests.push(`${request.method} ${pathname}`)
          return Promise.resolve(
            Response.json({
              access_token: `access-token-${refreshes}`,
              expires_in: 300,
              refresh_token: `refresh-token-${refreshes}`,
              token_type: 'Bearer',
            }),
          )
        }
        requests.push(
          `${request.method} ${pathname} ${request.headers.get('authorization')}`,
        )
        // The API refuses each token of the app, such as an API that names another audience.
        return Promise.resolve(
          Response.json(
            { error: 'invalid_token' },
            {
              headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
              status: 401,
            },
          ),
        )
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const statuses: number[] = []
    for (const url of [
      'https://api.example.com/notes',
      'https://api.example.com/notes',
      'https://api.example.com/notes',
      // The refusals of another API still refresh the access token.
      'https://other.example.com/files',
    ])
      statuses.push((await accounts.session.fetch({ url })).status)

    expect({ requests, statuses }).toMatchInlineSnapshot(`
      {
        "requests": [
          "GET /notes Bearer access-token",
          "POST /oauth2/token",
          "GET /notes Bearer access-token-1",
          "GET /notes Bearer access-token-1",
          "GET /notes Bearer access-token-1",
          "GET /files Bearer access-token-1",
          "POST /oauth2/token",
          "GET /files Bearer access-token-2",
        ],
        "statuses": [
          401,
          401,
          401,
          401,
        ],
      }
    `)
  })

  test('refreshes once per API and instance, when two instances on one store call two APIs in turn that refuse every access token', async () => {
    const store = Store.memory()
    let refreshes = 0
    let accepts = false
    /** Returns the access token of version `version` of one Tempo ID session. */
    const jwt = (version: number) =>
      [
        { alg: 'RS256', typ: 'at+jwt' },
        { sid: 'session_1', version },
      ]
        .map((part) =>
          Base64.fromString(JSON.stringify(part), { pad: false, url: true }),
        )
        .concat('signature')
        .join('.')
    const create = () =>
      Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
          const { pathname } = new URL(new Request(input, init).url)
          if (pathname === '/oauth2/token') {
            refreshes++
            return Promise.resolve(
              Response.json({
                access_token: jwt(refreshes),
                expires_in: 300,
                refresh_token: `refresh-token-${refreshes}`,
                token_type: 'Bearer',
              }),
            )
          }
          if (accepts) return Promise.resolve(Response.json({}))
          // The API refuses each token of the app, such as an API that names another audience.
          return Promise.resolve(
            Response.json(
              { error: 'invalid_token' },
              {
                headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
                status: 401,
              },
            ),
          )
        }) as typeof globalThis.fetch,
        store,
        url: 'http://127.0.0.1:9',
      })
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]',
      {
        state: {
          session: Session.from({
            accessToken: jwt(0),
            expiresAt: Date.now() + 60 * 60 * 1000,
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    // The instances share the session through the store, as two tabs of an app do.
    const instances = [create(), create()]
    for (const accounts of instances) await accounts.session.get()
    /** Calls each API at each instance in turn, and returns the refresh requests since the start. */
    const round = async () => {
      for (const accounts of instances)
        for (const path of ['/notes', '/files'])
          await accounts.session.fetch({
            url: `https://api.example.com${path}`,
          })
      return refreshes
    }

    const refused = [await round(), await round(), await round()]
    accepts = true
    const accepted = await round()
    accepts = false
    const later = [await round(), await round()]

    // Each API refreshes once at each instance, and once more after it accepted an access token.
    expect({ accepted, later, refused }).toMatchInlineSnapshot(`
      {
        "accepted": 4,
        "later": [
          8,
          8,
        ],
        "refused": [
          4,
          4,
          4,
        ],
      }
    `)
  })

  test('refreshes again when the API refuses an access token that it accepted after its refusal', async () => {
    const store = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    // The API refuses, then accepts, the tokens in this order, such as an API whose verifier
    // changed its audience and back.
    const accepts = [false, false, true, false, true]
    let refreshes = 0
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        if (pathname === '/oauth2/token') {
          refreshes++
          requests.push(`${request.method} ${pathname}`)
          return Promise.resolve(
            Response.json({
              access_token: `access-token-${refreshes}`,
              expires_in: 300,
              refresh_token: `refresh-token-${refreshes}`,
              token_type: 'Bearer',
            }),
          )
        }
        requests.push(
          `${request.method} ${pathname} ${request.headers.get('authorization')}`,
        )
        if (accepts.shift())
          return Promise.resolve(Response.json({ notes: [] }))
        return Promise.resolve(
          Response.json(
            { error: 'invalid_token' },
            {
              headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
              status: 401,
            },
          ),
        )
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const statuses: number[] = []
    for (const _ of [0, 1, 2])
      statuses.push(
        (await accounts.session.fetch({ url: 'https://api.example.com/notes' }))
          .status,
      )

    expect({ requests, statuses }).toMatchInlineSnapshot(`
      {
        "requests": [
          "GET /notes Bearer access-token",
          "POST /oauth2/token",
          "GET /notes Bearer access-token-1",
          "GET /notes Bearer access-token-1",
          "GET /notes Bearer access-token-1",
          "POST /oauth2/token",
          "GET /notes Bearer access-token-2",
        ],
        "statuses": [
          401,
          200,
          200,
        ],
      }
    `)
  })

  test('keeps the refusal of an access token when the API fails without refusing it', async () => {
    const store = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    // The API refuses the tokens, with an outage between its refusals that says nothing of them.
    const replies = ['refuse', 'refuse', 'fail', 'refuse']
    let refreshes = 0
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        if (pathname === '/oauth2/token') {
          refreshes++
          requests.push(`${request.method} ${pathname}`)
          return Promise.resolve(
            Response.json({
              access_token: `access-token-${refreshes}`,
              expires_in: 300,
              refresh_token: `refresh-token-${refreshes}`,
              token_type: 'Bearer',
            }),
          )
        }
        requests.push(
          `${request.method} ${pathname} ${request.headers.get('authorization')}`,
        )
        if (replies.shift() === 'fail')
          return Promise.resolve(new Response(null, { status: 503 }))
        return Promise.resolve(
          Response.json(
            { error: 'invalid_token' },
            {
              headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
              status: 401,
            },
          ),
        )
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const statuses: number[] = []
    for (const _ of [0, 1, 2])
      statuses.push(
        (await accounts.session.fetch({ url: 'https://api.example.com/notes' }))
          .status,
      )

    expect({ requests, statuses }).toMatchInlineSnapshot(`
      {
        "requests": [
          "GET /notes Bearer access-token",
          "POST /oauth2/token",
          "GET /notes Bearer access-token-1",
          "GET /notes Bearer access-token-1",
          "GET /notes Bearer access-token-1",
        ],
        "statuses": [
          401,
          503,
          401,
        ],
      }
    `)
  })

  test('refreshes again when the resend of a call that shared the refresh accepts the access token', async () => {
    const store = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    let refreshes = 0
    let calls = 0
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        if (pathname === '/oauth2/token') {
          refreshes++
          requests.push(request.method + ' ' + pathname)
          return Promise.resolve(
            Response.json({
              access_token: 'access-token-' + refreshes,
              expires_in: 300,
              refresh_token: 'refresh-token-' + refreshes,
              token_type: 'Bearer',
            }),
          )
        }
        requests.push(
          request.method +
            ' ' +
            pathname +
            ' ' +
            request.headers.get('authorization'),
        )
        // The resend of the second call is the one success.
        if (++calls === 4) return Promise.resolve(Response.json({ notes: [] }))
        return Promise.resolve(
          Response.json(
            { error: 'invalid_token' },
            {
              headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
              status: 401,
            },
          ),
        )
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const url = 'https://api.example.com/notes'
    const statuses = (
      await Promise.all([
        accounts.session.fetch({ url }),
        accounts.session.fetch({ url }),
      ])
    ).map((response) => response.status)
    statuses.push((await accounts.session.fetch({ url })).status)

    expect({ requests, statuses }).toMatchInlineSnapshot(`
      {
        "requests": [
          "GET /notes Bearer access-token",
          "GET /notes Bearer access-token",
          "POST /oauth2/token",
          "GET /notes Bearer access-token-1",
          "GET /notes Bearer access-token-1",
          "GET /notes Bearer access-token-1",
          "POST /oauth2/token",
          "GET /notes Bearer access-token-2",
        ],
        "statuses": [
          401,
          200,
          401,
        ],
      }
    `)
  })

  test('records no refusal of a resend that returns after a success of its access token', async () => {
    const store = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    let refreshes = 0
    // The resend of the first call returns its refusal after the second call's success.
    let release = () => {}
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    const refusal = () =>
      Response.json(
        { error: 'invalid_token' },
        {
          headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
          status: 401,
        },
      )
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        if (pathname === '/oauth2/token') {
          refreshes++
          requests.push(request.method + ' ' + pathname)
          return Promise.resolve(
            Response.json({
              access_token: 'access-token-' + refreshes,
              expires_in: 300,
              refresh_token: 'refresh-token-' + refreshes,
              token_type: 'Bearer',
            }),
          )
        }
        requests.push(
          request.method +
            ' ' +
            pathname +
            ' ' +
            request.headers.get('authorization'),
        )
        if (requests.length === 3) return released.then(refusal)
        if (requests.length === 4)
          return Promise.resolve(Response.json({ notes: [] }))
        return Promise.resolve(refusal())
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const url = 'https://api.example.com/notes'
    const first = accounts.session.fetch({ url })
    await expect.poll(() => requests.length).toBe(3)
    const statuses = [(await accounts.session.fetch({ url })).status]
    release()
    statuses.unshift((await first).status)
    // The check of the first call's refusal reads its body in promise callbacks, which all run
    // before the next task.
    await new Promise((resolve) => setTimeout(resolve))
    statuses.push((await accounts.session.fetch({ url })).status)

    expect({ requests, statuses }).toMatchInlineSnapshot(`
      {
        "requests": [
          "GET /notes Bearer access-token",
          "POST /oauth2/token",
          "GET /notes Bearer access-token-1",
          "GET /notes Bearer access-token-1",
          "GET /notes Bearer access-token-1",
          "POST /oauth2/token",
          "GET /notes Bearer access-token-2",
        ],
        "statuses": [
          401,
          200,
          401,
        ],
      }
    `)
  })

  test('records no refusal of a response from another URL, when the fetch never sets redirected', async () => {
    const store = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    let refreshes = 0
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        if (pathname === '/oauth2/token') {
          refreshes++
          requests.push(request.method + ' ' + pathname)
          return Promise.resolve(
            Response.json({
              access_token: 'access-token-' + refreshes,
              expires_in: 300,
              refresh_token: 'refresh-token-' + refreshes,
              token_type: 'Bearer',
            }),
          )
        }
        requests.push(
          request.method +
            ' ' +
            pathname +
            ' ' +
            request.headers.get('authorization'),
        )
        // As React Native's fetch, the response of a redirect to another API names its URL, and never
        // sets `redirected`.
        const response = Response.json(
          { error: 'invalid_token' },
          {
            headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
            status: 401,
          },
        )
        Object.defineProperties(response, {
          redirected: { value: undefined },
          url: { value: 'https://auth.example.com/api' },
        })
        return Promise.resolve(response)
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const url = 'https://app.example.com/api'
    const statuses = [(await accounts.session.fetch({ url })).status]
    await new Promise((resolve) => setTimeout(resolve))
    // The refusal came from another API, so a refusal of the API of the URL still refreshes.
    statuses.push((await accounts.session.fetch({ url })).status)

    expect({ requests, statuses }).toMatchInlineSnapshot(`
      {
        "requests": [
          "GET /api Bearer access-token",
          "POST /oauth2/token",
          "GET /api Bearer access-token-1",
          "GET /api Bearer access-token-1",
          "POST /oauth2/token",
          "GET /api Bearer access-token-2",
        ],
        "statuses": [
          401,
          401,
        ],
      }
    `)
  })

  test('returns the first response of a stream body, when the app replaces the options of the call during the refresh', async () => {
    const store = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    // The refresh waits, so the app replaces the options of the call in between.
    let release = () => {}
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    let refreshing = false
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        if (pathname === '/oauth2/token') {
          requests.push(request.method + ' ' + pathname)
          refreshing = true
          await released
          return Response.json({
            access_token: 'access-token-1',
            expires_in: 300,
            refresh_token: 'refresh-token-1',
            token_type: 'Bearer',
          })
        }
        requests.push(
          request.method +
            ' ' +
            pathname +
            ' ' +
            request.headers.get('authorization') +
            ' ' +
            (await request.text()),
        )
        return Response.json(
          { error: 'invalid_token' },
          {
            headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
            status: 401,
          },
        )
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const parameters: Parameters<typeof accounts.session.fetch>[0] = {
      init: {
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('stream'))
            controller.close()
          },
        }),
        duplex: 'half',
        method: 'POST',
      } as RequestInit,
      url: 'https://app.example.com/api',
    }
    const pending = accounts.session.fetch(parameters)
    await expect.poll(() => refreshing).toBe(true)
    parameters.init = { body: 'text', method: 'POST' }
    release()
    const status = await pending.then(
      (response) => response.status,
      (error: Error) => error.name,
    )

    expect({ requests, status }).toMatchInlineSnapshot(`
      {
        "requests": [
          "POST /api Bearer access-token stream",
          "POST /oauth2/token",
        ],
        "status": 401,
      }
    `)
  })

  test('keeps the refusal of a newer token when the first resend finishes later, without waiting for body cancellation', async () => {
    const store = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    let refreshes = 0
    // Hold the first resend until another call refreshes. Its discarded body is still cancelling.
    let release = () => {}
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    let cancels = 0
    let resends = 0
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        if (pathname === '/oauth2/token') {
          refreshes++
          requests.push(request.method + ' ' + pathname)
          return Promise.resolve(
            Response.json({
              access_token: 'access-token-' + refreshes,
              expires_in: 300,
              refresh_token: 'refresh-token-' + refreshes,
              token_type: 'Bearer',
            }),
          )
        }
        requests.push(
          request.method +
            ' ' +
            pathname +
            ' ' +
            request.headers.get('authorization'),
        )
        const headers = {
          'content-type': 'application/json',
          'www-authenticate': 'Bearer error="invalid_token"',
        }
        if (requests.length === 1)
          return Promise.resolve(
            new Response(
              new ReadableStream({
                cancel: () => {
                  cancels++
                  return released
                },
              }),
              { headers, status: 401 },
            ),
          )
        if (requests.length === 3) {
          resends++
          return released.then(
            () => new Response(null, { headers, status: 401 }),
          )
        }
        return Promise.resolve(
          new Response(JSON.stringify({ error: 'invalid_token' }), {
            headers,
            status: 401,
          }),
        )
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const url = 'https://app.example.com/api'
    const pending = accounts.session.fetch({ url })
    await expect.poll(() => [cancels, resends]).toEqual([1, 1])
    // Another call refreshes, and the API refuses the token of its refresh.
    const statuses = [(await accounts.session.fetch({ url })).status]
    await new Promise((resolve) => setTimeout(resolve))
    release()
    statuses.push((await pending).status)
    await new Promise((resolve) => setTimeout(resolve))
    // The API refused the session's token after a refresh, so the call refreshes no more.
    statuses.push((await accounts.session.fetch({ url })).status)

    expect({ requests, statuses }).toMatchInlineSnapshot(`
      {
        "requests": [
          "GET /api Bearer access-token",
          "POST /oauth2/token",
          "GET /api Bearer access-token-1",
          "GET /api Bearer access-token-1",
          "POST /oauth2/token",
          "GET /api Bearer access-token-2",
          "GET /api Bearer access-token-2",
        ],
        "statuses": [
          401,
          401,
          401,
        ],
      }
    `)
  })

  test('reads the refusal record of the URL that a relative request reached, when the page changes its path during the request', async () => {
    const store = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    let refreshes = 0
    // The request of the relative URL returns its refusal after the page changed its path.
    let release = () => {}
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    const page = { href: 'https://app.example.com/notes/' }
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      value: page,
    })
    try {
      const accounts = Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init)
          const { pathname } = new URL(request.url)
          if (pathname === '/oauth2/token') {
            refreshes++
            requests.push(request.method + ' ' + pathname)
            return Promise.resolve(
              Response.json({
                access_token: 'access-token-' + refreshes,
                expires_in: 300,
                refresh_token: 'refresh-token-' + refreshes,
                token_type: 'Bearer',
              }),
            )
          }
          requests.push(
            request.method +
              ' ' +
              pathname +
              ' ' +
              request.headers.get('authorization'),
          )
          const refusal = () =>
            Response.json(
              { error: 'invalid_token' },
              {
                headers: {
                  'www-authenticate': 'Bearer error="invalid_token"',
                },
                status: 401,
              },
            )
          if (requests.length === 4) return released.then(refusal)
          return Promise.resolve(refusal())
        }) as typeof globalThis.fetch,
        store,
        url: 'http://127.0.0.1:9',
      })
      await store.setItem(name, {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      })
      await accounts.session.get()

      // The API of another path refuses each token, and records its refusal of the token of the
      // refresh.
      const statuses = [
        (
          await accounts.session.fetch({
            url: 'https://app.example.com/files/api',
          })
        ).status,
      ]
      await new Promise((resolve) => setTimeout(resolve))
      const pending = accounts.session.fetch({ url: 'api' })
      await expect.poll(() => requests.length).toBe(4)
      page.href = 'https://app.example.com/files/'
      release()
      statuses.push((await pending).status)

      expect({ requests, statuses }).toMatchInlineSnapshot(`
        {
          "requests": [
            "GET /files/api Bearer access-token",
            "POST /oauth2/token",
            "GET /files/api Bearer access-token-1",
            "GET /notes/api Bearer access-token-1",
            "POST /oauth2/token",
            "GET /notes/api Bearer access-token-2",
          ],
          "statuses": [
            401,
            401,
          ],
        }
      `)
    } finally {
      Reflect.deleteProperty(globalThis, 'location')
    }
  })

  test('keeps the refusal of the current access token, when the resend of an earlier token returns its refusal after it', async () => {
    const store = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    let refreshes = 0
    // The resend of the first call returns its refusal after the second call recorded one.
    let release = () => {}
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    const refusal = () =>
      Response.json(
        { error: 'invalid_token' },
        {
          headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
          status: 401,
        },
      )
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        if (pathname === '/oauth2/token') {
          refreshes++
          requests.push(request.method + ' ' + pathname)
          return Promise.resolve(
            Response.json({
              access_token: 'access-token-' + refreshes,
              expires_in: 300,
              refresh_token: 'refresh-token-' + refreshes,
              token_type: 'Bearer',
            }),
          )
        }
        requests.push(
          request.method +
            ' ' +
            pathname +
            ' ' +
            request.headers.get('authorization'),
        )
        if (requests.length === 3) return released.then(refusal)
        return Promise.resolve(refusal())
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const url = 'https://api.example.com/notes'
    const first = accounts.session.fetch({ url })
    await expect.poll(() => requests.length).toBe(3)
    const statuses = [(await accounts.session.fetch({ url })).status]
    release()
    statuses.unshift((await first).status)
    statuses.push((await accounts.session.fetch({ url })).status)

    expect({ requests, statuses }).toMatchInlineSnapshot(`
      {
        "requests": [
          "GET /notes Bearer access-token",
          "POST /oauth2/token",
          "GET /notes Bearer access-token-1",
          "GET /notes Bearer access-token-1",
          "POST /oauth2/token",
          "GET /notes Bearer access-token-2",
          "GET /notes Bearer access-token-2",
        ],
        "statuses": [
          401,
          401,
          401,
        ],
      }
    `)
  })

  test('refreshes again when the API accepts the access token before the check of its earlier refusal ends', async () => {
    const store = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    let refreshes = 0
    // The body of the second refusal arrives after the API accepts the token.
    let release = () => {}
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    let drained = false
    const replies = ['refuse', 'slow', 'accept', 'refuse', 'accept']
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        if (pathname === '/oauth2/token') {
          refreshes++
          requests.push(request.method + ' ' + pathname)
          return Promise.resolve(
            Response.json({
              access_token: 'access-token-' + refreshes,
              expires_in: 300,
              refresh_token: 'refresh-token-' + refreshes,
              token_type: 'Bearer',
            }),
          )
        }
        requests.push(
          request.method +
            ' ' +
            pathname +
            ' ' +
            request.headers.get('authorization'),
        )
        const reply = replies.shift()
        if (reply === 'accept')
          return Promise.resolve(Response.json({ notes: [] }))
        if (reply === 'slow') {
          const encoder = new TextEncoder()
          const chunks = [JSON.stringify({ error: 'invalid_token' })]
          const body = new ReadableStream<Uint8Array>(
            {
              // The read past the last chunk closes the body. The check reads its end and records in
              // promise callbacks, which all run before the next task marks the body drained.
              async pull(controller) {
                await released
                const chunk = chunks.shift()
                if (chunk) return controller.enqueue(encoder.encode(chunk))
                controller.close()
                setTimeout(() => {
                  drained = true
                })
              },
            },
            { highWaterMark: 0 },
          )
          return Promise.resolve(
            new Response(body, {
              headers: { 'content-type': 'application/json' },
              status: 401,
            }),
          )
        }
        return Promise.resolve(
          Response.json(
            { error: 'invalid_token' },
            {
              headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
              status: 401,
            },
          ),
        )
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const statuses: number[] = []
    const url = 'https://api.example.com/notes'
    statuses.push((await accounts.session.fetch({ url })).status)
    statuses.push((await accounts.session.fetch({ url })).status)
    release()
    await expect.poll(() => drained).toBe(true)
    statuses.push((await accounts.session.fetch({ url })).status)

    expect({ requests, statuses }).toMatchInlineSnapshot(`
      {
        "requests": [
          "GET /notes Bearer access-token",
          "POST /oauth2/token",
          "GET /notes Bearer access-token-1",
          "GET /notes Bearer access-token-1",
          "GET /notes Bearer access-token-1",
          "POST /oauth2/token",
          "GET /notes Bearer access-token-2",
        ],
        "statuses": [
          401,
          200,
          200,
        ],
      }
    `)
  })

  test('refreshes again when the API refuses an access token that a refresh beside the call supplied', async () => {
    const store = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    let refreshes = 0
    // The first call's refusal arrives after a call to another API refreshed the session.
    let release = () => {}
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    const refusal = () =>
      Response.json(
        { error: 'invalid_token' },
        {
          headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
          status: 401,
        },
      )
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        if (pathname === '/oauth2/token') {
          refreshes++
          requests.push(request.method + ' ' + pathname)
          return Response.json({
            access_token: 'access-token-' + refreshes,
            expires_in: 300,
            refresh_token: 'refresh-token-' + refreshes,
            token_type: 'Bearer',
          })
        }
        const authorization = request.headers.get('authorization')
        requests.push(request.method + ' ' + pathname + ' ' + authorization)
        if (pathname === '/other') {
          if (authorization === 'Bearer access-token') return refusal()
          release()
          return Response.json({ other: [] })
        }
        if (authorization === 'Bearer access-token') {
          await released
          return refusal()
        }
        if (authorization === 'Bearer access-token-2')
          return Response.json({ notes: [] })
        return refusal()
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const url = 'https://api.example.com/notes'
    const [notes, other] = await Promise.all([
      accounts.session.fetch({ url }),
      accounts.session.fetch({ url: 'https://api.example.com/other' }),
    ])
    const statuses = [
      notes.status,
      other.status,
      (await accounts.session.fetch({ url })).status,
    ]

    expect({ requests, statuses }).toMatchInlineSnapshot(`
      {
        "requests": [
          "GET /notes Bearer access-token",
          "GET /other Bearer access-token",
          "POST /oauth2/token",
          "GET /other Bearer access-token-1",
          "GET /notes Bearer access-token-1",
          "GET /notes Bearer access-token-1",
          "POST /oauth2/token",
          "GET /notes Bearer access-token-2",
        ],
        "statuses": [
          401,
          200,
          200,
        ],
      }
    `)
  })

  test('refreshes once, and returns the refusal, when the API refuses the live access token of a request with a stream body', async () => {
    const store = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        if (pathname === '/oauth2/token') {
          requests.push(`${request.method} ${pathname}`)
          return Response.json({
            access_token: 'access-token-new',
            expires_in: 300,
            refresh_token: 'refresh-token-new',
            token_type: 'Bearer',
          })
        }
        // The API reads the body, which consumes a stream, as a network transport does.
        const authorization = request.headers.get('authorization')
        requests.push(
          `${request.method} ${pathname} ${authorization} ${await request.text()}`,
        )
        // The access token expired at the API before its `expiresAt` on the device, such as with a
        // device clock that runs slow.
        if (authorization === 'Bearer access-token')
          return Response.json(
            { error: 'invalid_token' },
            {
              headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
              status: 401,
            },
          )
        return Response.json({ ok: true })
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    // A stream body reads once, so the call cannot send the request again.
    const upload = await accounts.session.fetch({
      init: {
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('note'))
            controller.close()
          },
        }),
        duplex: 'half',
        method: 'POST',
      } as RequestInit,
      url: 'https://api.example.com/notes',
    })
    const next = await accounts.session.fetch({
      url: 'https://api.example.com/notes',
    })

    expect({
      requests,
      statuses: [upload.status, next.status],
    }).toMatchInlineSnapshot(`
      {
        "requests": [
          "POST /notes Bearer access-token note",
          "POST /oauth2/token",
          "GET /notes Bearer access-token-new ",
        ],
        "statuses": [
          401,
          200,
        ],
      }
    `)
  })

  test('refreshes once, and sends an Expo `File` again, when the API refuses the live access token of the upload', async () => {
    const store = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (async (input: RequestInfo | URL, init: RequestInit = {}) => {
        const { pathname } = new URL(String(input))
        if (pathname === '/oauth2/token') {
          requests.push(`${init.method} ${pathname}`)
          return Response.json({
            access_token: 'access-token-new',
            expires_in: 300,
            refresh_token: 'refresh-token-new',
            token_type: 'Bearer',
          })
        }
        // Expo's `fetch` reads a body with `arrayBuffer` and `type` as a `Blob`, at each send.
        const authorization = new Headers(init.headers).get('authorization')
        const body = await new Response(
          await (init.body as Blob).arrayBuffer(),
        ).text()
        requests.push(`${init.method} ${pathname} ${authorization} ${body}`)
        // The access token expired at the API during the upload.
        if (authorization === 'Bearer access-token')
          return Response.json({ error: 'invalid_token' }, { status: 401 })
        return Response.json({ ok: true })
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    // The `File` of `expo-file-system` implements `Blob`, and extends the native module's class.
    const blob = new Blob(['photo'], { type: 'image/jpeg' })
    const file = {
      arrayBuffer: () => blob.arrayBuffer(),
      bytes: () => blob.bytes(),
      size: blob.size,
      slice: (start, end, contentType) => blob.slice(start, end, contentType),
      stream: () => blob.stream(),
      text: () => blob.text(),
      type: blob.type,
    } satisfies Blob
    const upload = await accounts.session.fetch({
      init: { body: file, method: 'POST' },
      url: 'https://api.example.com/photos',
    })

    expect({ requests, status: upload.status }).toMatchInlineSnapshot(`
      {
        "requests": [
          "POST /photos Bearer access-token photo",
          "POST /oauth2/token",
          "POST /photos Bearer access-token-new photo",
        ],
        "status": 200,
      }
    `)
  })

  test('refreshes once, and sends the request again, when the API refuses the live access token with a JSON body and no challenge', async () => {
    const store = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        if (pathname === '/oauth2/token') {
          requests.push(`${request.method} ${pathname}`)
          return Promise.resolve(
            Response.json({
              access_token: 'access-token-new',
              expires_in: 300,
              refresh_token: 'refresh-token-new',
              token_type: 'Bearer',
            }),
          )
        }
        requests.push(
          `${request.method} ${pathname} ${request.headers.get('authorization')}`,
        )
        // The API answers as the example of `tokens.verifyAccessToken` does, and a cross-origin page
        // reads no `WWW-Authenticate` header that the API does not expose.
        if (request.headers.get('authorization') === 'Bearer access-token')
          return Promise.resolve(
            Response.json({ error: 'invalid_token' }, { status: 401 }),
          )
        return Promise.resolve(Response.json({ ok: true }))
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const response = await accounts.session.fetch({
      init: { body: 'note', method: 'POST' },
      url: 'https://api.example.com/notes',
    })

    expect({
      body: await response.json(),
      requests,
      status: response.status,
    }).toMatchInlineSnapshot(`
      {
        "body": {
          "ok": true,
        },
        "requests": [
          "POST /notes Bearer access-token",
          "POST /oauth2/token",
          "POST /notes Bearer access-token-new",
        ],
        "status": 200,
      }
    `)
  })

  test('returns the refusal, and signs out, when Tempo ID refuses the refresh token after the API refuses the access token', async () => {
    const store = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      // The user's Tempo ID session ended elsewhere, so Tempo ID and the API refuse both tokens.
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        requests.push(`${request.method} ${pathname}`)
        if (pathname === '/oauth2/token')
          return Promise.resolve(
            Response.json(
              {
                error: 'invalid_grant',
                error_description: 'invalid refresh token',
              },
              { status: 400 },
            ),
          )
        return Promise.resolve(
          Response.json(
            { error: 'invalid_token' },
            {
              headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
              status: 401,
            },
          ),
        )
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const response = await accounts.session.fetch({
      url: 'https://api.example.com/me',
    })

    expect({
      requests,
      status: response.status,
      session: accounts.session.status.get().status,
    }).toMatchInlineSnapshot(`
      {
        "requests": [
          "GET /me",
          "POST /oauth2/token",
        ],
        "session": "signedOut",
        "status": 401,
      }
    `)
  })

  test('sends one refresh request for two requests that the API refuses with one access token, when the refresh fails', async () => {
    const store = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      // Tempo ID answers the refresh with an error that refuses no token, so the session keeps its
      // tokens.
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        requests.push(`${request.method} ${pathname}`)
        if (pathname === '/oauth2/token')
          return Promise.resolve(
            Response.json({ error: 'invalid_request' }, { status: 400 }),
          )
        return Promise.resolve(
          Response.json(
            { error: 'invalid_token' },
            {
              headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
              status: 401,
            },
          ),
        )
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const results = await Promise.all(
      ['/a', '/b'].map((path) =>
        accounts.session.fetch({ url: `https://api.example.com${path}` }).then(
          (response) => response.status,
          (error: Error) => `${error.name}: ${error.message}`,
        ),
      ),
    )

    expect({
      requests: requests.toSorted(),
      results,
      session: accounts.session.status.get().status,
    }).toMatchInlineSnapshot(`
      {
        "requests": [
          "GET /a",
          "GET /b",
          "POST /oauth2/token",
        ],
        "results": [
          401,
          401,
        ],
        "session": "signedIn",
      }
    `)
  })

  test('ends the session when the API refuses one access token at two requests, and another context saved tokens between their reads, whose refresh Tempo ID refuses', async () => {
    const store = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    const answers = new Map<string, () => void>()
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      // The user's Tempo ID session ended elsewhere, so Tempo ID refuses each token. The API holds
      // each refusal of the first access token until the test releases it.
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        if (pathname === '/oauth2/token') {
          requests.push(`${request.method} ${pathname}`)
          return Promise.resolve(
            Response.json(
              {
                error: 'invalid_grant',
                error_description: 'invalid refresh token',
              },
              { status: 400 },
            ),
          )
        }
        requests.push(
          `${request.method} ${pathname} ${request.headers.get('authorization')}`,
        )
        const refusal = () =>
          Response.json(
            { error: 'invalid_token' },
            {
              headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
              status: 401,
            },
          )
        if (request.headers.get('authorization') !== 'Bearer access-token')
          return Promise.resolve(refusal())
        return new Promise<Response>((resolve) => {
          answers.set(pathname, () => resolve(refusal()))
        })
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    const user = { email: 'user@example.com', id: 'user_1' }
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user,
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const first = accounts.session.fetch({ url: 'https://api.example.com/a' })
    await expect.poll(() => answers.has('/a')).toBe(true)
    // Tokens received in the millisecond of a request's read count as earlier, so the other
    // context receives its tokens in a later millisecond.
    const readAt = Date.now()
    await expect.poll(() => Date.now()).toBeGreaterThan(readAt)
    const receivedAt = Date.now()
    await expect.poll(() => Date.now()).toBeGreaterThan(receivedAt)
    // Another context, such as another process on the store, saves tokens after the first request
    // read its access token and before the second one reads it. This instance reads them only
    // under the session's lock.
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token-other',
          expiresAt: Date.now() + 60 * 60 * 1000,
          receivedAt,
          refreshToken: 'refresh-token-other',
          user,
        }),
      },
      version: 0,
    })
    const second = accounts.session.fetch({ url: 'https://api.example.com/b' })
    await expect.poll(() => answers.has('/b')).toBe(true)
    answers.get('/a')?.()
    answers.get('/b')?.()
    const statuses = await Promise.all(
      [first, second].map((response) =>
        response.then((response) => response.status),
      ),
    )

    // The revocation of the refused tokens and the refresh run concurrently.
    expect({
      requests: requests.toSorted(),
      session: accounts.session.status.get().status,
      statuses,
    }).toMatchInlineSnapshot(`
      {
        "requests": [
          "GET /a Bearer access-token",
          "GET /a Bearer access-token-other",
          "GET /b Bearer access-token",
          "POST /oauth2/revoke null",
          "POST /oauth2/token",
        ],
        "session": "signedOut",
        "statuses": [
          401,
          401,
        ],
      }
    `)
  })

  test('sends one refresh request for two later requests that the API refuses with one access token, after another context saved tokens between the reads, and one for those tokens, which the API refuses too, when the refreshes fail', async () => {
    const store = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    const answers = new Map<string, () => void>()
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      // Tempo ID answers the refresh with an error that refuses no token, so the session keeps its
      // tokens. The API refuses each token, and holds each refusal of the first access token until
      // the test releases it.
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        if (pathname === '/oauth2/token') {
          requests.push(`${request.method} ${pathname}`)
          return Promise.resolve(
            Response.json({ error: 'invalid_request' }, { status: 400 }),
          )
        }
        requests.push(
          `${request.method} ${pathname} ${request.headers.get('authorization')}`,
        )
        const refusal = () =>
          Response.json(
            { error: 'invalid_token' },
            {
              headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
              status: 401,
            },
          )
        if (request.headers.get('authorization') !== 'Bearer access-token')
          return Promise.resolve(refusal())
        return new Promise<Response>((resolve) => {
          answers.set(pathname, () => resolve(refusal()))
        })
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    const user = { email: 'user@example.com', id: 'user_1' }
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user,
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const first = accounts.session.fetch({ url: 'https://api.example.com/a' })
    await expect.poll(() => answers.has('/a')).toBe(true)
    // Tokens received in the millisecond of a request's read count as earlier, so the other
    // context receives its tokens in a later millisecond.
    const readAt = Date.now()
    await expect.poll(() => Date.now()).toBeGreaterThan(readAt)
    const receivedAt = Date.now()
    await expect.poll(() => Date.now()).toBeGreaterThan(receivedAt)
    // Another context, such as another process on the store, saves tokens after the first request
    // read its access token and before the second one reads it. This instance reads them only
    // under the session's lock.
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token-other',
          expiresAt: Date.now() + 60 * 60 * 1000,
          receivedAt,
          refreshToken: 'refresh-token-other',
          user,
        }),
      },
      version: 0,
    })
    const second = accounts.session.fetch({ url: 'https://api.example.com/b' })
    const third = accounts.session.fetch({ url: 'https://api.example.com/c' })
    await expect.poll(() => answers.size).toBe(3)
    answers.get('/a')?.()
    answers.get('/b')?.()
    answers.get('/c')?.()
    const statuses = await Promise.all(
      [first, second, third].map((response) =>
        response.then((response) => response.status),
      ),
    )

    // The resends and the refreshes run concurrently. The first request adopted the other
    // context's tokens, which Tempo ID did not issue after the refusal, so their refusal refreshes.
    expect({
      requests: requests.toSorted(),
      session: accounts.session.status.get().status,
      statuses,
    }).toMatchInlineSnapshot(`
      {
        "requests": [
          "GET /a Bearer access-token",
          "GET /a Bearer access-token-other",
          "GET /b Bearer access-token",
          "GET /c Bearer access-token",
          "POST /oauth2/revoke null",
          "POST /oauth2/token",
          "POST /oauth2/token",
        ],
        "session": "signedIn",
        "statuses": [
          401,
          401,
          401,
        ],
      }
    `)
  })

  test('sends one refresh request for two requests that the API refuses with one access token, when the second reads it after the refresh received new tokens and before it held them', async () => {
    const memory = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    let held = false
    let release = () => {}
    const saved = new Promise<void>((resolve) => {
      release = resolve
    })
    // After the token response, the store holds each read until the test releases it, as a slow
    // store does, so the instance holds the refused access token after the response.
    const store: Store.Store = {
      ...memory,
      getItem: async (key) => {
        if (requests.includes('POST /oauth2/token')) {
          held = true
          await saved
        }
        return memory.getItem(key)
      },
    }
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        if (pathname === '/oauth2/token') {
          requests.push(`${request.method} ${pathname}`)
          return Promise.resolve(
            Response.json({
              access_token: 'access-token-new',
              expires_in: 300,
              refresh_token: 'refresh-token-new',
              token_type: 'Bearer',
            }),
          )
        }
        requests.push(
          `${request.method} ${pathname} ${request.headers.get('authorization')}`,
        )
        if (request.headers.get('authorization') === 'Bearer access-token')
          return Promise.resolve(
            Response.json(
              { error: 'invalid_token' },
              {
                headers: {
                  'www-authenticate': 'Bearer error="invalid_token"',
                },
                status: 401,
              },
            ),
          )
        return Promise.resolve(Response.json({ ok: true }))
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const first = accounts.session.fetch({ url: 'https://api.example.com/a' })
    await expect.poll(() => held).toBe(true)
    const receivedAt = Date.now()
    await expect.poll(() => Date.now()).toBeGreaterThan(receivedAt)
    const second = accounts.session.fetch({ url: 'https://api.example.com/b' })
    await expect
      .poll(() => requests.includes('GET /b Bearer access-token'))
      .toBe(true)
    release()
    const statuses = await Promise.all(
      [first, second].map((response) =>
        response.then((response) => response.status),
      ),
    )

    expect({ requests: requests.toSorted(), statuses }).toMatchInlineSnapshot(`
      {
        "requests": [
          "GET /a Bearer access-token",
          "GET /a Bearer access-token-new",
          "GET /b Bearer access-token",
          "GET /b Bearer access-token-new",
          "POST /oauth2/token",
        ],
        "statuses": [
          200,
          200,
        ],
      }
    `)
  })

  test('sends one refresh request, and keeps the session of another user, for a session.refresh that joins the refresh after a refusal whose save a sign-in of that user supersedes', async () => {
    const memory = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    let held = false
    let release = () => {}
    const saved = new Promise<void>((resolve) => {
      release = resolve
    })
    // After the token response, the store holds each read until the test releases it, as a slow
    // store does, so the instance holds the refused access token after the response.
    const store: Store.Store = {
      ...memory,
      getItem: async (key) => {
        if (requests.includes('POST /oauth2/token')) {
          held = true
          await saved
        }
        return memory.getItem(key)
      },
    }
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        if (pathname === '/oauth2/token') {
          // An exchange ends in a later millisecond than it starts, as over a network.
          const sentAt = Date.now()
          await expect.poll(() => Date.now()).toBeGreaterThan(sentAt)
          requests.push(`${request.method} ${pathname}`)
          const count = requests.filter(
            (entry) => entry === 'POST /oauth2/token',
          ).length
          return Promise.resolve(
            Response.json({
              access_token: `access-token-${count}`,
              expires_in: 300,
              refresh_token: `refresh-token-${count}`,
              token_type: 'Bearer',
            }),
          )
        }
        requests.push(
          `${request.method} ${pathname} ${request.headers.get('authorization')}`,
        )
        if (request.headers.get('authorization') === 'Bearer access-token')
          return Promise.resolve(
            Response.json(
              { error: 'invalid_token' },
              {
                headers: {
                  'www-authenticate': 'Bearer error="invalid_token"',
                },
                status: 401,
              },
            ),
          )
        return Promise.resolve(Response.json({ ok: true }))
      }) as typeof globalThis.fetch,
      plugins: [
        Plugin.from({
          actions: (context) => ({
            commit: (session: Session.Any) =>
              context.session.change().commit(session),
          }),
          id: 'test',
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const response = accounts.session.fetch({
      url: 'https://api.example.com/a',
    })
    await expect.poll(() => held).toBe(true)
    const receivedAt = Date.now()
    await expect.poll(() => Date.now()).toBeGreaterThan(receivedAt)
    const refreshed = accounts.session.refresh()
    // A sign-in of another user commits before the refresh saves its tokens.
    const committed = accounts.test.commit(
      Session.from({
        accessToken: 'access-token-another',
        expiresAt: Date.now() + 300_000,
        receivedAt: Date.now(),
        refreshToken: 'refresh-token-another',
        user: { email: 'another@example.com', id: 'user_2' },
      }),
    )
    release()
    const [status, session] = await Promise.all([
      response.then((response) => response.status),
      refreshed,
      committed,
    ])

    expect({
      accessToken: session?.accessToken,
      requests,
      status,
    }).toMatchInlineSnapshot(`
      {
        "accessToken": "access-token-another",
        "requests": [
          "GET /a Bearer access-token",
          "POST /oauth2/token",
          "POST /oauth2/revoke null",
        ],
        "status": 401,
      }
    `)
  })

  test('sends one refresh request, and keeps the tokens of a sign-in of the same user, for a session.refresh that joins the refresh after a refusal whose save that sign-in supersedes', async () => {
    const memory = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    let held = false
    let release = () => {}
    const saved = new Promise<void>((resolve) => {
      release = resolve
    })
    // After the token response, the store holds each read until the test releases it, as a slow
    // store does, so the instance holds the refused access token after the response.
    const store: Store.Store = {
      ...memory,
      getItem: async (key) => {
        if (requests.includes('POST /oauth2/token')) {
          held = true
          await saved
        }
        return memory.getItem(key)
      },
    }
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        if (pathname === '/oauth2/token') {
          // An exchange ends in a later millisecond than it starts, as over a network.
          const sentAt = Date.now()
          await expect.poll(() => Date.now()).toBeGreaterThan(sentAt)
          requests.push(`${request.method} ${pathname}`)
          const count = requests.filter(
            (entry) => entry === 'POST /oauth2/token',
          ).length
          return Promise.resolve(
            Response.json({
              access_token: `access-token-${count}`,
              expires_in: 300,
              refresh_token: `refresh-token-${count}`,
              token_type: 'Bearer',
            }),
          )
        }
        requests.push(
          `${request.method} ${pathname} ${request.headers.get('authorization')}`,
        )
        if (request.headers.get('authorization') === 'Bearer access-token')
          return Promise.resolve(
            Response.json(
              { error: 'invalid_token' },
              {
                headers: {
                  'www-authenticate': 'Bearer error="invalid_token"',
                },
                status: 401,
              },
            ),
          )
        return Promise.resolve(Response.json({ ok: true }))
      }) as typeof globalThis.fetch,
      plugins: [
        Plugin.from({
          actions: (context) => ({
            commit: (session: Session.Any) =>
              context.session.change().commit(session),
          }),
          id: 'test',
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const response = accounts.session.fetch({
      url: 'https://api.example.com/a',
    })
    await expect.poll(() => held).toBe(true)
    const receivedAt = Date.now()
    await expect.poll(() => Date.now()).toBeGreaterThan(receivedAt)
    const refreshed = accounts.session.refresh()
    const startedAt = Date.now()
    await expect.poll(() => Date.now()).toBeGreaterThan(startedAt)
    // A sign-in of the same user, after the call started, commits before the refresh saves its
    // tokens.
    const committed = accounts.test.commit(
      Session.from({
        accessToken: 'access-token-signed-in',
        expiresAt: Date.now() + 300_000,
        receivedAt: Date.now(),
        refreshToken: 'refresh-token-signed-in',
        user: { email: 'user@example.com', id: 'user_1' },
      }),
    )
    release()
    const [status, session] = await Promise.all([
      response.then((response) => response.status),
      refreshed,
      committed,
    ])

    expect({
      accessToken: session?.accessToken,
      requests,
      status,
    }).toMatchInlineSnapshot(`
      {
        "accessToken": "access-token-signed-in",
        "requests": [
          "GET /a Bearer access-token",
          "POST /oauth2/token",
          "POST /oauth2/revoke null",
          "GET /a Bearer access-token-signed-in",
        ],
        "status": 200,
      }
    `)
  })

  test('sends one refresh request, and keeps the session of another user, for a later refusal that joins the refresh after a first refusal whose save a sign-in of that user supersedes', async () => {
    const memory = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    let held = false
    let release = () => {}
    const saved = new Promise<void>((resolve) => {
      release = resolve
    })
    // After the token response, the store holds each read until the test releases it, as a slow
    // store does, so the instance holds the refused access token after the response.
    const store: Store.Store = {
      ...memory,
      getItem: async (key) => {
        if (requests.includes('POST /oauth2/token')) {
          held = true
          await saved
        }
        return memory.getItem(key)
      },
    }
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        if (pathname === '/oauth2/token') {
          // An exchange ends in a later millisecond than it starts, as over a network.
          const sentAt = Date.now()
          await expect.poll(() => Date.now()).toBeGreaterThan(sentAt)
          requests.push(`${request.method} ${pathname}`)
          const count = requests.filter(
            (entry) => entry === 'POST /oauth2/token',
          ).length
          return Promise.resolve(
            Response.json({
              access_token: `access-token-${count}`,
              expires_in: 300,
              refresh_token: `refresh-token-${count}`,
              token_type: 'Bearer',
            }),
          )
        }
        requests.push(
          `${request.method} ${pathname} ${request.headers.get('authorization')}`,
        )
        if (request.headers.get('authorization') === 'Bearer access-token')
          return Promise.resolve(
            Response.json(
              { error: 'invalid_token' },
              {
                headers: {
                  'www-authenticate': 'Bearer error="invalid_token"',
                },
                status: 401,
              },
            ),
          )
        return Promise.resolve(Response.json({ ok: true }))
      }) as typeof globalThis.fetch,
      plugins: [
        Plugin.from({
          actions: (context) => ({
            commit: (session: Session.Any) =>
              context.session.change().commit(session),
          }),
          id: 'test',
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const response = accounts.session.fetch({
      url: 'https://api.example.com/a',
    })
    await expect.poll(() => held).toBe(true)
    const receivedAt = Date.now()
    await expect.poll(() => Date.now()).toBeGreaterThan(receivedAt)
    // The other user's sign-in receives its tokens before the second request reads its token.
    const signedInAt = Date.now()
    await expect.poll(() => Date.now()).toBeGreaterThan(signedInAt)
    const second = accounts.session.fetch({
      url: 'https://api.example.com/b',
    })
    await expect
      .poll(() => requests.includes('GET /b Bearer access-token'))
      .toBe(true)
    const refusedAt = Date.now()
    await expect.poll(() => Date.now()).toBeGreaterThan(refusedAt + 1)
    // The sign-in commits before the refresh saves its tokens.
    const committed = accounts.test.commit(
      Session.from({
        accessToken: 'access-token-another',
        expiresAt: signedInAt + 300_000,
        receivedAt: signedInAt,
        refreshToken: 'refresh-token-another',
        user: { email: 'another@example.com', id: 'user_2' },
      }),
    )
    release()
    const [statuses] = await Promise.all([
      Promise.all(
        [response, second].map((request) =>
          request.then((response) => response.status),
        ),
      ),
      committed,
    ])

    expect({
      accessToken: (await accounts.session.get())?.accessToken,
      requests,
      statuses,
    }).toMatchInlineSnapshot(`
      {
        "accessToken": "access-token-another",
        "requests": [
          "GET /a Bearer access-token",
          "POST /oauth2/token",
          "GET /b Bearer access-token",
          "POST /oauth2/revoke null",
        ],
        "statuses": [
          401,
          401,
        ],
      }
    `)
  })

  test('sends one refresh request for a request that the API refuses and a session.refresh that starts after the refresh received new tokens and before it held them', async () => {
    const memory = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    let held = false
    let release = () => {}
    const saved = new Promise<void>((resolve) => {
      release = resolve
    })
    // After the token response, the store holds each read until the test releases it, as a slow
    // store does, so the instance holds the refused access token after the response.
    const store: Store.Store = {
      ...memory,
      getItem: async (key) => {
        if (requests.includes('POST /oauth2/token')) {
          held = true
          await saved
        }
        return memory.getItem(key)
      },
    }
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        if (pathname === '/oauth2/token') {
          // An exchange ends in a later millisecond than it starts, as over a network.
          const sentAt = Date.now()
          await expect.poll(() => Date.now()).toBeGreaterThan(sentAt)
          requests.push(`${request.method} ${pathname}`)
          const count = requests.filter(
            (entry) => entry === 'POST /oauth2/token',
          ).length
          return Promise.resolve(
            Response.json({
              access_token: `access-token-${count}`,
              expires_in: 300,
              refresh_token: `refresh-token-${count}`,
              token_type: 'Bearer',
            }),
          )
        }
        requests.push(
          `${request.method} ${pathname} ${request.headers.get('authorization')}`,
        )
        if (request.headers.get('authorization') === 'Bearer access-token')
          return Promise.resolve(
            Response.json(
              { error: 'invalid_token' },
              {
                headers: {
                  'www-authenticate': 'Bearer error="invalid_token"',
                },
                status: 401,
              },
            ),
          )
        return Promise.resolve(Response.json({ ok: true }))
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const response = accounts.session.fetch({
      url: 'https://api.example.com/a',
    })
    await expect.poll(() => held).toBe(true)
    const receivedAt = Date.now()
    await expect.poll(() => Date.now()).toBeGreaterThan(receivedAt)
    const refreshed = accounts.session.refresh()
    release()
    const [status, session] = await Promise.all([
      response.then((response) => response.status),
      refreshed,
    ])

    expect({
      accessToken: session?.accessToken,
      requests,
      status,
    }).toMatchInlineSnapshot(`
      {
        "accessToken": "access-token-1",
        "requests": [
          "GET /a Bearer access-token",
          "POST /oauth2/token",
          "GET /a Bearer access-token-1",
        ],
        "status": 200,
      }
    `)
  })

  test('sends one refresh request for a session.refresh and a request that the API refuses after the refresh received new tokens and before it held them', async () => {
    const memory = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    let held = false
    let release = () => {}
    const saved = new Promise<void>((resolve) => {
      release = resolve
    })
    // After the token response, the store holds each read until the test releases it, as a slow
    // store does, so the instance holds the refused access token after the response.
    const store: Store.Store = {
      ...memory,
      getItem: async (key) => {
        if (requests.includes('POST /oauth2/token')) {
          held = true
          await saved
        }
        return memory.getItem(key)
      },
    }
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        if (pathname === '/oauth2/token') {
          // An exchange ends in a later millisecond than it starts, as over a network.
          const sentAt = Date.now()
          await expect.poll(() => Date.now()).toBeGreaterThan(sentAt)
          requests.push(`${request.method} ${pathname}`)
          const count = requests.filter(
            (entry) => entry === 'POST /oauth2/token',
          ).length
          return Promise.resolve(
            Response.json({
              access_token: `access-token-${count}`,
              expires_in: 300,
              refresh_token: `refresh-token-${count}`,
              token_type: 'Bearer',
            }),
          )
        }
        requests.push(
          `${request.method} ${pathname} ${request.headers.get('authorization')}`,
        )
        if (request.headers.get('authorization') === 'Bearer access-token')
          return Promise.resolve(
            Response.json(
              { error: 'invalid_token' },
              {
                headers: {
                  'www-authenticate': 'Bearer error="invalid_token"',
                },
                status: 401,
              },
            ),
          )
        return Promise.resolve(Response.json({ ok: true }))
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const refreshed = accounts.session.refresh()
    await expect.poll(() => held).toBe(true)
    const receivedAt = Date.now()
    await expect.poll(() => Date.now()).toBeGreaterThan(receivedAt)
    const response = accounts.session.fetch({
      url: 'https://api.example.com/a',
    })
    await expect
      .poll(() => requests.includes('GET /a Bearer access-token'))
      .toBe(true)
    release()
    const [status, session] = await Promise.all([
      response.then((response) => response.status),
      refreshed,
    ])

    expect({
      accessToken: session?.accessToken,
      requests,
      status,
    }).toMatchInlineSnapshot(`
      {
        "accessToken": "access-token-1",
        "requests": [
          "POST /oauth2/token",
          "GET /a Bearer access-token",
          "GET /a Bearer access-token-1",
        ],
        "status": 200,
      }
    `)
  })

  test('sends one refresh request for a request whose resend with the tokens that another context received the API refuses, and a session.refresh that starts after the refresh received new tokens and before it held them', async () => {
    const memory = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    let held = false
    let release = () => {}
    const saved = new Promise<void>((resolve) => {
      release = resolve
    })
    // After the token response, the store holds each read until the test releases it, as a slow
    // store does, so the instance holds the refused access token after the response.
    const store: Store.Store = {
      ...memory,
      getItem: async (key) => {
        if (requests.includes('POST /oauth2/token')) {
          held = true
          await saved
        }
        return memory.getItem(key)
      },
    }
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        // A revocation of a replaced refresh token runs in the background, so the test ignores it.
        if (pathname === '/oauth2/revoke') return new Response(null)
        if (pathname === '/oauth2/token') {
          // An exchange ends in a later millisecond than it starts, as over a network.
          const sentAt = Date.now()
          await expect.poll(() => Date.now()).toBeGreaterThan(sentAt)
          requests.push(`${request.method} ${pathname}`)
          const count = requests.filter(
            (entry) => entry === 'POST /oauth2/token',
          ).length
          return Promise.resolve(
            Response.json({
              access_token: `access-token-${count}`,
              expires_in: 300,
              refresh_token: `refresh-token-${count}`,
              token_type: 'Bearer',
            }),
          )
        }
        requests.push(
          `${request.method} ${pathname} ${request.headers.get('authorization')}`,
        )
        // Another context, such as another tab, refreshed during the request, in a later
        // millisecond than the request read its token, and saved its tokens.
        if (request.headers.get('authorization') === 'Bearer access-token') {
          const sentAt = Date.now()
          await expect.poll(() => Date.now()).toBeGreaterThan(sentAt)
          await memory.setItem(name, {
            state: {
              session: Session.from({
                accessToken: 'access-token-other',
                expiresAt: Date.now() + 300_000,
                receivedAt: Date.now(),
                refreshToken: 'refresh-token-other',
                user: { email: 'user@example.com', id: 'user_1' },
              }),
            },
            version: 0,
          })
        }
        // The API refuses the tokens of both contexts.
        if (
          request.headers.get('authorization') === 'Bearer access-token' ||
          request.headers.get('authorization') === 'Bearer access-token-other'
        )
          return Promise.resolve(
            Response.json(
              { error: 'invalid_token' },
              {
                headers: {
                  'www-authenticate': 'Bearer error="invalid_token"',
                },
                status: 401,
              },
            ),
          )
        return Promise.resolve(Response.json({ ok: true }))
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 290_000,
          receivedAt: Date.now() - 10_000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const response = accounts.session.fetch({
      url: 'https://api.example.com/a',
    })
    await expect.poll(() => held).toBe(true)
    const receivedAt = Date.now()
    await expect.poll(() => Date.now()).toBeGreaterThan(receivedAt)
    const refreshed = accounts.session.refresh()
    release()
    const [status, session] = await Promise.all([
      response.then((response) => response.status),
      refreshed,
    ])

    expect({
      accessToken: session?.accessToken,
      requests,
      status,
    }).toMatchInlineSnapshot(`
      {
        "accessToken": "access-token-1",
        "requests": [
          "GET /a Bearer access-token",
          "GET /a Bearer access-token-other",
          "POST /oauth2/token",
          "GET /a Bearer access-token-1",
        ],
        "status": 200,
      }
    `)
  })

  test('sends one refresh request for a request whose resend with the tokens that another context received the API refuses, after a refresh after a first refusal of those tokens received new tokens and before it held them', async () => {
    const memory = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    let held = false
    let release = () => {}
    const saved = new Promise<void>((resolve) => {
      release = resolve
    })
    let refuse = () => {}
    const resent = new Promise<void>((resolve) => {
      refuse = resolve
    })
    // After the token response, the store holds each read until the test releases it, as a slow
    // store does, so the instance holds the refused access token after the response.
    const store: Store.Store = {
      ...memory,
      getItem: async (key) => {
        if (requests.includes('POST /oauth2/token')) {
          held = true
          await saved
        }
        return memory.getItem(key)
      },
    }
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        // A revocation of a replaced refresh token runs in the background, so the test ignores it.
        if (pathname === '/oauth2/revoke') return new Response(null)
        if (pathname === '/oauth2/token') {
          // An exchange ends in a later millisecond than it starts, as over a network.
          const sentAt = Date.now()
          await expect.poll(() => Date.now()).toBeGreaterThan(sentAt)
          requests.push(`${request.method} ${pathname}`)
          const count = requests.filter(
            (entry) => entry === 'POST /oauth2/token',
          ).length
          return Promise.resolve(
            Response.json({
              access_token: `access-token-${count}`,
              expires_in: 300,
              refresh_token: `refresh-token-${count}`,
              token_type: 'Bearer',
            }),
          )
        }
        requests.push(
          `${request.method} ${pathname} ${request.headers.get('authorization')}`,
        )
        // Another context, such as another tab, refreshed during the request, in a later
        // millisecond than the request read its token, and saved its tokens.
        if (request.headers.get('authorization') === 'Bearer access-token') {
          const sentAt = Date.now()
          await expect.poll(() => Date.now()).toBeGreaterThan(sentAt)
          await memory.setItem(name, {
            state: {
              session: Session.from({
                accessToken: 'access-token-other',
                expiresAt: Date.now() + 300_000,
                receivedAt: Date.now(),
                refreshToken: 'refresh-token-other',
                user: { email: 'user@example.com', id: 'user_1' },
              }),
            },
            version: 0,
          })
        }
        // The API refuses the resend once the test lets it.
        if (
          pathname === '/a' &&
          request.headers.get('authorization') === 'Bearer access-token-other'
        )
          await resent
        // The API refuses the tokens of both contexts.
        if (
          request.headers.get('authorization') === 'Bearer access-token' ||
          request.headers.get('authorization') === 'Bearer access-token-other'
        )
          return Promise.resolve(
            Response.json(
              { error: 'invalid_token' },
              {
                headers: {
                  'www-authenticate': 'Bearer error="invalid_token"',
                },
                status: 401,
              },
            ),
          )
        return Promise.resolve(Response.json({ ok: true }))
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 290_000,
          receivedAt: Date.now() - 10_000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const response = accounts.session.fetch({
      url: 'https://api.example.com/a',
    })
    await expect
      .poll(() => requests.includes('GET /a Bearer access-token-other'))
      .toBe(true)
    // A second request reads the adopted access token, and the API refuses it at once.
    const second = accounts.session.fetch({
      url: 'https://api.example.com/b',
    })
    await expect.poll(() => held).toBe(true)
    const receivedAt = Date.now()
    await expect.poll(() => Date.now()).toBeGreaterThan(receivedAt)
    refuse()
    const refusedAt = Date.now()
    await expect.poll(() => Date.now()).toBeGreaterThan(refusedAt)
    release()
    const statuses = await Promise.all(
      [response, second].map((request) =>
        request.then((response) => response.status),
      ),
    )

    expect({
      requests: requests.toSorted(),
      statuses,
    }).toMatchInlineSnapshot(`
      {
        "requests": [
          "GET /a Bearer access-token",
          "GET /a Bearer access-token-1",
          "GET /a Bearer access-token-other",
          "GET /b Bearer access-token-1",
          "GET /b Bearer access-token-other",
          "POST /oauth2/token",
        ],
        "statuses": [
          200,
          200,
        ],
      }
    `)
  })

  test('returns the refusal, and sends one refresh request, for a request whose resend with the tokens that another context received the API refuses, when a sign-in of another user supersedes the save of a session.refresh that started with them', async () => {
    const memory = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    let held = false
    let release = () => {}
    const saved = new Promise<void>((resolve) => {
      release = resolve
    })
    let refuse = () => {}
    const resent = new Promise<void>((resolve) => {
      refuse = resolve
    })
    // After the token response, the store holds each read until the test releases it, as a slow
    // store does, so the instance holds the refused access token after the response.
    const store: Store.Store = {
      ...memory,
      getItem: async (key) => {
        if (requests.includes('POST /oauth2/token')) {
          held = true
          await saved
        }
        return memory.getItem(key)
      },
    }
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        // A revocation of a replaced refresh token runs in the background, so the test ignores it.
        if (pathname === '/oauth2/revoke') return new Response(null)
        if (pathname === '/oauth2/token') {
          // An exchange ends in a later millisecond than it starts, as over a network.
          const sentAt = Date.now()
          await expect.poll(() => Date.now()).toBeGreaterThan(sentAt)
          requests.push(`${request.method} ${pathname}`)
          const count = requests.filter(
            (entry) => entry === 'POST /oauth2/token',
          ).length
          return Promise.resolve(
            Response.json({
              access_token: `access-token-${count}`,
              expires_in: 300,
              refresh_token: `refresh-token-${count}`,
              token_type: 'Bearer',
            }),
          )
        }
        requests.push(
          `${request.method} ${pathname} ${request.headers.get('authorization')}`,
        )
        // Another context, such as another tab, refreshed during the request, in a later
        // millisecond than the request read its token, and saved its tokens.
        if (request.headers.get('authorization') === 'Bearer access-token') {
          const sentAt = Date.now()
          await expect.poll(() => Date.now()).toBeGreaterThan(sentAt)
          await memory.setItem(name, {
            state: {
              session: Session.from({
                accessToken: 'access-token-other',
                expiresAt: Date.now() + 300_000,
                receivedAt: Date.now(),
                refreshToken: 'refresh-token-other',
                user: { email: 'user@example.com', id: 'user_1' },
              }),
            },
            version: 0,
          })
        }
        // The API refuses the resend once the test lets it.
        if (
          request.headers.get('authorization') === 'Bearer access-token-other'
        )
          await resent
        // The API refuses the tokens of both contexts.
        if (
          request.headers.get('authorization') === 'Bearer access-token' ||
          request.headers.get('authorization') === 'Bearer access-token-other'
        )
          return Promise.resolve(
            Response.json(
              { error: 'invalid_token' },
              {
                headers: {
                  'www-authenticate': 'Bearer error="invalid_token"',
                },
                status: 401,
              },
            ),
          )
        return Promise.resolve(Response.json({ ok: true }))
      }) as typeof globalThis.fetch,
      plugins: [
        Plugin.from({
          actions: (context) => ({
            commit: (session: Session.Any) =>
              context.session.change().commit(session),
          }),
          id: 'test',
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 290_000,
          receivedAt: Date.now() - 10_000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const response = accounts.session.fetch({
      url: 'https://api.example.com/a',
    })
    await expect
      .poll(() => requests.includes('GET /a Bearer access-token-other'))
      .toBe(true)
    const refreshed = accounts.session.refresh()
    await expect.poll(() => held).toBe(true)
    const receivedAt = Date.now()
    await expect.poll(() => Date.now()).toBeGreaterThan(receivedAt)
    refuse()
    const refusedAt = Date.now()
    await expect.poll(() => Date.now()).toBeGreaterThan(refusedAt)
    // A sign-in of another user commits before the refresh saves its tokens.
    const committed = accounts.test.commit(
      Session.from({
        accessToken: 'access-token-another',
        expiresAt: Date.now() + 300_000,
        receivedAt: Date.now(),
        refreshToken: 'refresh-token-another',
        user: { email: 'another@example.com', id: 'user_2' },
      }),
    )
    release()
    const [status, session] = await Promise.all([
      response.then((response) => response.status),
      refreshed,
      committed,
    ])

    expect({
      accessToken: session?.accessToken,
      requests,
      status,
    }).toMatchInlineSnapshot(`
      {
        "accessToken": "access-token-another",
        "requests": [
          "GET /a Bearer access-token",
          "GET /a Bearer access-token-other",
          "POST /oauth2/token",
        ],
        "status": 401,
      }
    `)
  })

  test('sends one refresh request for a request whose resend with the tokens that another context received the API refuses, after a session.refresh received new tokens and before it held them', async () => {
    const memory = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    let held = false
    let release = () => {}
    const saved = new Promise<void>((resolve) => {
      release = resolve
    })
    let refuse = () => {}
    const resent = new Promise<void>((resolve) => {
      refuse = resolve
    })
    // After the token response, the store holds each read until the test releases it, as a slow
    // store does, so the instance holds the refused access token after the response.
    const store: Store.Store = {
      ...memory,
      getItem: async (key) => {
        if (requests.includes('POST /oauth2/token')) {
          held = true
          await saved
        }
        return memory.getItem(key)
      },
    }
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        // A revocation of a replaced refresh token runs in the background, so the test ignores it.
        if (pathname === '/oauth2/revoke') return new Response(null)
        if (pathname === '/oauth2/token') {
          // An exchange ends in a later millisecond than it starts, as over a network.
          const sentAt = Date.now()
          await expect.poll(() => Date.now()).toBeGreaterThan(sentAt)
          requests.push(`${request.method} ${pathname}`)
          const count = requests.filter(
            (entry) => entry === 'POST /oauth2/token',
          ).length
          return Promise.resolve(
            Response.json({
              access_token: `access-token-${count}`,
              expires_in: 300,
              refresh_token: `refresh-token-${count}`,
              token_type: 'Bearer',
            }),
          )
        }
        requests.push(
          `${request.method} ${pathname} ${request.headers.get('authorization')}`,
        )
        // Another context, such as another tab, refreshed during the request, in a later
        // millisecond than the request read its token, and saved its tokens.
        if (request.headers.get('authorization') === 'Bearer access-token') {
          const sentAt = Date.now()
          await expect.poll(() => Date.now()).toBeGreaterThan(sentAt)
          await memory.setItem(name, {
            state: {
              session: Session.from({
                accessToken: 'access-token-other',
                expiresAt: Date.now() + 300_000,
                receivedAt: Date.now(),
                refreshToken: 'refresh-token-other',
                user: { email: 'user@example.com', id: 'user_1' },
              }),
            },
            version: 0,
          })
        }
        // The API refuses the resend once the test lets it.
        if (
          request.headers.get('authorization') === 'Bearer access-token-other'
        )
          await resent
        // The API refuses the tokens of both contexts.
        if (
          request.headers.get('authorization') === 'Bearer access-token' ||
          request.headers.get('authorization') === 'Bearer access-token-other'
        )
          return Promise.resolve(
            Response.json(
              { error: 'invalid_token' },
              {
                headers: {
                  'www-authenticate': 'Bearer error="invalid_token"',
                },
                status: 401,
              },
            ),
          )
        return Promise.resolve(Response.json({ ok: true }))
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 290_000,
          receivedAt: Date.now() - 10_000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const response = accounts.session.fetch({
      url: 'https://api.example.com/a',
    })
    await expect
      .poll(() => requests.includes('GET /a Bearer access-token-other'))
      .toBe(true)
    const refreshed = accounts.session.refresh()
    await expect.poll(() => held).toBe(true)
    const receivedAt = Date.now()
    await expect.poll(() => Date.now()).toBeGreaterThan(receivedAt)
    refuse()
    const refusedAt = Date.now()
    await expect.poll(() => Date.now()).toBeGreaterThan(refusedAt)
    release()
    const [status, session] = await Promise.all([
      response.then((response) => response.status),
      refreshed,
    ])

    expect({
      accessToken: session?.accessToken,
      requests,
      status,
    }).toMatchInlineSnapshot(`
      {
        "accessToken": "access-token-1",
        "requests": [
          "GET /a Bearer access-token",
          "GET /a Bearer access-token-other",
          "POST /oauth2/token",
          "GET /a Bearer access-token-1",
        ],
        "status": 200,
      }
    `)
  })

  test('sends one refresh request for a request whose resend with the tokens that another context received the API refuses, and a second request that the API refuses with those tokens after the refresh received new tokens and before it held them', async () => {
    const memory = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    let held = false
    let release = () => {}
    const saved = new Promise<void>((resolve) => {
      release = resolve
    })
    // After the token response, the store holds each read until the test releases it, as a slow
    // store does, so the instance holds the refused access token after the response.
    const store: Store.Store = {
      ...memory,
      getItem: async (key) => {
        if (requests.includes('POST /oauth2/token')) {
          held = true
          await saved
        }
        return memory.getItem(key)
      },
    }
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        // A revocation of a replaced refresh token runs in the background, so the test ignores it.
        if (pathname === '/oauth2/revoke') return new Response(null)
        if (pathname === '/oauth2/token') {
          // An exchange ends in a later millisecond than it starts, as over a network.
          const sentAt = Date.now()
          await expect.poll(() => Date.now()).toBeGreaterThan(sentAt)
          requests.push(`${request.method} ${pathname}`)
          const count = requests.filter(
            (entry) => entry === 'POST /oauth2/token',
          ).length
          return Promise.resolve(
            Response.json({
              access_token: `access-token-${count}`,
              expires_in: 300,
              refresh_token: `refresh-token-${count}`,
              token_type: 'Bearer',
            }),
          )
        }
        requests.push(
          `${request.method} ${pathname} ${request.headers.get('authorization')}`,
        )
        // Another context, such as another tab, refreshed during the request, in a later
        // millisecond than the request read its token, and saved its tokens.
        if (request.headers.get('authorization') === 'Bearer access-token') {
          const sentAt = Date.now()
          await expect.poll(() => Date.now()).toBeGreaterThan(sentAt)
          await memory.setItem(name, {
            state: {
              session: Session.from({
                accessToken: 'access-token-other',
                expiresAt: Date.now() + 300_000,
                receivedAt: Date.now(),
                refreshToken: 'refresh-token-other',
                user: { email: 'user@example.com', id: 'user_1' },
              }),
            },
            version: 0,
          })
        }
        // The API refuses the tokens of both contexts.
        if (
          request.headers.get('authorization') === 'Bearer access-token' ||
          request.headers.get('authorization') === 'Bearer access-token-other'
        )
          return Promise.resolve(
            Response.json(
              { error: 'invalid_token' },
              {
                headers: {
                  'www-authenticate': 'Bearer error="invalid_token"',
                },
                status: 401,
              },
            ),
          )
        return Promise.resolve(Response.json({ ok: true }))
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 290_000,
          receivedAt: Date.now() - 10_000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const response = accounts.session.fetch({
      url: 'https://api.example.com/a',
    })
    await expect.poll(() => held).toBe(true)
    const receivedAt = Date.now()
    await expect.poll(() => Date.now()).toBeGreaterThan(receivedAt)
    const second = accounts.session.fetch({
      url: 'https://api.example.com/b',
    })
    await expect
      .poll(() => requests.includes('GET /b Bearer access-token-other'))
      .toBe(true)
    release()
    const statuses = await Promise.all(
      [response, second].map((response) =>
        response.then((response) => response.status),
      ),
    )

    expect({
      accessToken: (await accounts.session.get())?.accessToken,
      requests,
      statuses,
    }).toMatchInlineSnapshot(`
      {
        "accessToken": "access-token-1",
        "requests": [
          "GET /a Bearer access-token",
          "GET /a Bearer access-token-other",
          "POST /oauth2/token",
          "GET /b Bearer access-token-other",
          "GET /a Bearer access-token-1",
          "GET /b Bearer access-token-1",
        ],
        "statuses": [
          200,
          200,
        ],
      }
    `)
  })

  test('sends one refresh request for three requests that the API refuses with one access token, when the later two read it after the refresh received new tokens and before it held them', async () => {
    const memory = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    let held = false
    let release = () => {}
    const saved = new Promise<void>((resolve) => {
      release = resolve
    })
    // After the token response, the store holds each read until the test releases it, as a slow
    // store does, so the instance holds the refused access token after the response.
    const store: Store.Store = {
      ...memory,
      getItem: async (key) => {
        if (requests.includes('POST /oauth2/token')) {
          held = true
          await saved
        }
        return memory.getItem(key)
      },
    }
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        if (pathname === '/oauth2/token') {
          requests.push(`${request.method} ${pathname}`)
          return Promise.resolve(
            Response.json({
              access_token: 'access-token-new',
              expires_in: 300,
              refresh_token: 'refresh-token-new',
              token_type: 'Bearer',
            }),
          )
        }
        requests.push(
          `${request.method} ${pathname} ${request.headers.get('authorization')}`,
        )
        if (request.headers.get('authorization') === 'Bearer access-token')
          return Promise.resolve(
            Response.json(
              { error: 'invalid_token' },
              {
                headers: {
                  'www-authenticate': 'Bearer error="invalid_token"',
                },
                status: 401,
              },
            ),
          )
        return Promise.resolve(Response.json({ ok: true }))
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const first = accounts.session.fetch({ url: 'https://api.example.com/a' })
    await expect.poll(() => held).toBe(true)
    const receivedAt = Date.now()
    await expect.poll(() => Date.now()).toBeGreaterThan(receivedAt)
    const second = accounts.session.fetch({ url: 'https://api.example.com/b' })
    await expect
      .poll(() => requests.includes('GET /b Bearer access-token'))
      .toBe(true)
    const secondAt = Date.now()
    await expect.poll(() => Date.now()).toBeGreaterThan(secondAt)
    const third = accounts.session.fetch({ url: 'https://api.example.com/c' })
    await expect
      .poll(() => requests.includes('GET /c Bearer access-token'))
      .toBe(true)
    release()
    const statuses = await Promise.all(
      [first, second, third].map((response) =>
        response.then((response) => response.status),
      ),
    )

    expect({ requests: requests.toSorted(), statuses }).toMatchInlineSnapshot(`
      {
        "requests": [
          "GET /a Bearer access-token",
          "GET /a Bearer access-token-new",
          "GET /b Bearer access-token",
          "GET /b Bearer access-token-new",
          "GET /c Bearer access-token",
          "GET /c Bearer access-token-new",
          "POST /oauth2/token",
        ],
        "statuses": [
          200,
          200,
          200,
        ],
      }
    `)
  })

  test('resends a request with the tokens of the first refresh, when its refusal arrives after a later refusal of the same access token', async () => {
    const store = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    const answers = new Map<string, () => void>()
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      // Tempo ID answers the refresh with an error that refuses no token, so the session keeps its
      // tokens. The API accepts the tokens of the other context, and holds each refusal of the first
      // access token until the test releases it.
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        if (pathname === '/oauth2/token') {
          requests.push(`${request.method} ${pathname}`)
          return Promise.resolve(
            Response.json({ error: 'invalid_request' }, { status: 400 }),
          )
        }
        requests.push(
          `${request.method} ${pathname} ${request.headers.get('authorization')}`,
        )
        if (request.headers.get('authorization') !== 'Bearer access-token')
          return Promise.resolve(Response.json({ ok: true }))
        return new Promise<Response>((resolve) => {
          answers.set(pathname, () =>
            resolve(
              Response.json(
                { error: 'invalid_token' },
                {
                  headers: {
                    'www-authenticate': 'Bearer error="invalid_token"',
                  },
                  status: 401,
                },
              ),
            ),
          )
        })
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    const user = { email: 'user@example.com', id: 'user_1' }
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user,
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const earliest = accounts.session.fetch({
      url: 'https://api.example.com/c',
    })
    const first = accounts.session.fetch({ url: 'https://api.example.com/a' })
    await expect.poll(() => answers.size).toBe(2)
    // Tokens received in the millisecond of a request's read count as earlier, so the other
    // context receives its tokens in a later millisecond.
    const readAt = Date.now()
    await expect.poll(() => Date.now()).toBeGreaterThan(readAt)
    const receivedAt = Date.now()
    await expect.poll(() => Date.now()).toBeGreaterThan(receivedAt)
    // Another context saves tokens after the first two requests read their access token and
    // before the third one reads it.
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token-other',
          expiresAt: Date.now() + 60 * 60 * 1000,
          receivedAt,
          refreshToken: 'refresh-token-other',
          user,
        }),
      },
      version: 0,
    })
    const later = accounts.session.fetch({ url: 'https://api.example.com/b' })
    await expect.poll(() => answers.size).toBe(3)
    answers.get('/a')?.()
    answers.get('/b')?.()
    answers.get('/c')?.()
    const statuses = await Promise.all(
      [earliest, first, later].map((response) =>
        response.then((response) => response.status),
      ),
    )

    expect({ requests: requests.toSorted(), statuses }).toMatchInlineSnapshot(`
      {
        "requests": [
          "GET /a Bearer access-token",
          "GET /a Bearer access-token-other",
          "GET /b Bearer access-token",
          "GET /c Bearer access-token",
          "GET /c Bearer access-token-other",
          "POST /oauth2/revoke null",
          "POST /oauth2/token",
        ],
        "statuses": [
          200,
          200,
          401,
        ],
      }
    `)
  })

  test('rejects at the abort while the refresh after a refused access token waits for its answer', async () => {
    const store = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    const controller = new AbortController()
    let answer = () => {}
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      // The token endpoint answers only after the abort, so only the abort ends the call.
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        requests.push(`${request.method} ${pathname}`)
        if (pathname === '/oauth2/token')
          return new Promise<Response>((resolve) => {
            answer = () =>
              resolve(
                Response.json(
                  {
                    error: 'invalid_grant',
                    error_description: 'invalid refresh token',
                  },
                  { status: 400 },
                ),
              )
          })
        return Promise.resolve(
          Response.json(
            { error: 'invalid_token' },
            {
              headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
              status: 401,
            },
          ),
        )
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const result = accounts.session
      .fetch({
        init: { signal: controller.signal },
        url: 'https://api.example.com/me',
      })
      .catch((error: Error) => `${error.name}: ${error.message}`)
    await expect.poll(() => requests.length).toBe(2)
    controller.abort()
    const settled = await result
    // The refresh holds the lock until its answer, which ends the session.
    answer()
    await expect
      .poll(() => accounts.session.status.get().status)
      .toBe('signedOut')

    expect({ requests, result: settled }).toMatchInlineSnapshot(`
      {
        "requests": [
          "GET /me",
          "POST /oauth2/token",
        ],
        "result": "AbortError: This operation was aborted",
      }
    `)
  })

  test('rejects at the abort while the call reads the JSON body of a 401 without a challenge', async () => {
    const store = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    const controller = new AbortController()
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      // The API sends the headers of its refusal, and its body never ends.
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        requests.push(`${request.method} ${new URL(request.url).pathname}`)
        return Promise.resolve(
          new Response(new ReadableStream({ start() {} }), {
            headers: { 'content-type': 'application/json' },
            status: 401,
          }),
        )
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const result = accounts.session
      .fetch({
        init: { signal: controller.signal },
        url: 'https://api.example.com/me',
      })
      .then(
        (response) => response.status,
        (error: Error) => `${error.name}: ${error.message}`,
      )
    await expect.poll(() => requests.length).toBe(1)
    controller.abort()

    expect({ requests, result: await result }).toMatchInlineSnapshot(`
      {
        "requests": [
          "GET /me",
        ],
        "result": "AbortError: This operation was aborted",
      }
    `)
  })

  test('sends one refresh, and returns the refusal, when the API refuses an access token whose refresh beside the request fails', async () => {
    const store = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    // The API answers once the refresh beside the request reaches Tempo ID, so the refusal arrives
    // while that refresh runs.
    let refreshed = () => {}
    const refreshing = new Promise<void>((resolve) => (refreshed = resolve))
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        requests.push(`${request.method} ${pathname}`)
        // Tempo ID limits the refreshes of the app.
        if (pathname === '/oauth2/token') {
          refreshed()
          return Response.json(
            {
              error: 'temporarily_unavailable',
              error_description: 'Too many requests. Retry later.',
              reason: 'rate_limited',
            },
            { status: 429 },
          )
        }
        await refreshing
        // The access token expired at the API before its `expiresAt` on the device.
        return Response.json(
          { error: 'invalid_token' },
          {
            headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
            status: 401,
          },
        )
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          // The access token expires within 30 seconds, so the tokens refresh beside the request.
          expiresAt: Date.now() + 20_000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const response = await accounts.session.fetch({
      url: 'https://api.example.com/me',
    })

    expect({
      requests,
      session: accounts.session.status.get().status,
      status: response.status,
    }).toMatchInlineSnapshot(`
      {
        "requests": [
          "GET /me",
          "POST /oauth2/token",
        ],
        "session": "signedIn",
        "status": 401,
      }
    `)
  })

  test('throws SignedOutError, and sends no request, when another context signs out while the access token expires', async () => {
    const store = Store.memory()
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      store,
      url: 'http://127.0.0.1:9',
    })
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() - 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()
    // Another context on the store, such as another tab or process, signs out.
    await store.removeItem(name)

    // Nothing listens at the URL, so a request rejects with a network error.
    const error = await accounts.session
      .fetch({ url: 'http://127.0.0.1:9/me' })
      .catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(
      `[Accounts.SignedOutError: The client's account is signed out. Sign in before sending.]`,
    )
  })

  test('throws SignedOutError, and sends no request, when a renewal commits another user while session.fetch loads', async () => {
    const owner = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890123',
    )
    const accessKey = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890124',
    )
    const store = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const keyAuthorization = await owner.signKeyAuthorization(
      { address: accessKey.address, type: 'secp256k1' },
      { chainId: 42431n, expiry: Math.floor(Date.now() / 1000) - 60 },
    )
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessKey: {
            account: owner.address,
            chainId: 42431,
            keyAuthorization: KeyAuthorization.toRpc(keyAuthorization),
          },
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        requests.push(`${init?.method ?? 'GET'} ${String(input)}`)
        return globalThis.fetch(input, init)
      },
      plugins: [
        Plugin.from({
          actions: (context) => ({
            commit: (session: Session.Any) =>
              context.session.change().commit(session),
          }),
          id: 'test',
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    const other = Session.from({
      accessToken: 'other-access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      user: { email: 'other@example.com', id: 'user_2' },
    })
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const renewing = accounts.session.get({
      reauthorize: async () => {
        entered.resolve()
        await gate.promise
        return other
      },
    })
    await entered.promise

    // Start session.fetch during the renewal, then commit the other user's session synchronously
    // before the lazy Actions import resolves.
    const pending = accounts.session
      .fetch({ url: 'http://127.0.0.1:9/me' })
      .catch((error: unknown) => error)
    const committed = accounts.test.commit(other)
    gate.resolve()
    await Promise.all([committed, renewing])
    const error = await pending

    expect({ error, requests }).toMatchInlineSnapshot(`
      {
        "error": [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
        "requests": [],
      }
    `)
  })

  test('throws SignedOutError, and sends no request, when another context signs in another user while the access token expires', async () => {
    const store = Store.memory()
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      store,
      url: 'http://127.0.0.1:9',
    })
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() - 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()
    // Another context on the store, such as another process, signs in another user.
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'other-access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'other-refresh-token',
          user: { email: 'other@example.com', id: 'user_2' },
        }),
      },
      version: 0,
    })

    // Nothing listens at the URL, so a request rejects with a network error.
    const error = await accounts.session
      .fetch({ url: 'http://127.0.0.1:9/me' })
      .catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(
      `[Accounts.SignedOutError: The client's account is signed out. Sign in before sending.]`,
    )
  })

  test("rejects with an AbortError for React Native's AbortSignal, which has no `throwIfAborted` or `reason`", async () => {
    const store = Store.memory()
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      store,
      url: 'http://127.0.0.1:9',
    })
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    // React Native installs this polyfill as its global `AbortController`.
    const signal = () =>
      new NativeAbortController() as unknown as globalThis.AbortController
    const [live, before, during] = [signal(), signal(), signal()]
    before.abort()

    const results = [
      await accounts.session
        .fetch({ init: { signal: live.signal }, url: 'http://127.0.0.1:9/me' })
        .catch((error: Error) => `${error.name}: ${error.message}`),
      await accounts.session
        .fetch({
          init: { signal: before.signal },
          url: 'http://127.0.0.1:9/me',
        })
        .catch((error: Error) => `${error.name}: ${error.message}`),
    ]
    // The access token expired, so the call waits for a refresh, which nothing answers.
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() - 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const waiting = accounts.session
      .fetch({ init: { signal: during.signal }, url: 'http://127.0.0.1:9/me' })
      .catch((error: Error | undefined) => `${error?.name}: ${error?.message}`)
    during.abort()
    results.push(await waiting)

    expect(results).toMatchInlineSnapshot(`
      [
        "Accounts.SignedOutError: The client's account is signed out. Sign in before sending.",
        "AbortError: The operation was aborted.",
        "AbortError: The operation was aborted.",
      ]
    `)
  })

  test('throws SignedOutError, and sends no request, for an access token that expired without a refresh token', async () => {
    const owner = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890123',
    )
    const accessKey = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890124',
    )
    const store = Store.memory()
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      store,
      url: 'http://127.0.0.1:9',
    })
    // A sign-in without `offline_access` holds no refresh token, and its access key outlives its access token.
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]',
      {
        state: {
          session: Session.from({
            accessKey: {
              account: owner.address,
              chainId: 42431,
              keyAuthorization: KeyAuthorization.toRpc(
                await owner.signKeyAuthorization(
                  { address: accessKey.address, type: 'secp256k1' },
                  { chainId: 42431n },
                ),
              ),
            },
            accessToken: 'access-token',
            expiresAt: Date.now() - 1000,
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    await accounts.session.get()

    // Nothing listens at the URL, so a request rejects with a network error.
    const errors = await Promise.all([
      accounts.session.accessToken().catch((error: unknown) => error),
      accounts.session
        .fetch({ url: 'http://127.0.0.1:9/me' })
        .catch((error: unknown) => error),
    ])

    expect(errors.map(String)).toMatchInlineSnapshot(`
      [
        "Accounts.SignedOutError: The session's access token expired, and the session holds no refresh token. Sign in again, or add \`offline_access\` to \`scope\` for a refresh token.",
        "Accounts.SignedOutError: The session's access token expired, and the session holds no refresh token. Sign in again, or add \`offline_access\` to \`scope\` for a refresh token.",
      ]
    `)
  })

  test('throws SignedOutError that names the expired access token, and keeps the session, for a session with an access key and no refresh token', async () => {
    const owner = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890123',
    )
    const accessKey = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890124',
    )
    const store = Store.memory()
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      store,
      url: 'http://127.0.0.1:9',
    })
    // A sign-in without `offline_access`, as on `Store.memory`, holds no refresh token, and its
    // access key outlives its access token.
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]',
      {
        state: {
          session: Session.from({
            accessKey: {
              account: owner.address,
              chainId: 42431,
              keyAuthorization: KeyAuthorization.toRpc(
                await owner.signKeyAuthorization(
                  { address: accessKey.address, type: 'secp256k1' },
                  { chainId: 42431n },
                ),
              ),
            },
            accessToken: 'access-token',
            expiresAt: Date.now() - 1000,
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    await accounts.session.get()

    const error = await accounts.session
      .fetch({ url: 'http://127.0.0.1:9/me' })
      .catch((error: unknown) => error)

    expect({
      error: String(error),
      status: accounts.session.status.get().status,
    }).toMatchInlineSnapshot(`
      {
        "error": "Accounts.SignedOutError: The session's access token expired, and the session holds no refresh token. Sign in again, or add \`offline_access\` to \`scope\` for a refresh token.",
        "status": "signedIn",
      }
    `)
  })

  test('throws SignedOutError, and sends no request, for an access token that expires within 5 seconds without a refresh token', async () => {
    const store = Store.memory()
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      store,
      url: 'http://127.0.0.1:9',
    })
    // A sign-in without `offline_access` holds no refresh token, so no refresh renews the access token.
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]',
      {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() + 2_000,
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    await accounts.session.get()

    // Nothing listens at the URL, so a request rejects with a network error.
    const results = await Promise.all([
      accounts.session.accessToken().catch((error: unknown) => error),
      accounts.session
        .fetch({ url: 'http://127.0.0.1:9/me' })
        .catch((error: unknown) => error),
    ])

    expect(results.map(String)).toMatchInlineSnapshot(`
      [
        "Accounts.SignedOutError: The session's access token expired, and the session holds no refresh token. Sign in again, or add \`offline_access\` to \`scope\` for a refresh token.",
        "Accounts.SignedOutError: The session's access token expired, and the session holds no refresh token. Sign in again, or add \`offline_access\` to \`scope\` for a refresh token.",
      ]
    `)
  })

  test('rotates the refresh token once when the API refuses an access token whose refresh started beside the request', async () => {
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const memory = Store.memory()
    const requests: string[] = []
    let rotations = 0
    // After the response of the refresh, its read of the stored session waits, as a read of
    // IndexedDB can, until the refresh after the refusal waits for the session's lock.
    let reading: () => void = () => {}
    const read = new Promise<void>((resolve) => (reading = resolve))
    let release: () => void = () => {}
    const released = new Promise<void>((resolve) => (release = resolve))
    let sending: () => void = () => {}
    const sent = new Promise<void>((resolve) => (sending = resolve))
    const store = Store.from({
      async getItem(key) {
        if (key === name && rotations === 1) {
          reading()
          await released
        }
        return memory.getItem(key)
      },
      removeItem: (key) => memory.removeItem(key),
      setItem: (key, value) => memory.setItem(key, value),
    })
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        if (pathname === '/oauth2/token') {
          // Tempo ID responds in a later millisecond than the request read its access token.
          await sent
          const sentAt = Date.now()
          await expect.poll(() => Date.now()).toBeGreaterThan(sentAt)
          rotations += 1
          requests.push(`${request.method} ${pathname}`)
          return Response.json({
            access_token: `access-token-${rotations}`,
            expires_in: 300,
            refresh_token: `refresh-token-${rotations}`,
            token_type: 'Bearer',
          })
        }
        const authorization = request.headers.get('authorization')
        requests.push(`${request.method} ${pathname} ${authorization}`)
        if (authorization !== 'Bearer access-token')
          return Response.json({ ok: true })
        sending()
        // The refusal arrives after the response of the refresh, before the instance holds its
        // tokens. The access token expired at the API first, such as with a device clock that runs
        // slow.
        await read
        return Response.json(
          { error: 'invalid_token' },
          {
            headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
            status: 401,
          },
        )
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          // The access token expires within 30 seconds, so its refresh runs beside the request.
          expiresAt: Date.now() + 20_000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const pending = accounts.session.fetch({
      init: { body: 'note', method: 'POST' },
      url: 'https://api.example.com/notes',
    })
    await read
    // The refusal waits for the refresh beside the request, which reads the store until the
    // release.
    release()
    const response = await pending

    expect({ requests, status: response.status }).toMatchInlineSnapshot(`
      {
        "requests": [
          "POST /notes Bearer access-token",
          "POST /oauth2/token",
          "POST /notes Bearer access-token-1",
        ],
        "status": 200,
      }
    `)
  })

  test('ends the session when the API refuses its access token and the store holds tokens that another context received before the request', async () => {
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const store = Store.memory()
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        if (pathname === '/oauth2/token') {
          requests.push(`${request.method} ${pathname}`)
          // The user's Tempo ID session ended elsewhere, so Tempo ID refuses the refresh token.
          return Promise.resolve(
            Response.json({ error: 'invalid_grant' }, { status: 400 }),
          )
        }
        const authorization = request.headers.get('authorization')
        requests.push(`${request.method} ${pathname} ${authorization}`)
        return Promise.resolve(
          Response.json(
            { error: 'invalid_token' },
            {
              headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
              status: 401,
            },
          ),
        )
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    const user = { email: 'user@example.com', id: 'user_1' }
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 290_000,
          receivedAt: Date.now() - 10_000,
          refreshToken: 'refresh-token',
          user,
        }),
      },
      version: 0,
    })
    await accounts.session.get()
    // Another context, such as another tab, refreshed before the request and saved its tokens,
    // which this instance has not read.
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token-other',
          expiresAt: Date.now() + 300_000,
          receivedAt: Date.now() - 1_000,
          refreshToken: 'refresh-token-other',
          user,
        }),
      },
      version: 0,
    })

    const response = await accounts.session.fetch({
      init: { body: 'note', method: 'POST' },
      url: 'https://api.example.com/notes',
    })

    expect({
      requests,
      session: await accounts.session.get(),
      status: response.status,
    }).toMatchInlineSnapshot(`
      {
        "requests": [
          "POST /notes Bearer access-token",
          "POST /oauth2/token",
        ],
        "session": undefined,
        "status": 401,
      }
    `)
  })

  test('refreshes once more, and ends the session, when the API refuses the tokens that another context received during the request too, and Tempo ID refuses their refresh token', async () => {
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const store = Store.memory()
    const requests: string[] = []
    const user = { email: 'user@example.com', id: 'user_1' }
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        // A revocation of a replaced refresh token runs in the background, so the test ignores it.
        if (pathname === '/oauth2/revoke') return new Response(null)
        if (pathname === '/oauth2/token') {
          requests.push(`${request.method} ${pathname}`)
          // The user's Tempo ID session ended after the other context's refresh, so Tempo ID
          // refuses its refresh token.
          return Response.json({ error: 'invalid_grant' }, { status: 400 })
        }
        const authorization = request.headers.get('authorization')
        requests.push(`${request.method} ${pathname} ${authorization}`)
        // Another context, such as another tab, refreshed during the request, in a later
        // millisecond than the request read its token, and saved its tokens.
        if (authorization === 'Bearer access-token') {
          const sentAt = Date.now()
          await expect.poll(() => Date.now()).toBeGreaterThan(sentAt)
          await store.setItem(name, {
            state: {
              session: Session.from({
                accessToken: 'access-token-other',
                expiresAt: Date.now() + 300_000,
                receivedAt: Date.now(),
                refreshToken: 'refresh-token-other',
                user,
              }),
            },
            version: 0,
          })
        }
        // The API refuses each token, since the user's Tempo ID session ended.
        return Response.json(
          { error: 'invalid_token' },
          {
            headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
            status: 401,
          },
        )
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 290_000,
          receivedAt: Date.now() - 10_000,
          refreshToken: 'refresh-token',
          user,
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const response = await accounts.session.fetch({
      init: { body: 'note', method: 'POST' },
      url: 'https://api.example.com/notes',
    })

    expect({
      requests: requests.toSorted(),
      session: await accounts.session.get(),
      status: response.status,
    }).toMatchInlineSnapshot(`
      {
        "requests": [
          "POST /notes Bearer access-token",
          "POST /notes Bearer access-token-other",
          "POST /oauth2/token",
        ],
        "session": undefined,
        "status": 401,
      }
    `)
  })

  test('refreshes once more for a later refusal of the access token that a refresh after an earlier refusal replaced with the tokens of another context, when the API refuses them', async () => {
    const memory = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    const user = { email: 'user@example.com', id: 'user_1' }
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        // A revocation of a replaced refresh token runs in the background, so the test ignores it.
        if (pathname === '/oauth2/revoke') return new Response(null)
        if (pathname === '/oauth2/token') {
          requests.push(`${request.method} ${pathname}`)
          return Response.json({
            access_token: 'access-token-1',
            expires_in: 300,
            refresh_token: 'refresh-token-1',
            token_type: 'Bearer',
          })
        }
        const authorization = request.headers.get('authorization')
        requests.push(`${request.method} ${pathname} ${authorization}`)
        const refusal = () =>
          Response.json(
            { error: 'invalid_token' },
            {
              headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
              status: 401,
            },
          )
        if (authorization === 'Bearer access-token') {
          if (pathname === '/a') {
            // Another context, such as another tab, refreshed after both requests read their token,
            // in a later millisecond, and saved its tokens.
            await expect
              .poll(() => requests.includes('GET /b Bearer access-token'))
              .toBe(true)
            const sentAt = Date.now()
            await expect.poll(() => Date.now()).toBeGreaterThan(sentAt)
            await memory.setItem(name, {
              state: {
                session: Session.from({
                  accessToken: 'access-token-other',
                  expiresAt: Date.now() + 300_000,
                  receivedAt: Date.now(),
                  refreshToken: 'refresh-token-other',
                  user,
                }),
              },
              version: 0,
            })
          }
          // The second refusal arrives after the first request resent with the adopted tokens.
          if (pathname === '/b')
            await expect
              .poll(() => requests.includes('GET /a Bearer access-token-other'))
              .toBe(true)
          return refusal()
        }
        // The user's Tempo ID session ended after the first resend, so the API refuses the adopted
        // tokens from then on.
        if (authorization === 'Bearer access-token-other' && pathname === '/b')
          return refusal()
        return Response.json({ ok: true })
      }) as typeof globalThis.fetch,
      store: memory,
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 290_000,
          receivedAt: Date.now() - 10_000,
          refreshToken: 'refresh-token',
          user,
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const statuses = await Promise.all(
      ['a', 'b'].map((path) =>
        accounts.session
          .fetch({ url: `https://api.example.com/${path}` })
          .then((response) => response.status),
      ),
    )

    expect({ requests, statuses }).toMatchInlineSnapshot(`
      {
        "requests": [
          "GET /a Bearer access-token",
          "GET /b Bearer access-token",
          "GET /a Bearer access-token-other",
          "GET /b Bearer access-token-other",
          "POST /oauth2/token",
          "GET /b Bearer access-token-1",
        ],
        "statuses": [
          200,
          200,
        ],
      }
    `)
  })

  test('sends one refresh request for two requests whose resends with the tokens that another context received the API refuses, when Tempo ID fails the refresh', async () => {
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const store = Store.memory()
    const requests: string[] = []
    let sent = 0
    let release = () => {}
    const saved = new Promise<void>((resolve) => {
      release = resolve
    })
    const user = { email: 'user@example.com', id: 'user_1' }
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        // A revocation of a replaced refresh token runs in the background, so the test ignores it.
        if (pathname === '/oauth2/revoke') return new Response(null)
        if (pathname === '/oauth2/token') {
          requests.push(`${request.method} ${pathname}`)
          // Tempo ID fails the refresh without a refusal of the refresh token, so the session stays.
          return Response.json({ error: 'invalid_request' }, { status: 400 })
        }
        const authorization = request.headers.get('authorization')
        requests.push(`${request.method} ${pathname} ${authorization}`)
        // Another context, such as another tab, refreshed during the request, in a later
        // millisecond than the request read its token, and saved its tokens.
        // Both requests read their token before the save.
        if (authorization === 'Bearer access-token' && ++sent === 2) {
          const sentAt = Date.now()
          await expect.poll(() => Date.now()).toBeGreaterThan(sentAt)
          await store.setItem(name, {
            state: {
              session: Session.from({
                accessToken: 'access-token-other',
                expiresAt: Date.now() + 300_000,
                receivedAt: Date.now(),
                refreshToken: 'refresh-token-other',
                user,
              }),
            },
            version: 0,
          })
          release()
        }
        if (authorization === 'Bearer access-token') await saved
        // The API refuses each token, since the user's Tempo ID session ended.
        return Response.json(
          { error: 'invalid_token' },
          {
            headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
            status: 401,
          },
        )
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 290_000,
          receivedAt: Date.now() - 10_000,
          refreshToken: 'refresh-token',
          user,
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const responses = await Promise.all(
      [0, 1].map(() =>
        accounts.session.fetch({
          init: { body: 'note', method: 'POST' },
          url: 'https://api.example.com/notes',
        }),
      ),
    )

    expect({
      requests: requests.toSorted(),
      session: (await accounts.session.get())?.accessToken,
      statuses: responses.map((response) => response.status),
    }).toMatchInlineSnapshot(`
      {
        "requests": [
          "POST /notes Bearer access-token",
          "POST /notes Bearer access-token",
          "POST /notes Bearer access-token-other",
          "POST /notes Bearer access-token-other",
          "POST /oauth2/token",
        ],
        "session": "access-token-other",
        "statuses": [
          401,
          401,
        ],
      }
    `)
  })

  test('refreshes once more, and ends the session, when the API refuses the tokens that a third context received during the resend too, and Tempo ID refuses their refresh token', async () => {
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const store = Store.memory()
    const requests: string[] = []
    const user = { email: 'user@example.com', id: 'user_1' }
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        // A revocation of a replaced refresh token runs in the background, so the test ignores it.
        if (pathname === '/oauth2/revoke') return new Response(null)
        if (pathname === '/oauth2/token') {
          requests.push(`${request.method} ${pathname}`)
          // The user's Tempo ID session ended after the other context's refresh, so Tempo ID
          // refuses its refresh token.
          return Response.json({ error: 'invalid_grant' }, { status: 400 })
        }
        const authorization = request.headers.get('authorization')
        requests.push(`${request.method} ${pathname} ${authorization}`)
        // Another context, such as another tab, refreshed during the request, in a later
        // millisecond than the request read its token, and saved its tokens.
        if (authorization === 'Bearer access-token') {
          const sentAt = Date.now()
          await expect.poll(() => Date.now()).toBeGreaterThan(sentAt)
          await store.setItem(name, {
            state: {
              session: Session.from({
                accessToken: 'access-token-other',
                expiresAt: Date.now() + 300_000,
                receivedAt: Date.now(),
                refreshToken: 'refresh-token-other',
                user,
              }),
            },
            version: 0,
          })
        }
        // A third context saved other tokens during the resend, in a later millisecond than the
        // resend read its token.
        if (authorization === 'Bearer access-token-other') {
          const sentAt = Date.now()
          await expect.poll(() => Date.now()).toBeGreaterThan(sentAt)
          await store.setItem(name, {
            state: {
              session: Session.from({
                accessToken: 'access-token-third',
                expiresAt: Date.now() + 300_000,
                receivedAt: Date.now(),
                refreshToken: 'refresh-token-third',
                user,
              }),
            },
            version: 0,
          })
        }
        // The API refuses each token, since the user's Tempo ID session ended.
        return Response.json(
          { error: 'invalid_token' },
          {
            headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
            status: 401,
          },
        )
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 290_000,
          receivedAt: Date.now() - 10_000,
          refreshToken: 'refresh-token',
          user,
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const response = await accounts.session.fetch({
      init: { body: 'note', method: 'POST' },
      url: 'https://api.example.com/notes',
    })

    expect({
      requests: requests.toSorted(),
      session: await accounts.session.get(),
      status: response.status,
    }).toMatchInlineSnapshot(`
      {
        "requests": [
          "POST /notes Bearer access-token",
          "POST /notes Bearer access-token-other",
          "POST /oauth2/token",
        ],
        "session": undefined,
        "status": 401,
      }
    `)
  })

  test('refreshes once more, and ends the session, when a sign-in of another context supersedes the save of the refresh after the refusal, and the API and Tempo ID refuse its tokens', async () => {
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const store = Store.memory()
    const requests: string[] = []
    const user = { email: 'user@example.com', id: 'user_1' }
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        // A revocation of a replaced refresh token runs in the background, so the test ignores it.
        if (pathname === '/oauth2/revoke') return new Response(null)
        if (pathname === '/oauth2/token') {
          requests.push(`${request.method} ${pathname}`)
          // The user's Tempo ID session ended after the other context's sign-in, so Tempo ID
          // refuses its refresh token.
          if (
            requests.filter((entry) => entry === 'POST /oauth2/token').length >
            1
          )
            return Response.json({ error: 'invalid_grant' }, { status: 400 })
          // Another context, such as another tab, signed in during the exchange, in a later
          // millisecond than the exchange started, and saved its tokens.
          const sentAt = Date.now()
          await expect.poll(() => Date.now()).toBeGreaterThan(sentAt)
          await store.setItem(name, {
            state: {
              session: Session.from({
                accessToken: 'access-token-other',
                expiresAt: Date.now() + 300_000,
                receivedAt: Date.now(),
                refreshToken: 'refresh-token-other',
                user,
              }),
            },
            version: 0,
          })
          return Response.json({
            access_token: 'access-token-new',
            expires_in: 300,
            refresh_token: 'refresh-token-new',
            token_type: 'Bearer',
          })
        }
        const authorization = request.headers.get('authorization')
        requests.push(`${request.method} ${pathname} ${authorization}`)
        // The API refuses each token that Tempo ID did not issue to the refusal's refresh.
        if (authorization === 'Bearer access-token-new')
          return Response.json({ ok: true })
        return Response.json(
          { error: 'invalid_token' },
          {
            headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
            status: 401,
          },
        )
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 290_000,
          receivedAt: Date.now() - 10_000,
          refreshToken: 'refresh-token',
          user,
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const response = await accounts.session.fetch({
      init: { body: 'note', method: 'POST' },
      url: 'https://api.example.com/notes',
    })

    expect({
      requests: requests.toSorted(),
      session: await accounts.session.get(),
      status: response.status,
    }).toMatchInlineSnapshot(`
      {
        "requests": [
          "POST /notes Bearer access-token",
          "POST /notes Bearer access-token-other",
          "POST /oauth2/token",
          "POST /oauth2/token",
        ],
        "session": undefined,
        "status": 401,
      }
    `)
  })

  test('refreshes when the store holds tokens that another context received in the millisecond before the request read its token', async () => {
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const store = Store.memory()
    const requests: string[] = []
    const user = { email: 'user@example.com', id: 'user_1' }
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        // A revocation of a replaced refresh token runs in the background, so the test ignores it.
        if (pathname === '/oauth2/revoke')
          return Promise.resolve(new Response(null))
        if (pathname === '/oauth2/token') {
          requests.push(`${request.method} ${pathname}`)
          return Promise.resolve(
            Response.json({
              access_token: 'access-token-new',
              expires_in: 300,
              refresh_token: 'refresh-token-new',
              token_type: 'Bearer',
            }),
          )
        }
        const authorization = request.headers.get('authorization')
        requests.push(`${request.method} ${pathname} ${authorization}`)
        // The API accepts only the tokens that Tempo ID issued after the refusal.
        if (authorization === 'Bearer access-token-new')
          return Promise.resolve(Response.json({ ok: true }))
        return Promise.resolve(
          Response.json(
            { error: 'invalid_token' },
            {
              headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
              status: 401,
            },
          ),
        )
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 290_000,
          receivedAt: Date.now() - 10_000,
          refreshToken: 'refresh-token',
          user,
        }),
      },
      version: 0,
    })
    await accounts.session.get()
    // Another context saves tokens just before the request reads its token, in the same
    // millisecond or an earlier one, which this instance has not read.
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token-other',
          expiresAt: Date.now() + 300_000,
          receivedAt: Date.now(),
          refreshToken: 'refresh-token-other',
          user,
        }),
      },
      version: 0,
    })

    const response = await accounts.session.fetch({
      init: { body: 'note', method: 'POST' },
      url: 'https://api.example.com/notes',
    })

    expect({ requests: requests.toSorted(), status: response.status })
      .toMatchInlineSnapshot(`
      {
        "requests": [
          "POST /notes Bearer access-token",
          "POST /notes Bearer access-token-new",
          "POST /oauth2/token",
        ],
        "status": 200,
      }
    `)
  })

  test('refreshes at a later refusal of one access token, when the earlier refusal adopted tokens that another context received after its refresh started and before the later request read the access token', async () => {
    const memory = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    const answers = new Map<string, () => void>()
    const user = { email: 'user@example.com', id: 'user_1' }
    let holding = false
    let held = false
    let release = () => {}
    const saved = new Promise<void>((resolve) => {
      release = resolve
    })
    // Once the test holds the store, each read waits until the test releases it, as a slow store
    // does, so the instance holds the refused access token while the first refresh runs.
    const store: Store.Store = {
      ...memory,
      getItem: async (key) => {
        if (holding) {
          held = true
          await saved
        }
        return memory.getItem(key)
      },
    }
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      // The API accepts each token but the first access token, and holds the refusal of the first
      // request until the test releases it.
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        // A revocation of a replaced refresh token runs in the background, so the test ignores it.
        if (pathname === '/oauth2/revoke')
          return Promise.resolve(new Response(null))
        if (pathname === '/oauth2/token') {
          requests.push(`${request.method} ${pathname}`)
          return Promise.resolve(
            Response.json({
              access_token: 'access-token-new',
              expires_in: 300,
              refresh_token: 'refresh-token-new',
              token_type: 'Bearer',
            }),
          )
        }
        const authorization = request.headers.get('authorization')
        requests.push(`${request.method} ${pathname} ${authorization}`)
        if (authorization !== 'Bearer access-token')
          return Promise.resolve(Response.json({ ok: true }))
        const refusal = () =>
          Response.json(
            { error: 'invalid_token' },
            {
              headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
              status: 401,
            },
          )
        if (pathname !== '/a') return Promise.resolve(refusal())
        return new Promise<Response>((resolve) => {
          answers.set(pathname, () => resolve(refusal()))
        })
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user,
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const first = accounts.session.fetch({ url: 'https://api.example.com/a' })
    await expect.poll(() => answers.has('/a')).toBe(true)
    holding = true
    answers.get('/a')?.()
    await expect.poll(() => held).toBe(true)
    const startedAt = Date.now()
    await expect.poll(() => Date.now()).toBeGreaterThan(startedAt)
    const receivedAt = Date.now()
    await expect.poll(() => Date.now()).toBeGreaterThan(receivedAt)
    // Another context saves tokens after the first refresh started, and before the second request
    // reads the access token.
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token-other',
          expiresAt: Date.now() + 60 * 60 * 1000,
          receivedAt,
          refreshToken: 'refresh-token-other',
          user,
        }),
      },
      version: 0,
    })
    const second = accounts.session.fetch({ url: 'https://api.example.com/b' })
    await expect
      .poll(() => requests.includes('GET /b Bearer access-token'))
      .toBe(true)
    release()
    const statuses = await Promise.all(
      [first, second].map((response) =>
        response.then((response) => response.status),
      ),
    )

    expect({ requests: requests.toSorted(), statuses }).toMatchInlineSnapshot(`
      {
        "requests": [
          "GET /a Bearer access-token",
          "GET /a Bearer access-token-other",
          "GET /b Bearer access-token",
          "GET /b Bearer access-token-new",
          "POST /oauth2/token",
        ],
        "statuses": [
          200,
          200,
        ],
      }
    `)
  })

  /**
   * Calls session.refresh while the refresh after the API's refusal of session.fetch waits at its
   * read of the stored session. With `other`, another context saved tokens during the request. With
   * `refused`, Tempo ID refuses the refresh token.
   */
  async function refreshBesideRefusal(options: {
    other: boolean
    refused: boolean
  }) {
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const memory = Store.memory()
    const requests: string[] = []
    const user = { email: 'user@example.com', id: 'user_1' }
    let refusal = false
    let reading: () => void = () => {}
    const read = new Promise<void>((resolve) => (reading = resolve))
    let release: () => void = () => {}
    const released = new Promise<void>((resolve) => (release = resolve))
    // A store of `Store.from` is not local, so the refresh sends a refused refresh token once more.
    const store = Store.from({
      async getItem(key) {
        if (key === name && refusal) {
          refusal = false
          reading()
          await released
        }
        return memory.getItem(key)
      },
      removeItem: (key) => memory.removeItem(key),
      setItem: (key, value) => memory.setItem(key, value),
    })
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        // A revocation of a replaced refresh token runs in the background, so the tests ignore it.
        if (pathname === '/oauth2/revoke') return new Response(null)
        if (pathname === '/oauth2/token') {
          // An exchange ends in a later millisecond than it starts, as over a network.
          const sentAt = Date.now()
          await expect.poll(() => Date.now()).toBeGreaterThan(sentAt)
          requests.push(`${request.method} ${pathname}`)
          if (options.refused)
            return Response.json({ error: 'invalid_grant' }, { status: 400 })
          return Response.json({
            access_token: 'access-token-new',
            expires_in: 300,
            refresh_token: 'refresh-token-new',
            token_type: 'Bearer',
          })
        }
        const authorization = request.headers.get('authorization')
        requests.push(`${request.method} ${pathname} ${authorization}`)
        if (authorization !== 'Bearer access-token')
          return Response.json({ ok: true })
        // Another context, such as another tab, refreshed during the request and saved its tokens,
        // in a later millisecond than the request read its token.
        if (options.other) {
          const sentAt = Date.now()
          await expect.poll(() => Date.now()).toBeGreaterThan(sentAt)
          await memory.setItem(name, {
            state: {
              session: Session.from({
                accessToken: 'access-token-other',
                expiresAt: Date.now() + 300_000,
                receivedAt: Date.now(),
                refreshToken: 'refresh-token-other',
                user,
              }),
            },
            version: 0,
          })
        }
        refusal = true
        return Response.json(
          { error: 'invalid_token' },
          {
            headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
            status: 401,
          },
        )
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 290_000,
          receivedAt: Date.now() - 10_000,
          refreshToken: 'refresh-token',
          user,
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const pending = accounts.session.fetch({
      init: { body: 'note', method: 'POST' },
      url: 'https://api.example.com/notes',
    })
    await read
    const refreshed = accounts.session.refresh().then(
      (session) => session?.accessToken,
      (error: Accounts.RequestError) => error.code,
    )
    release()
    const [response, result] = await Promise.all([pending, refreshed])

    return { requests: requests.toSorted(), result, status: response.status }
  }

  test('sends its own refresh at a session.refresh beside a refusal whose refresh adopts the tokens that another context received', async () => {
    const result = await refreshBesideRefusal({ other: true, refused: false })

    expect(result).toMatchInlineSnapshot(`
      {
        "requests": [
          "POST /notes Bearer access-token",
          "POST /notes Bearer access-token-other",
          "POST /oauth2/token",
        ],
        "result": "access-token-new",
        "status": 200,
      }
    `)
  })

  test('sends one refresh at a session.refresh beside a refusal whose refresh rotates the refresh token', async () => {
    const result = await refreshBesideRefusal({ other: false, refused: false })

    expect(result).toMatchInlineSnapshot(`
      {
        "requests": [
          "POST /notes Bearer access-token",
          "POST /notes Bearer access-token-new",
          "POST /oauth2/token",
        ],
        "result": "access-token-new",
        "status": 200,
      }
    `)
  })

  test('throws the refusal of the refresh token at a session.refresh beside a refusal whose refresh Tempo ID refuses', async () => {
    const result = await refreshBesideRefusal({ other: false, refused: true })

    expect(result).toMatchInlineSnapshot(`
      {
        "requests": [
          "POST /notes Bearer access-token",
          "POST /oauth2/token",
          "POST /oauth2/token",
        ],
        "result": "invalid_grant",
        "status": 401,
      }
    `)
  })

  test('sends one refresh request for a request whose access token a session.refresh adopted beside a refusal, when the API refuses it after the exchange of that session.refresh received new tokens and before it held them', async () => {
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const memory = Store.memory()
    const requests: string[] = []
    const user = { email: 'user@example.com', id: 'user_1' }
    let refusal = false
    let reading: () => void = () => {}
    const read = new Promise<void>((resolve) => (reading = resolve))
    let release: () => void = () => {}
    const released = new Promise<void>((resolve) => (release = resolve))
    let held = false
    let save: () => void = () => {}
    const saved = new Promise<void>((resolve) => (save = resolve))
    // The store holds the read of the refresh after the refusal until the test releases it. After
    // the token response, it holds each read, as a slow store does, so the instance holds the
    // adopted access token after the response.
    const store = Store.from({
      async getItem(key) {
        if (key === name && refusal) {
          refusal = false
          reading()
          await released
        }
        if (requests.includes('POST /oauth2/token')) {
          held = true
          await saved
        }
        return memory.getItem(key)
      },
      removeItem: (key) => memory.removeItem(key),
      setItem: (key, value) => memory.setItem(key, value),
    })
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        // A revocation of a replaced refresh token runs in the background, so the test ignores it.
        if (pathname === '/oauth2/revoke') return new Response(null)
        if (pathname === '/oauth2/token') {
          // An exchange ends in a later millisecond than it starts, as over a network.
          const sentAt = Date.now()
          await expect.poll(() => Date.now()).toBeGreaterThan(sentAt)
          requests.push(`${request.method} ${pathname}`)
          return Response.json({
            access_token: 'access-token-new',
            expires_in: 300,
            refresh_token: 'refresh-token-new',
            token_type: 'Bearer',
          })
        }
        const authorization = request.headers.get('authorization')
        requests.push(`${request.method} ${pathname} ${authorization}`)
        if (authorization === 'Bearer access-token-new')
          return Response.json({ ok: true })
        if (authorization === 'Bearer access-token-other' && pathname === '/a')
          return Response.json({ ok: true })
        // Another context, such as another tab, refreshed during the first request and saved its
        // tokens, in a later millisecond than the request read its token.
        if (authorization === 'Bearer access-token') {
          const sentAt = Date.now()
          await expect.poll(() => Date.now()).toBeGreaterThan(sentAt)
          await memory.setItem(name, {
            state: {
              session: Session.from({
                accessToken: 'access-token-other',
                expiresAt: Date.now() + 300_000,
                receivedAt: Date.now(),
                refreshToken: 'refresh-token-other',
                user,
              }),
            },
            version: 0,
          })
          refusal = true
        }
        return Response.json(
          { error: 'invalid_token' },
          {
            headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
            status: 401,
          },
        )
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 290_000,
          receivedAt: Date.now() - 10_000,
          refreshToken: 'refresh-token',
          user,
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const first = accounts.session.fetch({ url: 'https://api.example.com/a' })
    await read
    const refreshed = accounts.session.refresh()
    release()
    await expect.poll(() => held).toBe(true)
    const receivedAt = Date.now()
    await expect.poll(() => Date.now()).toBeGreaterThan(receivedAt)
    const second = accounts.session.fetch({ url: 'https://api.example.com/b' })
    await expect
      .poll(() => requests.includes('GET /b Bearer access-token-other'))
      .toBe(true)
    save()
    const [a, b, session] = await Promise.all([first, second, refreshed])

    expect({
      accessToken: session?.accessToken,
      requests: requests.toSorted(),
      statuses: [a.status, b.status],
    }).toMatchInlineSnapshot(`
      {
        "accessToken": "access-token-new",
        "requests": [
          "GET /a Bearer access-token",
          "GET /a Bearer access-token-other",
          "GET /b Bearer access-token-new",
          "GET /b Bearer access-token-other",
          "POST /oauth2/token",
        ],
        "statuses": [
          200,
          200,
        ],
      }
    `)
  })

  test('sends one refresh request for a request whose access token a refresh after a first refusal adopted, when the API refuses it after the exchange of a later refusal received new tokens and before it held them', async () => {
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const memory = Store.memory()
    const requests: string[] = []
    const user = { email: 'user@example.com', id: 'user_1' }
    let other = false
    let gate: Promise<void> | undefined
    let reading = false
    let refused_first = false
    let refusing = false
    let open: () => void = () => {}
    const opened = new Promise<void>((resolve) => (open = resolve))
    let held = false
    let save: () => void = () => {}
    const saved = new Promise<void>((resolve) => (save = resolve))
    // The read of the refresh after the first refusal waits until the API refused the second request,
    // and the second refusal started its refresh. After the token response, the store holds each
    // read, as a slow store does, so the instance holds the adopted access token after the response.
    const store = Store.from({
      async getItem(key) {
        if (refused_first) {
          reading = true
          gate ??= (async () => {
            await expect.poll(() => refusing).toBe(true)
            const refusedAt = Date.now()
            await expect.poll(() => Date.now()).toBeGreaterThan(refusedAt + 20)
          })()
          await gate
        }
        if (requests.includes('POST /oauth2/token')) {
          held = true
          await saved
        }
        return memory.getItem(key)
      },
      removeItem: (key) => memory.removeItem(key),
      setItem: (key, value) => memory.setItem(key, value),
    })
    const refused = () =>
      Response.json(
        { error: 'invalid_token' },
        {
          headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
          status: 401,
        },
      )
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        // A revocation of a replaced refresh token runs in the background, so the test ignores it.
        if (pathname === '/oauth2/revoke') return new Response(null)
        if (pathname === '/oauth2/token') {
          // An exchange ends in a later millisecond than it starts, as over a network.
          const sentAt = Date.now()
          await expect.poll(() => Date.now()).toBeGreaterThan(sentAt)
          requests.push(`${request.method} ${pathname}`)
          return Response.json({
            access_token: 'access-token-new',
            expires_in: 300,
            refresh_token: 'refresh-token-new',
            token_type: 'Bearer',
          })
        }
        const authorization = request.headers.get('authorization')
        requests.push(`${request.method} ${pathname} ${authorization}`)
        if (authorization === 'Bearer access-token-new')
          return Response.json({ ok: true })
        if (authorization === 'Bearer access-token-other')
          return pathname === '/a' ? Response.json({ ok: true }) : refused()
        // Another context, such as another tab, refreshed during the first request and saved its
        // tokens, in a later millisecond than the request read its token. The API refuses the first
        // request after the second request read its token.
        if (pathname === '/a') {
          const sentAt = Date.now()
          await expect.poll(() => Date.now()).toBeGreaterThan(sentAt)
          await memory.setItem(name, {
            state: {
              session: Session.from({
                accessToken: 'access-token-other',
                expiresAt: Date.now() + 300_000,
                receivedAt: Date.now(),
                refreshToken: 'refresh-token-other',
                user,
              }),
            },
            version: 0,
          })
          other = true
          await opened
          refused_first = true
          return refused()
        }
        // The API refuses the second request after the refresh of the first refusal started.
        await expect.poll(() => reading).toBe(true)
        refusing = true
        return refused()
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 290_000,
          receivedAt: Date.now() - 10_000,
          refreshToken: 'refresh-token',
          user,
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const first = accounts.session.fetch({ url: 'https://api.example.com/a' })
    await expect.poll(() => other).toBe(true)
    const savedAt = Date.now()
    await expect.poll(() => Date.now()).toBeGreaterThan(savedAt)
    const second = accounts.session.fetch({ url: 'https://api.example.com/b' })
    await expect
      .poll(() => requests.includes('GET /b Bearer access-token'))
      .toBe(true)
    open()
    await expect.poll(() => held).toBe(true)
    const receivedAt = Date.now()
    await expect.poll(() => Date.now()).toBeGreaterThan(receivedAt)
    const third = accounts.session.fetch({ url: 'https://api.example.com/c' })
    await expect
      .poll(() => requests.includes('GET /c Bearer access-token-other'))
      .toBe(true)
    save()
    const responses = await Promise.all([first, second, third])

    expect({
      requests: requests.toSorted(),
      statuses: responses.map((response) => response.status),
    }).toMatchInlineSnapshot(`
      {
        "requests": [
          "GET /a Bearer access-token",
          "GET /a Bearer access-token-other",
          "GET /b Bearer access-token",
          "GET /b Bearer access-token-new",
          "GET /c Bearer access-token-new",
          "GET /c Bearer access-token-other",
          "POST /oauth2/token",
        ],
        "statuses": [
          200,
          200,
          200,
        ],
      }
    `)
  })

  test('sends one refresh request for a request whose access token a refresh adopted, when the API refuses it during the exchange of a last refusal that joined that refresh', async () => {
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const memory = Store.memory()
    const requests: string[] = []
    const user = { email: 'user@example.com', id: 'user_1' }
    let refusedB = false
    let refusedA = false
    let reading = false
    let gate: Promise<void> | undefined
    let held = false
    let save: () => void = () => {}
    const saved = new Promise<void>((resolve) => (save = resolve))
    // The read of the refresh after the refusal of the second request waits until the API refused
    // the resend of the first request. After the token response, the store holds each read, as a
    // slow store does, so the instance holds the adopted access token after the response.
    const store = Store.from({
      async getItem(key) {
        if (refusedB) {
          reading = true
          gate ??= (async () => {
            await expect.poll(() => refusedA).toBe(true)
            const refusedAt = Date.now()
            await expect.poll(() => Date.now()).toBeGreaterThan(refusedAt + 20)
          })()
          await gate
        }
        if (requests.includes('POST /oauth2/token')) {
          held = true
          await saved
        }
        return memory.getItem(key)
      },
      removeItem: (key) => memory.removeItem(key),
      setItem: (key, value) => memory.setItem(key, value),
    })
    const refused = () =>
      Response.json(
        { error: 'invalid_token' },
        {
          headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
          status: 401,
        },
      )
    // Another context, such as another tab, refreshes and saves its tokens, in a later millisecond
    // than the refused request read its token.
    const other = async (token: string) => {
      const sentAt = Date.now()
      await expect.poll(() => Date.now()).toBeGreaterThan(sentAt)
      await memory.setItem(name, {
        state: {
          session: Session.from({
            accessToken: 'access-token-' + token,
            expiresAt: Date.now() + 300_000,
            receivedAt: Date.now(),
            refreshToken: 'refresh-token-' + token,
            user,
          }),
        },
        version: 0,
      })
    }
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        // A revocation of a replaced refresh token runs in the background, so the test ignores it.
        if (pathname === '/oauth2/revoke') return new Response(null)
        if (pathname === '/oauth2/token') {
          // An exchange ends in a later millisecond than it starts, as over a network.
          const sentAt = Date.now()
          await expect.poll(() => Date.now()).toBeGreaterThan(sentAt)
          requests.push(`${request.method} ${pathname}`)
          return Response.json({
            access_token: 'access-token-new',
            expires_in: 300,
            refresh_token: 'refresh-token-new',
            token_type: 'Bearer',
          })
        }
        const authorization = request.headers.get('authorization')
        requests.push(`${request.method} ${pathname} ${authorization}`)
        if (authorization === 'Bearer access-token-new')
          return Response.json({ ok: true })
        if (authorization === 'Bearer access-token') {
          await other('b')
          return refused()
        }
        if (authorization === 'Bearer access-token-b') {
          if (pathname === '/b') {
            await other('c')
            refusedB = true
            return refused()
          }
          // The API refuses the resend of the first request after the refresh of the second
          // refusal started.
          await expect.poll(() => reading).toBe(true)
          refusedA = true
          return refused()
        }
        return pathname === '/c' ? refused() : Response.json({ ok: true })
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 290_000,
          receivedAt: Date.now() - 10_000,
          refreshToken: 'refresh-token',
          user,
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const first = accounts.session.fetch({ url: 'https://api.example.com/a' })
    await expect
      .poll(() => requests.includes('GET /a Bearer access-token-b'))
      .toBe(true)
    const second = accounts.session.fetch({ url: 'https://api.example.com/b' })
    await expect.poll(() => held).toBe(true)
    const receivedAt = Date.now()
    await expect.poll(() => Date.now()).toBeGreaterThan(receivedAt)
    const third = accounts.session.fetch({ url: 'https://api.example.com/c' })
    await expect
      .poll(() => requests.includes('GET /c Bearer access-token-c'))
      .toBe(true)
    save()
    const responses = await Promise.all([first, second, third])

    expect({
      requests: requests.toSorted(),
      statuses: responses.map((response) => response.status),
    }).toMatchInlineSnapshot(`
      {
        "requests": [
          "GET /a Bearer access-token",
          "GET /a Bearer access-token-b",
          "GET /a Bearer access-token-new",
          "GET /b Bearer access-token-b",
          "GET /b Bearer access-token-c",
          "GET /c Bearer access-token-c",
          "GET /c Bearer access-token-new",
          "POST /oauth2/token",
        ],
        "statuses": [
          200,
          200,
          200,
        ],
      }
    `)
  })

  test('retries with the DPoP nonce despite a corrupt refusal body and reuses it on the next request', async () => {
    const dpop = await Dpop.create()
    // A DPoP token names the thumbprint of its key in `cnf.jkt`.
    const jkt = Dpop.thumbprint(dpop)
    const accessToken = [
      { alg: 'RS256', typ: 'at+jwt' },
      { cnf: { jkt }, sub: 'user_1' },
    ]
      .map((part) =>
        Base64.fromString(JSON.stringify(part), { pad: false, url: true }),
      )
      .concat('signature')
      .join('.')
    const requests: string[] = []
    // The API verifies each proof: its signature, the key that the token binds, its method, and its
    // URL. It accepts only a proof with its current nonce (RFC 9449 §9).
    const server = Http.createServer((request, response) => {
      const url = `http://${request.headers.host}${request.url}`
      const proof = String(request.headers.dpop ?? '')
      jwtVerify(proof, EmbeddedJWK, { typ: 'dpop+jwt' })
        .then(async ({ payload, protectedHeader }) => {
          const bound =
            request.headers.authorization === `DPoP ${accessToken}` &&
            (await calculateJwkThumbprint(protectedHeader.jwk!)) === jkt &&
            payload.htm === request.method &&
            payload.htu === url
          const { nonce } = payload as { nonce?: string | undefined }
          requests.push(
            `${request.method} ${request.url} bound=${bound} nonce=${nonce}`,
          )
          if (bound && nonce === 'nonce-1') {
            response.writeHead(200, { 'content-type': 'application/json' })
            return response.end('{"ok":true}')
          }
          response.writeHead(401, {
            'content-encoding': 'gzip',
            'content-type': 'application/json',
            'dpop-nonce': 'nonce-1',
            'www-authenticate': 'DPoP error="use_dpop_nonce"',
          })
          response.end('{"error":"use_dpop_nonce"}')
        })
        .catch(() => {
          requests.push(`${request.method} ${request.url} invalid proof`)
          response.writeHead(401).end()
        })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const store = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      dpop,
      fetch: readRefusal,
      store,
      url: 'http://127.0.0.1:9',
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken,
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    try {
      const first = await accounts.session.fetch({
        url: `http://127.0.0.1:${port}/notes`,
      })
      const second = await accounts.session.fetch({
        url: `http://127.0.0.1:${port}/notes`,
      })

      expect({
        requests,
        statuses: [first.status, second.status],
      }).toMatchInlineSnapshot(`
        {
          "requests": [
            "GET /notes bound=true nonce=undefined",
            "GET /notes bound=true nonce=nonce-1",
            "GET /notes bound=true nonce=nonce-1",
          ],
          "statuses": [
            200,
            200,
          ],
        }
      `)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })

  test('signs a new DPoP proof for each same-origin redirect, so the API at the final URL accepts the request', async () => {
    const dpop = await Dpop.create()
    // A DPoP token names the thumbprint of its key in `cnf.jkt`.
    const jkt = Dpop.thumbprint(dpop)
    const accessToken = [
      { alg: 'RS256', typ: 'at+jwt' },
      { cnf: { jkt }, sub: 'user_1' },
    ]
      .map((part) =>
        Base64.fromString(JSON.stringify(part), { pad: false, url: true }),
      )
      .concat('signature')
      .join('.')
    const requests: string[] = []
    const jtis = new Set<string>()
    // A proof names the hash of the access token that it goes with in `ath`.
    const ath = Base64.fromBytes(Hash.sha256(Bytes.fromString(accessToken)), {
      pad: false,
      url: true,
    })
    // The API moved `/notes` to `/v2/notes`. It verifies each proof: its signature, the key that
    // the token binds, the token, its method, its URL, and a `jti` that it did not accept before.
    const server = Http.createServer((request, response) => {
      const url = `http://${request.headers.host}${request.url}`
      if (request.url === '/notes') {
        requests.push(`${request.method} ${request.url}`)
        response.writeHead(308, { location: '/v2/notes' })
        return response.end()
      }
      const proof = String(request.headers.dpop ?? '')
      jwtVerify(proof, EmbeddedJWK, { typ: 'dpop+jwt' })
        .then(async ({ payload, protectedHeader }) => {
          const fresh = !jtis.has(String(payload.jti))
          jtis.add(String(payload.jti))
          const bound =
            request.headers.authorization === `DPoP ${accessToken}` &&
            (await calculateJwkThumbprint(protectedHeader.jwk!)) === jkt &&
            payload.ath === ath &&
            payload.htm === request.method &&
            payload.htu === url &&
            fresh
          requests.push(`${request.method} ${request.url} bound=${bound}`)
          response.writeHead(bound ? 200 : 401).end()
        })
        .catch(() => {
          requests.push(`${request.method} ${request.url} invalid proof`)
          response.writeHead(401).end()
        })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const store = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      dpop,
      store,
      url: 'http://127.0.0.1:9',
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken,
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    try {
      const response = await accounts.session.fetch({
        init: { body: 'note', method: 'POST' },
        url: `http://127.0.0.1:${port}/notes`,
      })

      expect({ requests, status: response.status }).toMatchInlineSnapshot(`
        {
          "requests": [
            "POST /notes",
            "POST /v2/notes bound=true",
          ],
          "status": 200,
        }
      `)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })

  test('signs the proof after a same-origin redirect with the nonce that the redirect names, and sends it at the next call', async () => {
    const dpop = await Dpop.create()
    const jkt = Dpop.thumbprint(dpop)
    const accessToken = [
      { alg: 'RS256', typ: 'at+jwt' },
      { cnf: { jkt }, sub: 'user_1' },
    ]
      .map((part) =>
        Base64.fromString(JSON.stringify(part), { pad: false, url: true }),
      )
      .concat('signature')
      .join('.')
    const requests: string[] = []
    let count = 0
    let nonce = 'nonce-0'
    // The API requires a nonce, and names a new one in each refusal and redirect (RFC 9449 §8.2).
    // It moved `/notes` to `/v2/notes`.
    const server = Http.createServer((request, response) => {
      const proof = String(request.headers.dpop ?? '')
      const sent = (
        Json.parse(Base64.toString(proof.split('.')[1] ?? '')) as {
          nonce?: string | undefined
        }
      ).nonce
      const valid = sent === nonce
      requests.push(`${request.method} ${request.url} nonce=${sent}`)
      if (valid && request.url !== '/notes')
        return response.writeHead(200).end()
      nonce = `nonce-${++count}`
      if (!valid) {
        response.writeHead(401, {
          'dpop-nonce': nonce,
          'www-authenticate': 'DPoP error="use_dpop_nonce"',
        })
        return response.end()
      }
      response.writeHead(308, { 'dpop-nonce': nonce, location: '/v2/notes' })
      response.end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const store = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      dpop,
      store,
      url: 'http://127.0.0.1:9',
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken,
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    try {
      const response = await accounts.session.fetch({
        init: { body: 'note', method: 'POST' },
        url: `http://127.0.0.1:${port}/notes`,
      })
      const next = await accounts.session.fetch({
        url: `http://127.0.0.1:${port}/v2/notes`,
      })

      expect({
        requests,
        status: [response.status, next.status],
      }).toMatchInlineSnapshot(`
        {
          "requests": [
            "POST /notes nonce=undefined",
            "POST /notes nonce=nonce-1",
            "POST /v2/notes nonce=nonce-2",
            "GET /v2/notes nonce=nonce-2",
          ],
          "status": [
            200,
            200,
          ],
        }
      `)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })

  test('sends no access token after a redirect to another origin, also at a later redirect to the same origin', async () => {
    const dpop = await Dpop.create()
    const jkt = Dpop.thumbprint(dpop)
    const accessToken = [
      { alg: 'RS256', typ: 'at+jwt' },
      { cnf: { jkt }, sub: 'user_1' },
    ]
      .map((part) =>
        Base64.fromString(JSON.stringify(part), { pad: false, url: true }),
      )
      .concat('signature')
      .join('.')
    const requests: string[] = []
    // The API at the first origin redirects to another origin, which redirects to itself and back.
    const listen = async (
      route: (request: Http.IncomingMessage) => string | undefined,
    ) => {
      const server = Http.createServer((request, response) => {
        const credentials = ['authorization', 'dpop']
          .filter((name) => request.headers[name] !== undefined)
          .join(',')
        requests.push(`${request.url} ${credentials || 'none'}`)
        const location = route(request)
        if (location) response.writeHead(307, { location })
        else response.writeHead(200)
        response.end()
      })
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      )
      return server
    }
    const first = await listen((request) =>
      request.url === '/start' ? `${other}/first` : undefined,
    )
    const second = await listen((request) =>
      request.url === '/first'
        ? '/second'
        : `http://127.0.0.1:${(first.address() as AddressInfo).port}/back`,
    )
    const other = `http://localhost:${(second.address() as AddressInfo).port}`
    const store = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      dpop,
      store,
      url: 'http://127.0.0.1:9',
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken,
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    try {
      const response = await accounts.session.fetch({
        url: `http://127.0.0.1:${(first.address() as AddressInfo).port}/start`,
      })

      expect({ requests, status: response.status }).toMatchInlineSnapshot(`
        {
          "requests": [
            "/start authorization,dpop",
            "/first none",
            "/second none",
            "/back none",
          ],
          "status": 200,
        }
      `)
    } finally {
      await Promise.all(
        [first, second].map(
          (server) => new Promise((resolve) => server.close(resolve)),
        ),
      )
    }
  })

  test('returns the refusal, and does not resend, when a shared session switches to another resource for the same user before retry', async () => {
    const jwt = (aud: readonly string[], jti: string) =>
      [
        { alg: 'RS256', typ: 'at+jwt' },
        { aud, jti, sub: 'user_1' },
      ]
        .map((part) =>
          Base64.fromString(JSON.stringify(part), { pad: false, url: true }),
        )
        .concat('signature')
        .join('.')
    const store = Store.memory()
    const sent: string[] = []
    let name = ''
    let tokenB = ''
    const server = Http.createServer((request, response) => {
      request.resume()
      if (request.url === '/oauth2/token') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({
            access_token: tokenB,
            expires_in: 300,
            refresh_token: 'refresh-b-2',
            token_type: 'Bearer',
          }),
        )
        return
      }
      const auth = String(request.headers.authorization ?? '')
      sent.push(`${request.method} ${request.url} ${auth}`)
      // While the endpoint holds the first request, another process signs the same user in for
      // another resource in the shared store.
      Promise.resolve(
        store.setItem(name, {
          state: {
            session: Session.from({
              accessToken: tokenB,
              expiresAt: Date.now() + 60 * 60 * 1000,
              receivedAt: Date.now(),
              refreshToken: 'refresh-b',
              user: { email: 'user@example.com', id: 'user_1' },
            }),
          },
          version: 0,
        }),
      )
        .then(() => {
          response.writeHead(401, {
            'content-type': 'application/json',
            'www-authenticate': 'Bearer error="invalid_token"',
          })
          response.end('{"error":"invalid_token"}')
        })
        .catch(() => {
          response.writeHead(500).end()
        })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const origin = `http://127.0.0.1:${port}`
    const tokenA = jwt(
      ['https://mcp-a.example/mcp', `${origin}/oauth2/userinfo`],
      'a-1',
    )
    tokenB = jwt(
      ['https://mcp-b.example/mcp', `${origin}/oauth2/userinfo`],
      'b-1',
    )
    name = `tempo-id:session:${JSON.stringify([origin, 'cli:mcp-example', 42431])}`
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'cli:mcp-example',
      store,
      url: origin,
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: tokenA,
          expiresAt: Date.now() + 30 * 60 * 1000,
          refreshToken: 'refresh-a',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    try {
      const response = await accounts.session.fetch({
        init: { body: '{}', method: 'POST' },
        url: `${origin}/mcp`,
      })

      expect({
        requests: sent.length,
        sentTokenB: sent.some((line) => line.includes(tokenB)),
        status: response.status,
      }).toMatchInlineSnapshot(`
        {
          "requests": 1,
          "sentTokenB": false,
          "status": 401,
        }
      `)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })

  test('resends after a refusal when the refreshed token keeps the same audience in a different order', async () => {
    const jwt = (aud: readonly string[], jti: string) =>
      [
        { alg: 'RS256', typ: 'at+jwt' },
        { aud, jti, sub: 'user_1' },
      ]
        .map((part) =>
          Base64.fromString(JSON.stringify(part), { pad: false, url: true }),
        )
        .concat('signature')
        .join('.')
    const calls: string[] = []
    let firstToken = ''
    let refreshedToken = ''
    const server = Http.createServer((request, response) => {
      request.resume()
      if (request.url === '/oauth2/token') {
        calls.push('refresh')
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({
            access_token: refreshedToken,
            expires_in: 300,
            refresh_token: 'refresh-new',
            token_type: 'Bearer',
          }),
        )
        return
      }
      const auth = String(request.headers.authorization ?? '')
      calls.push(auth === `Bearer ${firstToken}` ? 'first' : 'refreshed')
      if (auth === `Bearer ${firstToken}`) {
        response.writeHead(401, {
          'content-encoding': 'gzip',
          'content-type': 'application/json',
          'www-authenticate': 'Bearer error="invalid_token"',
        })
        response.end('{"error":"invalid_token"}')
        return
      }
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('{"ok":true}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const origin = `http://127.0.0.1:${port}`
    firstToken = jwt(
      ['https://mcp.example/mcp', `${origin}/oauth2/userinfo`],
      'tok-1',
    )
    refreshedToken = jwt(
      [`${origin}/oauth2/userinfo`, 'https://mcp.example/mcp'],
      'tok-2',
    )
    const store = Store.memory()
    const name = `tempo-id:session:${JSON.stringify([origin, 'cli:mcp-example', 42431, ['https://mcp.example/mcp']])}`
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'cli:mcp-example',
      fetch: readRefusal,
      resource: 'https://mcp.example/mcp',
      store,
      url: origin,
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: firstToken,
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-old',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    try {
      const response = await accounts.session.fetch({
        init: { body: '{}', method: 'POST' },
        url: `${origin}/mcp`,
      })

      expect({ calls, status: response.status }).toMatchInlineSnapshot(`
        {
          "calls": [
            "first",
            "refresh",
            "refreshed",
          ],
          "status": 200,
        }
      `)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })

  test('throws SignedOutError, and sends no request, when another context replaces the shared session with another resource for the same user while the access token expires', async () => {
    const jwt = (aud: readonly string[], jti: string) =>
      [
        { alg: 'RS256', typ: 'at+jwt' },
        { aud, jti, sub: 'user_1' },
      ]
        .map((part) =>
          Base64.fromString(JSON.stringify(part), { pad: false, url: true }),
        )
        .concat('signature')
        .join('.')
    const tokenA = jwt(['https://mcp-a.example/mcp'], 'a-1')
    const tokenB = jwt(['https://mcp-b.example/mcp'], 'b-1')
    const store = Store.memory()
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'cli:mcp-example',
      store,
      url: 'http://127.0.0.1:9',
    })
    const name =
      'tempo-id:session:["http://127.0.0.1:9","cli:mcp-example",42431]'
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: tokenA,
          expiresAt: Date.now() - 1000,
          refreshToken: 'refresh-a',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()
    // Another process signs the same user in for another resource in the shared store.
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: tokenB,
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-b',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })

    const error = await accounts.session
      .fetch({ url: 'http://127.0.0.1:9/mcp' })
      .catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(
      `[Accounts.SignedOutError: The client's account is signed out. Sign in before sending.]`,
    )
  })
})

describe('session.get', () => {
  test('returns no session, and sends no request, with `reauthorize` for a third-party client ID', async () => {
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'http://localhost:5190',
      fetch: (input, init) => {
        requests.push(String(input))
        return globalThis.fetch(input, init)
      },
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    // A third-party app signs in only on an approval page, so the page shows its sign-in.
    const session = await accounts.session.get({ reauthorize: true })

    expect(session).toMatchInlineSnapshot(`undefined`)
    expect(accounts.session.status.get().status).toMatchInlineSnapshot(
      `"signedOut"`,
    )
    expect(requests).toMatchInlineSnapshot(`[]`)
  })

  test('returns no session, and sends no request, with `reauthorize` outside a page for a redirect URI with a custom scheme', async () => {
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'f2d1c7a4-8b6e-4c1f-9a3d-5e7b2c4d6f80',
      fetch: (input, init) => {
        requests.push(String(input))
        return globalThis.fetch(input, init)
      },
      redirectUri: 'myapp://callback',
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    // A native app signs in only in an authentication sheet, so the app shows its sign-in.
    const session = await accounts.session.get({ reauthorize: true })

    expect(session).toMatchInlineSnapshot(`undefined`)
    expect(accounts.session.status.get().status).toMatchInlineSnapshot(
      `"signedOut"`,
    )
    expect(requests).toMatchInlineSnapshot(`[]`)
  })

  test('keeps the status `signedOut`, with no `pending` and no request, at `reauthorize` where no authorization runs, such as for a third-party client ID or outside a page', async () => {
    const requests: string[] = []
    const create = (options: { clientId: string; redirectUri?: string }) =>
      Accounts.create({
        chain: 42431,
        fetch: (input, init) => {
          requests.push(String(input))
          return globalThis.fetch(input, init)
        },
        store: Store.memory(),
        url: 'http://127.0.0.1:9',
        ...options,
      })
    const instances = {
      native: create({
        clientId: 'f2d1c7a4-8b6e-4c1f-9a3d-5e7b2c4d6f80',
        redirectUri: 'myapp://callback',
      }),
      noPage: create({ clientId: '0b6e3f2a-9c4d-4e7b-8a1f-3d5c7e9b2a64' }),
      thirdParty: create({ clientId: 'http://localhost:5190' }),
    }
    const statuses: Record<string, string[]> = {}
    for (const [name, accounts] of Object.entries(instances)) {
      await accounts.session.get()
      statuses[name] = []
      accounts.session.status.subscribe((status) =>
        statuses[name]!.push(status.status),
      )
    }

    // A page that shows its sign-in renders no restore screen for a call that sends no request.
    for (const accounts of Object.values(instances))
      await accounts.session.get({ reauthorize: true })

    expect(statuses).toMatchInlineSnapshot(`
      {
        "native": [],
        "noPage": [],
        "thirdParty": [],
      }
    `)
    expect(requests).toMatchInlineSnapshot(`[]`)
  })

  test('calls reauthorize once when the local logout ends during a restore hook', async () => {
    const requested = Promise.withResolvers<void>()
    const logout = Promise.withResolvers<void>()
    const restoring = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const calls: string[] = []
    const store = Store.memory()
    const server = Http.createServer((request, response) => {
      request.resume()
      if (request.url === '/v1/auth/logout') {
        requested.resolve()
        // The test releases this response after the restore hook starts.
        void logout.promise.then(() => response.end('{}'))
        return
      }
      response.end('{}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'client_test',
      plugins: [
        Plugin.from({
          hooks: {
            async restore() {
              calls.push('restore')
              restoring.resolve()
              await release.promise
            },
          },
          id: 'callback',
        }),
      ],
      store,
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    })

    try {
      const signedOut = accounts.signOut({ everywhere: true })
      await requested.promise
      const read = accounts.session.get({
        reauthorize() {
          calls.push('reauthorize')
          return Promise.resolve(undefined)
        },
      })
      await restoring.promise
      logout.resolve()
      await signedOut
      // Only a logout outside a browser leaves a mark after its answer.
      await store.removeItem(
        `tempo-id:session:["${accounts.config.url}","client_test",42431]:signed-out`,
      )
      release.resolve()
      await read

      expect(calls).toMatchInlineSnapshot(`
        [
          "restore",
          "reauthorize",
        ]
      `)
    } finally {
      logout.resolve()
      release.resolve()
      server.close()
    }
  })

  test('keeps the status `signedOut`, with no `pending`, at `reauthorize` during the logout of a sign-out with `everywhere`, in each instance on the store', async () => {
    let respond = () => {}
    const requested = new Promise<void>((resolve) => {
      respond = resolve
    })
    let release = () => {}
    const server = Http.createServer((request, response) => {
      // The logout holds its answer until every read settled, as on a slow network.
      if (request.url !== '/v1/auth/logout') {
        response.end()
        return
      }
      release = () => response.end('{}')
      respond()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const store = Store.memory()
    await store.setItem(`tempo-id:session:["${url}","client_test",42431]`, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const create = () =>
      Accounts.create({ chain: 42431, clientId: 'client_test', store, url })
    const instances = { other: create(), own: create() }
    const statuses: Record<string, string[]> = { other: [], own: [] }
    for (const [name, accounts] of Object.entries(instances)) {
      await accounts.session.get()
      accounts.session.status.subscribe((status) =>
        statuses[name]!.push(status.status),
      )
    }
    const authorized: string[] = []

    // The end of a logout whose start came before the instances existed ends no later logout.
    const post = store.connect!(
      `tempo-id:session:["${url}","client_test",42431]`,
      () => {},
    )
    post({ at: 1, id: 'earlier', logout: true, signOut: false })
    const signedOut = instances.own.signOut({ everywhere: true })
    await requested
    // A signed-out screen that mounts now reads the session again, as `useSession` does.
    for (const [name, accounts] of Object.entries(instances))
      await accounts.session.get({
        reauthorize: () => {
          authorized.push(name)
          return Promise.resolve(undefined)
        },
      })
    release()
    await signedOut
    server.close()

    expect(authorized).toMatchInlineSnapshot(`[]`)
    expect(statuses).toMatchInlineSnapshot(`
      {
        "other": [
          "signedOut",
        ],
        "own": [
          "signedOut",
        ],
      }
    `)
  })

  test('returns the session of another instance on the store that authorizes, at `reauthorize` where no authorization runs', async () => {
    const name = 'tempo-id:session:["http://127.0.0.1:9","cli:mercator",4217]'
    const store = Store.memory()
    const create = () =>
      Accounts.create({
        chain: 4217,
        clientId: 'cli:mercator',
        plugins: [local()],
        store,
        url: 'http://127.0.0.1:9',
      })
    await create().local.create()
    await store.removeItem(name)
    const authorizing = create()
    const restoring = create()
    const gate = Promise.withResolvers<void>()

    // The first instance, such as another tab, holds its authorization until the gate opens. The
    // second starts together with it, before the first requests its Web Lock.
    const authorized = authorizing.session.get({
      reauthorize: async () => {
        await gate.promise
        return await authorizing.local.signIn()
      },
    })
    const restored = restoring.session.get({ reauthorize: true })
    await expect
      .poll(async () =>
        (await navigator.locks.query()).pending?.map((lock) => lock.name),
      )
      .toContain(`${name}:authorize`)
    gate.resolve()
    const [a, b] = await Promise.all([authorized, restored])

    expect(b?.accessKey?.keyAuthorization).toEqual(
      a?.accessKey?.keyAuthorization,
    )
    expect(restoring.session.status.get().status).toMatchInlineSnapshot(
      `"signedIn"`,
    )
  })

  test('authorizes once for two instances on one store that restore together, and the later one returns the earlier one’s session', async () => {
    const name = 'tempo-id:session:["http://127.0.0.1:9","cli:mercator",4217]'
    const store = Store.memory()
    const signIns: string[] = []
    const create = (label: string) =>
      Accounts.create({
        chain: 4217,
        clientId: 'cli:mercator',
        plugins: [
          local(),
          Plugin.from({
            hooks: { afterSignIn: () => void signIns.push(label) },
            id: 'record',
          }),
        ],
        store,
        url: 'http://127.0.0.1:9',
      })
    // The store holds the owner key and no session, as after a cleared session in another tab.
    await create('owner').local.create()
    await store.removeItem(name)
    signIns.length = 0
    const first = create('first')
    const second = create('second')
    const authorizations: string[] = []

    const [a, b] = await Promise.all(
      [first, second].map((accounts, index) =>
        accounts.session.get({
          reauthorize: async () => {
            authorizations.push(index === 0 ? 'first' : 'second')
            return await accounts.local.signIn()
          },
        }),
      ),
    )

    expect(authorizations).toMatchInlineSnapshot(`
      [
        "first",
      ]
    `)
    expect(a?.accessKey?.keyAuthorization).toEqual(
      b?.accessKey?.keyAuthorization,
    )
    expect([
      first.session.status.get().status,
      second.session.status.get().status,
    ]).toMatchInlineSnapshot(`
      [
        "signedIn",
        "signedIn",
      ]
    `)
    // The later instance adopts the session, so its plugins' hooks run as at another tab's sign-in.
    expect(signIns.toSorted()).toMatchInlineSnapshot(`
      [
        "first",
        "second",
      ]
    `)
  })

  test('returns a saved session that holds while another instance of the session authorizes', async () => {
    const create = (store: Store.Store) =>
      Accounts.create({
        chain: 4217,
        clientId: 'cli:mercator',
        plugins: [local()],
        store,
        url: 'http://127.0.0.1:9',
      })
    const name = 'tempo-id:session:["http://127.0.0.1:9","cli:mercator",4217]'
    const empty = Store.memory()
    await create(empty).local.create()
    await empty.removeItem(name)
    const saved = Store.memory()
    await create(saved).local.create()
    const authorizing = create(empty)
    const restoring = create(saved)
    const gate = Promise.withResolvers<void>()
    const order: string[] = []

    // The first instance holds its authorization until the gate opens.
    const authorized = authorizing.session
      .get({
        reauthorize: async () => {
          await gate.promise
          return await authorizing.local.signIn()
        },
      })
      .then(() => void order.push('authorized'))
    const restored = restoring.session
      .get({ reauthorize: async () => await restoring.local.signIn() })
      .then(() => void order.push('restored'))
    try {
      await expect.poll(() => order).toEqual(['restored'])
    } finally {
      gate.resolve()
    }
    await Promise.all([authorized, restored])

    expect(order).toMatchInlineSnapshot(`
      [
        "restored",
        "authorized",
      ]
    `)
  })

  test('authorizes beside another instance of the session whose authorization waits for the user', async () => {
    const name = 'tempo-id:session:["http://127.0.0.1:9","cli:mercator",4217]'
    const create = (store: Store.Store) =>
      Accounts.create({
        chain: 4217,
        clientId: 'cli:mercator',
        plugins: [local()],
        store,
        url: 'http://127.0.0.1:9',
      })
    const stores = [Store.memory(), Store.memory()] as const
    for (const store of stores) {
      await create(store).local.create()
      await store.removeItem(name)
    }
    const waiting = create(stores[0])
    const restoring = create(stores[1])
    // The first authorization waits for the user, as at a passkey prompt, until the gate opens.
    const gate = Promise.withResolvers<void>()
    const order: string[] = []

    const authorized = waiting.session
      .get({
        reauthorize: async () => {
          await gate.promise
          return await waiting.local.signIn()
        },
      })
      .then(() => void order.push('authorized'))
    const restored = restoring.session
      .get({ reauthorize: async () => await restoring.local.signIn() })
      .then(() => void order.push('restored'))
    try {
      await expect.poll(() => order, { timeout: 8_000 }).toEqual(['restored'])
    } finally {
      gate.resolve()
    }
    await Promise.all([authorized, restored])

    expect(order).toMatchInlineSnapshot(`
      [
        "restored",
        "authorized",
      ]
    `)
  }, 10_000)

  test('reads the stored session once when a plugin reloads it as the instance is created', async () => {
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]'
    const memory = Store.memory()
    const calls: string[] = []
    const store = Store.from({
      async getItem(key) {
        calls.push(`getItem ${key.slice(name.length) || 'session'}`)
        return memory.getItem(key)
      },
      removeItem: (key) => memory.removeItem(key),
      setItem: (key, value) => memory.setItem(key, value),
    })
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    // A page's dialog plugin reloads the session as the instance is created, to decide its preload.
    const reloads: Promise<unknown>[] = []
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      plugins: [
        Plugin.from({
          extend(_, context) {
            reloads.push(context.session.reload())
            return {}
          },
          id: 'preload',
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })

    const [session] = await Promise.all([accounts.session.get(), ...reloads])

    expect(session?.user?.id).toMatchInlineSnapshot(`"user_1"`)
    expect(accounts.session.status.get().status).toMatchInlineSnapshot(
      `"signedIn"`,
    )
    expect(calls).toMatchInlineSnapshot(`
      [
        "getItem session",
        "getItem :chain",
      ]
    `)
  })

  test('reads the stored session beside the stored chain selection, so a restore waits for one store round trip', async () => {
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]'
    const memory = Store.memory()
    // Each read records the reads in flight when it starts, so sequential reads record 0.
    const reads: string[] = []
    let inFlight = 0
    const store = Store.from({
      async getItem(key) {
        reads.push(`${key.slice(name.length) || 'session'} ${inFlight}`)
        inFlight++
        try {
          return await memory.getItem(key)
        } finally {
          inFlight--
        }
      },
      removeItem: (key) => memory.removeItem(key),
      setItem: (key, value) => memory.setItem(key, value),
    })
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      store,
      url: 'http://127.0.0.1:9',
    })

    const session = await accounts.session.get()

    expect(session?.user?.id).toMatchInlineSnapshot(`"user_1"`)
    expect(reads).toMatchInlineSnapshot(`
      [
        ":chain 0",
        "session 1",
      ]
    `)
  })

  test('reads the store again at the next call after a failed read and a restore hook that throws', async () => {
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]'
    const memory = Store.memory()
    const held = { failing: true, throwing: true }
    // The session's first read fails, as an aborted IndexedDB transaction does.
    const store = Store.from({
      async getItem(key) {
        if (key !== name || !held.failing) return memory.getItem(key)
        held.failing = false
        throw new Error('The store is unavailable.')
      },
      removeItem: (key) => memory.removeItem(key),
      setItem: (key, value) => memory.setItem(key, value),
    })
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    // The first restore fails, as a redirect's callback with an error does.
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      plugins: [
        Plugin.from({
          hooks: {
            restore() {
              if (!held.throwing) return Promise.resolve()
              held.throwing = false
              return Promise.reject(new Error('The callback failed.'))
            },
          },
          id: 'callback',
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })

    const first = await accounts.session
      .get()
      .catch((error: Error) => error.message)
    const second = await accounts.session.get()

    expect(first).toMatchInlineSnapshot(`"The callback failed."`)
    expect(second?.user?.id).toMatchInlineSnapshot(`"user_1"`)
  })

  test('sets the status from the saved session when a restore hook throws, such as for a refused redirect callback', async () => {
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]'
    const store = Store.memory()
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    /** Returns an instance whose restore hook rejects, as a denied redirect callback does. */
    const instance = (store: Store.Store) =>
      Accounts.create({
        chain: 1337,
        clientId: 'https://app.example.com',
        plugins: [
          Plugin.from({
            hooks: {
              restore: () => Promise.reject(new Error('The callback failed.')),
            },
            id: 'callback',
          }),
        ],
        store,
        url: 'http://127.0.0.1:9',
      })

    const results = await Promise.all(
      [false, true].flatMap((reauthorize) =>
        [store, Store.memory()].map(async (store) => {
          const accounts = instance(store)
          const error = await accounts.session.get({ reauthorize }).then(
            () => undefined,
            (error: Error) => error.message,
          )
          return {
            error,
            reauthorize,
            status: accounts.session.status.get().status,
          }
        }),
      ),
    )

    expect(results).toMatchInlineSnapshot(`
      [
        {
          "error": "The callback failed.",
          "reauthorize": false,
          "status": "signedIn",
        },
        {
          "error": "The callback failed.",
          "reauthorize": false,
          "status": "signedOut",
        },
        {
          "error": "The callback failed.",
          "reauthorize": true,
          "status": "signedIn",
        },
        {
          "error": "The callback failed.",
          "reauthorize": true,
          "status": "signedOut",
        },
      ]
    `)
  })

  test("rejects with the store's error, and keeps the status `pending`, when the read of the saved session fails", async () => {
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]'
    const directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'accounts-'))
    const path = Path.join(directory, 'session.json')
    const store = Store.file(path)
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const saved = Fs.readFileSync(path, 'utf8')
    // A partial write leaves the file without valid JSON, as a device's secure store can fail.
    Fs.writeFileSync(path, saved.slice(0, 20))
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      store,
      url: 'http://127.0.0.1:9',
    })

    const first = await accounts.session.get().then(
      (session) => ({ session: session?.user?.id }),
      (error: Error) => ({ error: error.name }),
    )
    const status = accounts.session.status.get().status
    Fs.writeFileSync(path, saved)
    const second = await accounts.session.get()

    expect({ first, status }).toMatchInlineSnapshot(`
      {
        "first": {
          "error": "Store.InvalidFileError",
        },
        "status": "pending",
      }
    `)
    expect(second?.user?.id).toMatchInlineSnapshot(`"user_1"`)
    expect(accounts.session.status.get().status).toMatchInlineSnapshot(
      `"signedIn"`,
    )
  })

  test('returns no session, and sets the status `signedOut`, for a saved record that holds no valid session', async () => {
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]'
    const store = Store.memory()
    // An account without `keys`, as no release saves, decodes to no session.
    await store.setItem(name, {
      state: {
        session: {
          ...Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            user: { email: 'user@example.com', id: 'user_1' },
          }),
          account: { address: '0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326' },
        },
      },
      version: 0,
    })
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      store,
      url: 'http://127.0.0.1:9',
    })

    const session = await accounts.session.get()

    expect({
      session,
      status: accounts.session.status.get().status,
    }).toMatchInlineSnapshot(`
      {
        "session": undefined,
        "status": "signedOut",
      }
    `)
  })

  test.each(['session.get', 'signOut'] as const)(
    '%s uses the saved session snapshot when an account appears during restore',
    async (action) => {
      const requests: string[] = []
      const server = Http.createServer((request, response) => {
        let body = ''
        request.setEncoding('utf8')
        request.on('data', (chunk: string) => {
          body += chunk
        })
        request.on('end', () => {
          const token = new URLSearchParams(body).get('token')
          requests.push(`${request.method} ${request.url} ${token}`)
          response.end()
        })
      })
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      )
      const { port } = server.address() as AddressInfo
      const url = `http://127.0.0.1:${port}`

      // This store shares records by reference. Add an account after the first read of the field.
      const entries = new Map<string, unknown>()
      const store = Store.from({
        getItem: (key) => Promise.resolve(entries.get(key)),
        removeItem(key) {
          entries.delete(key)
          return Promise.resolve()
        },
        setItem(key, value) {
          entries.set(key, value)
          return Promise.resolve()
        },
      })
      let reads = 0
      const session = {
        ...Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
        get account() {
          reads++
          queueMicrotask(() => {
            Object.defineProperty(session, 'account', {
              get() {
                reads++
                return { address: '0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326' }
              },
            })
          })
          return undefined
        },
      }
      await store.setItem(
        `tempo-id:session:${JSON.stringify([url, 'https://app.example.com', 1337])}`,
        {
          state: { session },
          version: 0,
        },
      )
      const accounts = Accounts.create({
        chain: 1337,
        clientId: 'https://app.example.com',
        store,
        url,
      })

      try {
        if (action === 'session.get') {
          const restored = await accounts.session.get()
          expect(restored?.refreshToken).toMatchInlineSnapshot(
            `"refresh-token"`,
          )
        } else {
          await accounts.signOut()
          expect(requests).toMatchInlineSnapshot(`
            [
              "POST /oauth2/revoke refresh-token",
            ]
          `)
        }
        expect(reads).toMatchInlineSnapshot(`1`)
      } finally {
        server.closeAllConnections()
        server.close()
      }
    },
  )

  test("rejects while the module of the saved session's account does not load, such as during a dropped connection, and returns the session at the next call", async () => {
    // The program runs the package split into chunks, as an app's bundler splits it. The
    // chunk that rebuilds the account is missing during the first call, and back for the second.
    const directory = Fs.realpathSync(
      Fs.mkdtempSync(Path.join(Os.tmpdir(), 'accounts-')),
    )
    await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      outdir: directory,
      platform: 'node',
      splitting: true,
      stdin: {
        contents: [
          "import * as Fs from 'node:fs'",
          "import * as Accounts from './Accounts.ts'",
          "import * as Session from './Session.ts'",
          "import * as Store from './Store.ts'",
          "const address = '0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326'",
          'const store = Store.memory()',
          'await store.setItem(\'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]\', {',
          '  state: { session: {',
          "    ...Session.from({ accessToken: 'access-token', expiresAt: Date.now() + 3600000, user: { email: 'user@example.com', id: 'user_1' } }),",
          "    account: { address, keys: [{ address, type: 'webAuthn' }], owner: 'webAuthn', realm: { id: 'default', name: 'Tempo' } },",
          '  } },',
          '  version: 0,',
          '})',
          "const accounts = Accounts.create({ chain: 1337, clientId: 'https://app.example.com', store, url: 'http://127.0.0.1:9' })",
          'const read = () => accounts.session.get().then(',
          "  (session) => session?.account?.address ?? 'no session',",
          '  (error) => error.code,',
          ')',
          'const [, , chunk] = process.argv',
          'const moved = `${chunk}.moved`',
          'Fs.renameSync(chunk, moved)',
          'const first = await read()',
          'const { status } = accounts.session.status.get()',
          'Fs.renameSync(moved, chunk)',
          'const second = await read()',
          'console.log(JSON.stringify({ first, second, status }))',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: true,
    })
    const chunk = Fs.readdirSync(directory).find((file) =>
      file.startsWith('TempoAccount-'),
    )!

    const result = ChildProcess.spawnSync(
      process.execPath,
      [Path.join(directory, 'stdin.js'), Path.join(directory, chunk)],
      { encoding: 'utf8' },
    )
    Fs.rmSync(directory, { force: true, recursive: true })

    expect(JSON.parse(result.stdout)).toMatchInlineSnapshot(`
      {
        "first": "ERR_MODULE_NOT_FOUND",
        "second": "0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326",
        "status": "pending",
      }
    `)
  }, 20_000)

  test('returns no session, and sets the status `signedOut`, for a stored entry without valid JSON, which the next save replaces', async () => {
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]'
    // A store of text, as a device's secure store holds each value.
    const texts = Store.memory()
    const store = Store.from({
      async getItem(key) {
        const text = (await texts.getItem(key)) as string | undefined
        return text === undefined ? undefined : StoreValue.parse(text)
      },
      removeItem: (key) => texts.removeItem(key),
      setItem: (key, value) => texts.setItem(key, Json.stringify(value)),
    })
    // A partial write leaves the entry without valid JSON.
    await texts.setItem(name, '{"state":{"sess')
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      store,
      url: 'http://127.0.0.1:9',
    })

    const session = await accounts.session.get()

    expect({
      session,
      status: accounts.session.status.get().status,
    }).toMatchInlineSnapshot(`
      {
        "session": undefined,
        "status": "signedOut",
      }
    `)
  })

  test('keeps the refresh token of an expired session whose revocation receives no response, for the next signOut', async () => {
    const owner = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890123',
    )
    const accessKey = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890124',
    )
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'accounts-'))
    const store = Store.file(Path.join(directory, 'session.json'))
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      store,
      url: 'http://127.0.0.1:9',
    })
    // The access key expired a minute ago, as when a device opens the app after its expiry.
    const keyAuthorization = await owner.signKeyAuthorization(
      { address: accessKey.address, type: 'secp256k1' },
      { chainId: 42431n, expiry: Math.floor(Date.now() / 1000) - 60 },
    )
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessKey: {
            account: owner.address,
            chainId: 42431,
            keyAuthorization: KeyAuthorization.toRpc(keyAuthorization),
          },
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })

    // Nothing listens at the URL, as on a device that is offline, so the revocation receives no response.
    const session = await accounts.session.get()

    expect(session).toMatchInlineSnapshot(`undefined`)
    await expect
      .poll(() => store.getItem(`${name}:unanswered`))
      .toEqual(['refresh-token'])
  })

  test.each([
    ['session.get', 'await accounts.session.get()'],
    ['session.refresh', 'await accounts.session.refresh()'],
  ])(
    'sends the revocation of an expired session at the next sign-out, after a process exits once `%s` empties it',
    async (_, call) => {
      const owner = Account.fromSecp256k1(
        '0x0123456789012345678901234567890123456789012345678901234567890123',
      )
      const accessKey = Account.fromSecp256k1(
        '0x0123456789012345678901234567890123456789012345678901234567890124',
      )
      const directory = await Fs.promises.mkdtemp(
        Path.join(Os.tmpdir(), 'accounts-'),
      )
      const path = Path.join(directory, 'store.json')
      const revoked: (string | null)[] = []
      const server = Http.createServer((request, response) => {
        const chunks: Buffer[] = []
        request.on('data', (chunk: Buffer) => chunks.push(chunk))
        request.on('end', () => {
          const body = new URLSearchParams(Buffer.concat(chunks).toString())
          revoked.push(body.get('token'))
          response.end()
        })
      })
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', () => resolve()),
      )
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      const name = `tempo-id:session:${JSON.stringify([url, 'cli:acme-example', 42431])}`
      const store = Store.file(path)
      // The access key expired a minute ago, as when a user runs the CLI again after its expiry.
      const keyAuthorization = await owner.signKeyAuthorization(
        { address: accessKey.address, type: 'secp256k1' },
        { chainId: 42431n, expiry: Math.floor(Date.now() / 1000) - 60 },
      )
      await store.setItem(name, {
        state: {
          session: Session.from({
            accessKey: {
              account: owner.address,
              chainId: 42431,
              keyAuthorization: KeyAuthorization.toRpc(keyAuthorization),
            },
            accessToken: 'access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      })
      const output = await Esbuild.build({
        bundle: true,
        format: 'esm',
        logLevel: 'silent',
        platform: 'node',
        stdin: {
          contents: [
            "import * as Accounts from './Accounts.ts'",
            "import * as Store from './Store.ts'",
            'const accounts = Accounts.create({',
            '  chain: 42431,',
            "  clientId: 'cli:acme-example',",
            `  store: Store.file(${JSON.stringify(path)}),`,
            `  url: ${JSON.stringify(url)},`,
            '})',
            `${call}.catch(() => undefined)`,
            'process.exit(3)',
          ].join('\n'),
          loader: 'ts',
          resolveDir: import.meta.dirname,
        },
        write: false,
      })

      const { status } = await new Promise<{ status: number | null }>(
        (resolve) => {
          const child = ChildProcess.spawn(process.execPath, [
            '--input-type=module',
          ])
          child.on('close', (status) => resolve({ status }))
          child.stdin.end(output.outputFiles[0]!.text)
        },
      )
      const beforeSignOut = [...revoked]
      await Accounts.create({
        chain: 42431,
        clientId: 'cli:acme-example',
        store,
        url,
      }).signOut()
      const unanswered = await store.getItem(`${name}:unanswered`)
      server.closeAllConnections()
      server.close()
      await Fs.promises.rm(directory, { force: true, recursive: true })

      expect({ beforeSignOut, revoked, status, unanswered })
        .toMatchInlineSnapshot(`
      {
        "beforeSignOut": [],
        "revoked": [
          "refresh-token",
        ],
        "status": 3,
        "unanswered": undefined,
      }
    `)
    },
    30_000,
  )

  test('leaves no token of an expired session in the unanswered entry, when the store refuses to erase the session', async () => {
    const owner = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890123',
    )
    const accessKey = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890124',
    )
    const url = 'http://127.0.0.1:9'
    const name = `tempo-id:session:${JSON.stringify([url, 'cli:acme-example', 42431])}`
    const memory = Store.memory()
    let refuses = false
    /** Rejects a write of the session while `refuses` is set. */
    const guard = (key: string) => {
      if (refuses && key === name) throw new Error('Refused write.')
    }
    const store = Store.from({
      getItem: (key) => memory.getItem(key),
      local: true,
      async removeItem(key) {
        guard(key)
        await memory.removeItem(key)
      },
      async setItem(key, value) {
        guard(key)
        await memory.setItem(key, value)
      },
    })
    const keyAuthorization = await owner.signKeyAuthorization(
      { address: accessKey.address, type: 'secp256k1' },
      { chainId: 42431n, expiry: Math.floor(Date.now() / 1000) - 60 },
    )
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessKey: {
            account: owner.address,
            chainId: 42431,
            keyAuthorization: KeyAuthorization.toRpc(keyAuthorization),
          },
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await store.setItem(`${name}:unanswered`, ['earlier-token'])
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'cli:acme-example',
      store,
      url,
    })
    refuses = true

    const result = await accounts.session.get().then(
      () => 'resolved',
      () => 'rejected',
    )
    const stored = (await store.getItem(name)) as {
      state: { session: { refreshToken?: string | undefined } }
    }

    expect({
      result,
      stored: stored.state.session.refreshToken,
      unanswered: await store.getItem(`${name}:unanswered`),
    }).toMatchInlineSnapshot(`
      {
        "result": "rejected",
        "stored": "refresh-token",
        "unanswered": [
          "earlier-token",
        ],
      }
    `)
  })

  test('revokes the refresh token of an expired session once, and leaves no token for the next sign-out, when the revocation is answered', async () => {
    const owner = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890123',
    )
    const accessKey = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890124',
    )
    const revoked: (string | null)[] = []
    const server = Http.createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        const body = new URLSearchParams(Buffer.concat(chunks).toString())
        revoked.push(body.get('token'))
        response.end()
      })
    })
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve()),
    )
    onTestFinished(() => {
      server.closeAllConnections()
      server.close()
    })
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const name = `tempo-id:session:${JSON.stringify([url, 'https://app.example.com', 42431])}`
    const store = Store.memory()
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      store,
      url,
    })
    const keyAuthorization = await owner.signKeyAuthorization(
      { address: accessKey.address, type: 'secp256k1' },
      { chainId: 42431n, expiry: Math.floor(Date.now() / 1000) - 60 },
    )
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessKey: {
            account: owner.address,
            chainId: 42431,
            keyAuthorization: KeyAuthorization.toRpc(keyAuthorization),
          },
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    // The token of an earlier sign-out without an answer keeps its place.
    await store.setItem(`${name}:unanswered`, ['earlier-token'])

    await accounts.session.get()
    await expect.poll(() => store.getItem(`${name}:revoked`)).toHaveLength(1)
    await expect
      .poll(() => store.getItem(`${name}:unanswered`))
      .toEqual(['earlier-token'])
    await accounts.signOut()

    expect(revoked).toMatchInlineSnapshot(`
      [
        "refresh-token",
        "earlier-token",
      ]
    `)
  })

  test('calls no `session.subscribe` listener for a saved session whose access key expired, at its restore', async () => {
    const owner = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890123',
    )
    const accessKey = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890124',
    )
    const directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'accounts-'))
    const store = Store.file(Path.join(directory, 'session.json'))
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      store,
      url: 'http://127.0.0.1:9',
    })
    // The access key expired a minute ago, as when a returning user opens the app after its expiry.
    const keyAuthorization = await owner.signKeyAuthorization(
      { address: accessKey.address, type: 'secp256k1' },
      { chainId: 42431n, expiry: Math.floor(Date.now() / 1000) - 60 },
    )
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]',
      {
        state: {
          session: Session.from({
            accessKey: {
              account: owner.address,
              chainId: 42431,
              keyAuthorization: KeyAuthorization.toRpc(keyAuthorization),
            },
            accessToken: 'access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const changes: (string | undefined)[][] = []
    accounts.session.subscribe((session, previous) =>
      changes.push([previous?.user?.id, session?.user?.id]),
    )

    const session = await accounts.session.get()

    expect({
      changes,
      session,
      status: accounts.session.status.get().status,
    }).toMatchInlineSnapshot(`
      {
        "changes": [],
        "session": undefined,
        "status": "signedOut",
      }
    `)
  })

  describe('the modules of a saved session with a Tempo Account', () => {
    // Runs `session.get` on a saved session in a bundle that splits the package into chunks, as an
    // app's bundler does. The module that rebuilds the account loads only once `release` runs, as on
    // a slow connection. `loads` holds each module whose load started.
    async function restore(options: {
      /** Whether an earlier release saved the session, which names `accessKey` as `key`. */
      earlier?: boolean | undefined
      /** Whether the session's access key expired. */
      expired: boolean
      /** Whether the session holds the access key only in `accessKeys`, for the chain to select. */
      inactive?: boolean | undefined
      /** The `reauthorize` of the call. */
      reauthorize: boolean
    }) {
      const owner = Account.fromSecp256k1(
        '0x0123456789012345678901234567890123456789012345678901234567890123',
      )
      const accessKey = Account.fromSecp256k1(
        '0x0123456789012345678901234567890123456789012345678901234567890124',
      )
      const keyAuthorization = await owner.signKeyAuthorization(
        { address: accessKey.address, type: 'secp256k1' },
        {
          chainId: 42431n,
          expiry:
            Math.floor(Date.now() / 1000) + (options.expired ? -60 : 60 * 60),
        },
      )
      const directory = Fs.realpathSync(
        Fs.mkdtempSync(Path.join(Os.tmpdir(), 'accounts-')),
      )
      const output = await Esbuild.build({
        bundle: true,
        entryPoints: [
          Path.join(import.meta.dirname, 'Accounts.ts'),
          Path.join(import.meta.dirname, 'Store.ts'),
        ],
        format: 'esm',
        logLevel: 'silent',
        outdir: directory,
        platform: 'node',
        splitting: true,
        write: false,
      })
      const key = Symbol.for(directory)
      const gate = Promise.withResolvers<void>()
      const loads = new Set<string>()
      Object.assign(globalThis, { [key]: { held: gate.promise, loads } })
      const state = `globalThis[Symbol.for(${JSON.stringify(directory)})]`
      for (const file of output.outputFiles) {
        // Each dynamic import records its module as it starts.
        const text = file.text
          .replaceAll(
            /import\("\.\/Core-[^"]+"\)/g,
            `(${state}.loads.add('authorization'), $&)`,
          )
          .replaceAll(
            /import\("\.\/TempoAccount-[^"]+"\)/g,
            `(${state}.loads.add('account'), $&)`,
          )
        const held = Path.basename(file.path).startsWith('TempoAccount-')
        Fs.writeFileSync(
          file.path,
          held ? `await ${state}.held\n${text}` : text,
        )
      }
      const [app, { memory }] = (await Promise.all([
        import(/* @vite-ignore */ Path.join(directory, 'Accounts.js')),
        import(/* @vite-ignore */ Path.join(directory, 'Store.js')),
      ])) as [typeof Accounts, typeof Store]

      const { accessKey: saved, ...rest } = Session.from({
        accessKey: {
          account: owner.address,
          chainId: 42431,
          keyAuthorization: KeyAuthorization.toRpc(keyAuthorization),
        },
        accessToken: 'access-token',
        expiresAt: Date.now() + 60 * 60 * 1000,
        user: { email: 'user@example.com', id: 'user_1' },
      })
      const store = memory()
      await store.setItem(
        'tempo-id:session:["http://127.0.0.1:9","example-app",42431]',
        {
          state: {
            session: {
              ...rest,
              ...(options.inactive
                ? { accessKeys: [saved] }
                : { [options.earlier ? 'key' : 'accessKey']: saved }),
              account: {
                address: owner.address,
                keys: [{ address: owner.address, type: 'webAuthn' }],
                owner: 'webAuthn',
                realm: { id: 'default', name: 'Tempo' },
              },
            },
          },
          version: 0,
        },
      )
      const accounts = app.create({
        chain: 42431,
        clientId: 'example-app',
        redirectUri: 'https://example.com/',
        store,
        url: 'http://127.0.0.1:9',
      })
      const result = accounts.session
        .get({ reauthorize: options.reauthorize })
        .then(
          (session) => session?.account?.address,
          (error: Error) => error.name,
        )
      return {
        close: () => {
          Reflect.deleteProperty(globalThis, key)
          Fs.rmSync(directory, { force: true, recursive: true })
        },
        loads,
        release: gate.resolve,
        result,
      }
    }

    test.each([
      { earlier: false, expired: true, inactive: false, reauthorize: true },
      { earlier: true, expired: true, inactive: false, reauthorize: true },
      { earlier: false, expired: true, inactive: true, reauthorize: true },
    ])(
      'loads the authorization of an expired session beside the module of its account, with earlier names: $earlier, and the access key only in `accessKeys`: $inactive',
      async (options) => {
        const { close, loads, release, result } = await restore(options)

        try {
          // The account's module still loads, so only a load beside it can start.
          await expect
            .poll(() => [...loads].sort())
            .toEqual(['account', 'authorization'])
          release()

          expect(await result).toMatchInlineSnapshot(`"Accounts.RequestError"`)
        } finally {
          release()
          await result
          close()
        }
      },
    )

    test('loads no authorization for a session whose access key holds', async () => {
      const { close, loads, release, result } = await restore({
        expired: false,
        reauthorize: true,
      })

      try {
        release()

        expect({ loads, result: await result }).toMatchInlineSnapshot(`
          {
            "loads": Set {
              "account",
            },
            "result": "0x14791697260E4c9A71f18484C9f997B308e59325",
          }
        `)
      } finally {
        close()
      }
    })

    test('loads no authorization for an expired session without `reauthorize`', async () => {
      const { close, loads, release, result } = await restore({
        expired: true,
        reauthorize: false,
      })

      try {
        release()

        expect({ loads, result: await result }).toMatchInlineSnapshot(`
          {
            "loads": Set {
              "account",
            },
            "result": undefined,
          }
        `)
      } finally {
        close()
      }
    })
  })

  test('empties a saved session whose access key expired once for overlapping calls, under one hold of the store lock', async () => {
    const owner = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890123',
    )
    const accessKey = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890124',
    )
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const memory = Store.memory()
    const calls: string[] = []
    // A store that other processes share, such as `Store.redis`, whose lock takes round trips.
    const store = Store.from({
      async getItem(key) {
        calls.push(`getItem ${key.slice(name.length) || 'session'}`)
        return memory.getItem(key)
      },
      lock(key, fn) {
        calls.push(`lock ${key.slice(name.length)}`)
        return memory.lock!(key, fn)
      },
      removeItem: (key) => memory.removeItem(key),
      setItem(key, value) {
        calls.push(`setItem ${key.slice(name.length) || 'session'}`)
        return memory.setItem(key, value)
      },
    })
    // The access key expired a minute ago, as when a server restarts after its expiry. The session
    // holds no refresh token, so no revocation runs beside the reads.
    const keyAuthorization = await owner.signKeyAuthorization(
      { address: accessKey.address, type: 'secp256k1' },
      { chainId: 42431n, expiry: Math.floor(Date.now() / 1000) - 60 },
    )
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessKey: {
            account: owner.address,
            chainId: 42431,
            keyAuthorization: KeyAuthorization.toRpc(keyAuthorization),
          },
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
      store,
      url: 'http://127.0.0.1:9',
    })

    const sessions = await Promise.all(
      Array.from({ length: 4 }, () => accounts.session.get()),
    )

    expect(sessions).toMatchInlineSnapshot(`
      [
        undefined,
        undefined,
        undefined,
        undefined,
      ]
    `)
    expect(calls).toMatchInlineSnapshot(`
      [
        "getItem :chain",
        "getItem session",
        "lock :store",
        "getItem session",
        "setItem session",
      ]
    `)
  })

  test('empties a saved session whose access key expired for the other overlapping calls after the read of the first one fails', async () => {
    const owner = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890123',
    )
    const accessKey = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890124',
    )
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const memory = Store.memory()
    let holds = 0
    // The first read under the lock fails, such as on a lost connection.
    const store = Store.from({
      async getItem(key) {
        if (key === name && holds === 1) throw new Error('Connection lost.')
        return memory.getItem(key)
      },
      lock(key, fn) {
        holds++
        return memory.lock!(key, fn)
      },
      removeItem: (key) => memory.removeItem(key),
      setItem: (key, value) => memory.setItem(key, value),
    })
    // The access key expired a minute ago, as when a server restarts after its expiry. The session
    // holds no refresh token, so no revocation runs beside the reads.
    const keyAuthorization = await owner.signKeyAuthorization(
      { address: accessKey.address, type: 'secp256k1' },
      { chainId: 42431n, expiry: Math.floor(Date.now() / 1000) - 60 },
    )
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessKey: {
            account: owner.address,
            chainId: 42431,
            keyAuthorization: KeyAuthorization.toRpc(keyAuthorization),
          },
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
      store,
      url: 'http://127.0.0.1:9',
    })

    const results = await Promise.allSettled(
      Array.from({ length: 3 }, () => accounts.session.get()),
    )

    expect({ holds, results }).toMatchInlineSnapshot(`
      {
        "holds": 2,
        "results": [
          {
            "reason": [Error: Connection lost.],
            "status": "rejected",
          },
          {
            "status": "fulfilled",
            "value": undefined,
          },
          {
            "status": "fulfilled",
            "value": undefined,
          },
        ],
      }
    `)
  })

  test('reads the store for the kept expired session once before the request of a function `reauthorize` that calls `authorize`, as with `true`', async () => {
    const owner = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890123',
    )
    const accessKey = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890124',
    )
    const name =
      'tempo-id:session:["http://127.0.0.1:9","tempo-example-web",42431]'
    const memory = Store.memory()
    const calls: string[] = []
    const store = Store.from({
      async getItem(key) {
        calls.push(`getItem ${key.slice(name.length) || 'session'}`)
        return memory.getItem(key)
      },
      removeItem: (key) => memory.removeItem(key),
      setItem: (key, value) => memory.setItem(key, value),
    })
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'tempo-example-web',
      fetch: (input, init) => {
        calls.push(`fetch ${new URL(String(input)).pathname}`)
        return globalThis.fetch(input, init)
      },
      store,
      url: 'http://127.0.0.1:9',
    })
    // The access key expired a minute ago, as when a returning user opens the app after its expiry.
    // The session holds no refresh token, so no revocation reads the store beside the renewal.
    const keyAuthorization = await owner.signKeyAuthorization(
      { address: accessKey.address, type: 'secp256k1' },
      { chainId: 42431n, expiry: Math.floor(Date.now() / 1000) - 60 },
    )
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessKey: {
            account: owner.address,
            chainId: 42431,
            keyAuthorization: KeyAuthorization.toRpc(keyAuthorization),
          },
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })

    // The function authorizes as the `react` plugin's default does at a mount. Nothing listens at the
    // URL, so the authorization fails after its first request.
    await accounts.session.get({
      async reauthorize() {
        calls.push('reauthorize')
        return await accounts.authorize().catch(() => undefined)
      },
    })

    expect(calls.slice(calls.indexOf('reauthorize'))).toMatchInlineSnapshot(`
      [
        "reauthorize",
        "fetch /v1/authorize",
      ]
    `)
  })

  test('returns undefined, and sends no request, for a call with `reauthorize` outside a browser without `redirectUri`', async () => {
    const requests: string[] = []
    const accounts = Accounts.create({
      clientId: 'tempo-example-web',
      fetch: (input, init) => {
        requests.push(
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        return globalThis.fetch(input, init)
      },
      store: Store.memory(),
      url: 'https://id.invalid',
    })

    // A CLI or a server has no page origin for the headless authorization's redirect URI, so Tempo
    // ID can only refuse it.
    const session = await accounts.session.get({ reauthorize: true })

    expect(session).toMatchInlineSnapshot(`undefined`)
    expect(accounts.session.status.get().status).toMatchInlineSnapshot(
      `"signedOut"`,
    )
    expect(requests).toMatchInlineSnapshot(`[]`)
  })

  test('rejects with server_error and status 0 when the authorization of a call with `reauthorize` receives no response', async () => {
    const requests: string[] = []
    const accounts = Accounts.create({
      clientId: 'tempo-example-web',
      fetch: (input, init) => {
        requests.push(
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        return globalThis.fetch(input, init)
      },
      redirectUri: 'https://app.example/',
      store: Store.memory(),
      url: 'https://id.invalid',
    })

    // Nothing answers at the URL, as on a device that is offline.
    const error = await accounts.session.get({ reauthorize: true }).then(
      () => undefined,
      (error: Accounts.RequestError) => error,
    )

    expect({
      code: error?.code,
      message: error?.message,
      name: error?.name,
      status: error?.status,
    }).toMatchInlineSnapshot(`
      {
        "code": "server_error",
        "message": "The authorization received no response. Check the connection, then authorize again.",
        "name": "Accounts.RequestError",
        "status": 0,
      }
    `)
    expect(accounts.session.status.get().status).toMatchInlineSnapshot(
      `"signedOut"`,
    )
    expect(requests).toMatchInlineSnapshot(`
      [
        "GET /v1/auth/session",
      ]
    `)
  })

  test('shows `signedOut` at a sign-out during the renewal of an expired session, before Tempo ID answers the authorization', async () => {
    const owner = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890123',
    )
    const accessKey = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890124',
    )
    // Tempo ID holds each authorization's answer until the gate opens, as on a slow connection.
    const gate = Promise.withResolvers<void>()
    let held = 0
    const server = Http.createServer((request, response) => {
      request.resume()
      response.setHeader('content-type', 'application/json')
      if (request.url === '/oauth2/revoke') return void response.end('{}')
      if (request.url === '/v1/auth/session')
        return void response.end(
          JSON.stringify({ user: { email: 'user@example.com', id: 'user_1' } }),
        )
      held += 1
      void gate.promise.then(() => {
        response.statusCode = 401
        response.end(
          JSON.stringify({ error: 'login_required', reason: 'login_required' }),
        )
      })
    })
    onTestFinished(() => {
      gate.resolve()
      server.close()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const store = Store.memory()
    // The access key expired a minute ago, as when a returning user opens the app after its expiry.
    const keyAuthorization = await owner.signKeyAuthorization(
      { address: accessKey.address, type: 'secp256k1' },
      { chainId: 42431n, expiry: Math.floor(Date.now() / 1000) - 60 },
    )
    await store.setItem(
      `tempo-id:session:["${url}","tempo-example-web",42431]`,
      {
        state: {
          session: Session.from({
            accessKey: {
              account: owner.address,
              chainId: 42431,
              keyAuthorization: KeyAuthorization.toRpc(keyAuthorization),
            },
            accessToken: 'access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    // Two instances on one store stand for two tabs that restore at once.
    const [accounts, other] = [0, 1].map(() =>
      Accounts.create({
        chain: 42431,
        clientId: 'tempo-example-web',
        redirectUri: 'https://app.example/',
        store,
        url,
      }),
    ) as [Accounts.Accounts, Accounts.Accounts]
    const statuses: { other: string[]; own: string[] } = { other: [], own: [] }
    accounts.session.status.subscribe(({ status }) => {
      statuses.own.push(status)
    })
    other.session.status.subscribe(({ status }) => {
      statuses.other.push(status)
    })
    const restores = [accounts, other].map((instance) =>
      instance.session.get({ reauthorize: true }).then(
        () => undefined,
        (error: Error) => error.name,
      ),
    )
    await expect
      .poll(() => [held > 0, statuses.own.at(-1), statuses.other.at(-1)])
      .toEqual([true, 'reauthorizing', 'reauthorizing'])

    await accounts.signOut()
    await expect.poll(() => statuses.other.at(-1)).not.toBe('reauthorizing')
    const during = {
      other: other.session.status.get().status,
      own: accounts.session.status.get().status,
    }
    // The gate is closed, so a read that waits for the authorization never settles before it opens.
    const [session, error] = await Promise.all([
      accounts.session.get(),
      accounts.session.accessToken().catch((error: Error) => error.name),
    ])
    gate.resolve()
    await Promise.all(restores)

    expect(during).toMatchInlineSnapshot(`
      {
        "other": "signedOut",
        "own": "signedOut",
      }
    `)
    expect({ error, session }).toMatchInlineSnapshot(`
      {
        "error": "Accounts.SignedOutError",
        "session": undefined,
      }
    `)
    expect(statuses).toMatchInlineSnapshot(`
      {
        "other": [
          "reauthorizing",
          "signedOut",
        ],
        "own": [
          "reauthorizing",
          "signedOut",
        ],
      }
    `)
  })

  test('reads the access keys of a session that an earlier release saved as `key` and `keys`', async () => {
    const owner = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890123',
    )
    const accessKey = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890124',
    )
    const earlier = async (chainId: number) => ({
      account: owner.address,
      chainId,
      keyAuthorization: KeyAuthorization.toRpc(
        await owner.signKeyAuthorization(
          { address: accessKey.address, type: 'secp256k1' },
          { chainId: BigInt(chainId) },
        ),
      ),
    })
    const store = Store.memory()
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]',
      {
        state: {
          session: {
            accessToken: 'access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            key: await earlier(42431),
            keys: [await earlier(4217)],
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          },
        },
        version: 0,
      },
    )
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      store,
      url: 'http://127.0.0.1:9',
    })

    const session = await accounts.session.get()

    expect({
      accessKey: session?.accessKey?.chainId,
      accessKeys: session?.accessKeys?.map((entry) => entry.chainId),
      names: Object.keys(session ?? {}).sort(),
    }).toMatchInlineSnapshot(`
      {
        "accessKey": 42431,
        "accessKeys": [
          4217,
        ],
        "names": [
          "accessKey",
          "accessKeys",
          "accessToken",
          "expiresAt",
          "refreshToken",
          "user",
        ],
      }
    `)
  })
  test("returns another context's later tokens from a reload that waits for a save, after a sign-in that commits during the wait", async () => {
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]'
    const memory = Store.memory()
    // The reads and the writes of the session in the store, in the order of their calls. A read
    // returns the value at its release, and a write changes the store at its release.
    const reads: (() => void)[] = []
    const writes: (() => void)[] = []
    let holds = false
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      fetch: () => Promise.resolve(new Response(null, { status: 200 })),
      plugins: [
        Plugin.from({
          actions: (context) => ({
            commit: (session: Session.Any) =>
              context.session.change().commit(session),
            reload: () => context.session.reload(),
            update: (session: Session.Any) =>
              context.session.change({ update: true }).commit(session),
          }),
          id: 'test',
        }),
      ],
      store: Store.from({
        async getItem(key) {
          if (holds && key === name)
            await new Promise<void>((resolve) => reads.push(resolve))
          return memory.getItem(key)
        },
        removeItem: (key) => memory.removeItem(key),
        async setItem(key, value) {
          if (holds && key === name)
            await new Promise<void>((resolve) => writes.push(resolve))
          await memory.setItem(key, value)
        },
      }),
      url: 'http://127.0.0.1:9',
    })
    const signedIn = Session.from({
      accessToken: 'access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      refreshToken: 'refresh-token',
      user: { email: 'user@example.com', id: 'user_1' },
    })
    const other = Session.from({
      ...signedIn,
      refreshToken: 'other-refresh-token',
      user: { email: 'other@example.com', id: 'user_2' },
    })
    await memory.setItem(name, { state: { session: signedIn }, version: 0 })
    await accounts.session.get()

    // A save starts, such as one that keeps the session's account, and the reload waits for it.
    holds = true
    const update = accounts.test.update({ ...signedIn, accessToken: 'later' })
    await expect.poll(() => writes.length).toBe(1)
    const reload = accounts.test.reload()
    // The sign-in of another user commits during that wait. Its save follows the first one.
    const signIn = accounts.test.commit(other)
    writes[0]!()
    await expect.poll(() => writes.length).toBe(2)
    writes[1]!()
    // Another context's refresh saves that session's later tokens before the reload's read completes.
    await expect.poll(() => reads.length).toBeGreaterThan(0)
    holds = false
    await memory.setItem(name, {
      state: {
        session: Session.from({
          ...other,
          expiresAt: other.expiresAt + 1,
          refreshToken: 'later-refresh-token',
        }),
      },
      version: 0,
    })
    for (const read of reads) read()
    const reloaded = await reload
    await Promise.all([update, signIn])

    expect({
      held: (await accounts.session.get())?.refreshToken,
      reloaded: reloaded?.refreshToken,
    }).toMatchInlineSnapshot(`
      {
        "held": "later-refresh-token",
        "reloaded": "later-refresh-token",
      }
    `)
  })
})

describe('session.status', () => {
  test("changes to `signedOut` at the access key's expiry while the instance stays open, and sends no request and no write", async () => {
    const owner = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890123',
    )
    const privateKey =
      '0x0123456789012345678901234567890123456789012345678901234567890124'
    const accessKey = Account.fromSecp256k1(privateKey, { access: owner })
    // The access key expires in 2 seconds, on the next whole second.
    const expiry = Math.floor(Date.now() / 1000) + 2
    const store = Store.memory()
    const key = 'tempo-id:session:["http://127.0.0.1:9","client_1",1337]'
    await store.setItem(key, {
      state: {
        session: Session.from({
          accessKey: {
            account: owner.address,
            chainId: 1337,
            keyAuthorization: KeyAuthorization.toRpc(
              await owner.signKeyAuthorization(accessKey, {
                chainId: 1337n,
                expiry,
              }),
            ),
            privateKey,
          },
          accessToken: 'access-token',
          expiresAt: Date.now() + 3_600_000,
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'client_1',
      fetch: (input, init) => {
        requests.push(
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        return globalThis.fetch(input, init)
      },
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()
    const before = accounts.session.status.get().status
    // Each status, and whether the access key had expired at it.
    const statuses: string[] = []
    accounts.session.status.subscribe((status) =>
      statuses.push(`${status.status} ${Date.now() >= expiry * 1000}`),
    )

    // `useSession` renders from the status, so a page that stays open shows the expiry with no
    // read of its own.
    await expect
      .poll(() => accounts.session.status.get().status, { timeout: 5_000 })
      .toBe('signedOut')

    expect({
      before,
      session: accounts.session.status.get().session,
      statuses,
    }).toMatchInlineSnapshot(`
      {
        "before": "signedIn",
        "session": undefined,
        "statuses": [
          "signedOut true",
        ],
      }
    `)
    expect(requests).toMatchInlineSnapshot(`[]`)
    // The store keeps the expired session, so the next load renews it, as before the change.
    expect(await store.getItem(key)).toMatchObject({
      state: { session: { accessToken: 'access-token' } },
    })
  })
  test('reads the saved session at the first subscription, so a router guard that calls no `session.get` leaves `pending`', async () => {
    const saved = Store.memory()
    await saved.setItem(
      'tempo-id:session:["http://127.0.0.1:9","client_1",1337]',
      {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() + 3_600_000,
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const requests: string[] = []
    const guard = (store: Store.Store) => {
      const accounts = Accounts.create({
        chain: 1337,
        clientId: 'client_1',
        fetch: (input, init) => {
          requests.push(`${init?.method ?? 'GET'} ${String(input)}`)
          return globalThis.fetch(input, init)
        },
        store,
        url: 'http://127.0.0.1:9',
      })
      const statuses: string[] = []
      accounts.session.status.subscribe((status, previous) =>
        statuses.push(
          `${previous.status} > ${status.status} ${status.session?.user.email}`,
        ),
      )
      return { accounts, statuses }
    }
    // A returning visitor's page, and a new visitor's.
    const returning = guard(saved)
    const visitor = guard(Store.memory())

    await expect
      .poll(() => returning.accounts.session.status.get().status, {
        timeout: 2_000,
      })
      .toBe('signedIn')
    await expect
      .poll(() => visitor.accounts.session.status.get().status, {
        timeout: 2_000,
      })
      .toBe('signedOut')

    expect({
      requests,
      returning: returning.statuses,
      visitor: visitor.statuses,
    }).toMatchInlineSnapshot(`
      {
        "requests": [],
        "returning": [
          "pending > signedIn user@example.com",
        ],
        "visitor": [
          "pending > signedOut undefined",
        ],
      }
    `)
  })
  test('shows `signedOut` at the first subscription for a saved session whose access key expired, and keeps it in the store for a later `session.get` to renew', async () => {
    const owner = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890123',
    )
    const accessKey = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890124',
    )
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const store = Store.memory()
    const requests: string[] = []
    // The access key expired a minute ago, as when a returning user opens the app after its expiry.
    const keyAuthorization = await owner.signKeyAuthorization(
      { address: accessKey.address, type: 'secp256k1' },
      { chainId: 42431n, expiry: Math.floor(Date.now() / 1000) - 60 },
    )
    const saved = Session.from({
      accessKey: {
        account: owner.address,
        chainId: 42431,
        keyAuthorization: KeyAuthorization.toRpc(keyAuthorization),
      },
      accessToken: 'access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      refreshToken: 'refresh-token',
      user: { email: 'user@example.com', id: 'user_1' },
    })
    await store.setItem(name, { state: { session: saved }, version: 0 })
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        requests.push(`${init?.method ?? 'GET'} ${String(input)}`)
        return globalThis.fetch(input, init)
      },
      store,
      url: 'http://127.0.0.1:9',
    })
    const sessions: string[] = []
    const statuses: string[] = []

    // A router guard follows the status, and a header follows the session.
    accounts.session.subscribe((session, previous) =>
      sessions.push(`${previous?.user.id} > ${session?.user.id}`),
    )
    accounts.session.status.subscribe((status, previous) =>
      statuses.push(`${previous.status} > ${status.status}`),
    )

    // The status leaves `pending`, as after an expiry in an open page.
    await expect
      .poll(() => accounts.session.status.get().status, { interval: 10 })
      .toBe('signedOut')
    const stored = Json.stringify(await store.getItem(name))
    // The read empties the expired session, which was never a sign-in.
    const read = await accounts.session.get()

    expect({
      kept: stored.includes('"refreshToken":"refresh-token"'),
      read,
      requests,
      sessions,
      statuses,
    }).toMatchInlineSnapshot(`
      {
        "kept": true,
        "read": undefined,
        "requests": [
          "POST http://127.0.0.1:9/oauth2/revoke",
        ],
        "sessions": [],
        "statuses": [
          "pending > signedOut",
        ],
      }
    `)
  })
  test("runs the plugins' sign-in hooks when another instance saves the same user's session in place of a saved session that the first subscription found expired", async () => {
    const owner = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890123',
    )
    const accessKey = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890124',
    )
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const store = Store.memory()
    const sign = async (expiry: number) =>
      KeyAuthorization.toRpc(
        await owner.signKeyAuthorization(
          { address: accessKey.address, type: 'secp256k1' },
          { chainId: 42431n, expiry },
        ),
      )
    const user = { email: 'user@example.com', id: 'user_1' }
    // The access key expired a minute ago, as when a returning user opens the app after its expiry.
    const saved = Session.from({
      accessKey: {
        account: owner.address,
        chainId: 42431,
        keyAuthorization: await sign(Math.floor(Date.now() / 1000) - 60),
      },
      accessToken: 'access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      refreshToken: 'refresh-token',
      user,
    })
    await store.setItem(name, { state: { session: saved }, version: 0 })
    const signIns: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: () => Promise.resolve(new Response(null, { status: 200 })),
      plugins: [
        Plugin.from({
          hooks: {
            afterSignIn: (_context, session) =>
              void signIns.push(String(session.accessToken)),
          },
          id: 'record',
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    accounts.session.status.subscribe(() => {})
    await expect
      .poll(() => accounts.session.status.get().status, { interval: 10 })
      .toBe('signedOut')

    // Another instance on the store, such as another tab, signs the same user in again.
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessKey: {
            account: owner.address,
            chainId: 42431,
            keyAuthorization: await sign(Math.floor(Date.now() / 1000) + 3600),
          },
          accessToken: 'access-token-2',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token-2',
          user,
        }),
      },
      version: 0,
    })
    store.connect!(name, () => {})({ at: Date.now(), signOut: false })
    await expect
      .poll(() => accounts.session.status.get().status, { interval: 10 })
      .toBe('signedIn')
    await expect.poll(() => signIns.length, { interval: 10 }).toBe(1)

    expect(signIns).toMatchInlineSnapshot(`
      [
        "access-token-2",
      ]
    `)
  })

  test("shows no `signedOut` before a restore hook sets the session, such as a redirect's callback, and runs the hook once beside the page's read", async () => {
    const session = Session.from({
      accessToken: 'access-token',
      expiresAt: Date.now() + 3_600_000,
      user: { email: 'user@example.com', id: 'user_1' },
    })
    // The hook completes a callback, as the `redirect` plugin's does.
    const hooks: string[] = []
    const callback = Accounts.create({
      chain: 1337,
      clientId: 'client_1',
      plugins: [
        Plugin.from({
          hooks: {
            async restore(context) {
              hooks.push('restore')
              await context.session.change().commit(session)
            },
          },
          id: 'test',
        }),
      ],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    const statuses: string[] = []
    callback.session.status.subscribe((status, previous) =>
      statuses.push(`${previous.status} > ${status.status}`),
    )

    // The page reads the session in the code that subscribes its guard.
    await callback.session.get()

    expect({ hooks, statuses }).toMatchInlineSnapshot(`
      {
        "hooks": [
          "restore",
        ],
        "statuses": [
          "pending > signedIn",
        ],
      }
    `)
  })
  test("loads nothing at a subscription of an instance with a restore hook, whose failure the page's `session.get` throws", async () => {
    // The hook refuses once, as the `redirect` plugin's refused callback does.
    let refused = false
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'client_1',
      plugins: [
        Plugin.from({
          hooks: {
            restore() {
              if (refused) return Promise.resolve()
              refused = true
              return Promise.reject(new Error('Refused callback.'))
            },
          },
          id: 'test',
        }),
      ],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    const statuses: string[] = []
    accounts.session.status.subscribe((status, previous) =>
      statuses.push(`${previous.status} > ${status.status}`),
    )

    // The page reads the session later, such as in an effect.
    await new Promise<void>((resolve) => queueMicrotask(resolve))
    const before = accounts.session.status.get().status
    const first = await accounts.session
      .get()
      .catch((error: Error) => error.message)

    expect({ before, first, refused, statuses }).toMatchInlineSnapshot(`
      {
        "before": "pending",
        "first": "Refused callback.",
        "refused": true,
        "statuses": [
          "pending > signedOut",
        ],
      }
    `)
  })
  test("follows another instance's sign-in on the same store, such as another tab's, as it follows that instance's sign-out", async () => {
    const store = Store.memory()
    const create = () =>
      Accounts.create({
        chain: 1337,
        clientId: 'client_1',
        plugins: [
          Plugin.from({
            actions: (context) => ({
              commit: (session: Session.Any) =>
                context.session.change().commit(session),
            }),
            id: 'test',
          }),
        ],
        store,
        url: 'http://127.0.0.1:9',
      })
    const tab = create()
    // The instance only follows the status, as a router guard does, and calls no `session.get`.
    const other = create()
    const statuses: string[] = []
    other.session.status.subscribe((status, previous) =>
      statuses.push(
        `${previous.status} > ${status.status} ${status.session?.user.email}`,
      ),
    )

    await tab.test.commit(
      Session.from({
        accessToken: 'access-token',
        expiresAt: Date.now() + 3_600_000,
        user: { email: 'user@example.com', id: 'user_1' },
      }),
    )
    await expect
      .poll(() => other.session.status.get().status, { timeout: 2_000 })
      .toBe('signedIn')
    await tab.signOut()
    await expect
      .poll(() => other.session.status.get().status, { timeout: 2_000 })
      .toBe('signedOut')

    expect(statuses).toMatchInlineSnapshot(`
      [
        "pending > signedOut undefined",
        "signedOut > signedIn user@example.com",
        "signedIn > signedOut undefined",
      ]
    `)
  })

  test('holds `pending` with no `signedOut` flash when `session.get` with `reauthorize` follows `status.subscribe` in the same turn', async () => {
    const store = Store.memory()
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'client_1',
      plugins: [
        Plugin.from({
          actions: (context) => ({
            commit: (session: Session.Any) =>
              context.session.change().commit(session),
          }),
          id: 'test',
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    const statuses: string[] = []
    accounts.session.status.subscribe((status, previous) =>
      statuses.push(`${previous.status} > ${status.status}`),
    )
    const authorized = Session.from({
      accessToken: 'access-token',
      expiresAt: Date.now() + 3_600_000,
      user: { email: 'user@example.com', id: 'user_1' },
    })

    const session = await accounts.session.get({
      reauthorize: async () => {
        await accounts.test.commit(authorized)
        return authorized
      },
    })

    expect({ email: session?.user.email, statuses }).toMatchInlineSnapshot(`
      {
        "email": "user@example.com",
        "statuses": [
          "pending > signedIn",
        ],
      }
    `)
  })

  test('holds `pending` with no `signedOut` flash when `authorize` follows `status.subscribe` in the same turn', async () => {
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'cli:acme-deploy',
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    const statuses: string[] = []
    accounts.session.status.subscribe((status, previous) =>
      statuses.push(`${previous.status} > ${status.status}`),
    )

    const error = await accounts.authorize().then(
      () => undefined,
      (error: Accounts.RequestError) => error.reason,
    )

    expect({ error, statuses }).toMatchInlineSnapshot(`
      {
        "error": "rejected",
        "statuses": [
          "pending > signedOut",
        ],
      }
    `)
  })
})

describe('session.refresh', () => {
  test('ends the session, and revokes the refreshed token once, when another process signs out between the last read of the refresh and its save', async () => {
    const memory = Store.memory()
    // Another process on the store sends no message to this one, so no instance connects.
    const shared: Store.Store = { ...memory, connect: undefined }
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const requests: string[] = []
    const options = {
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        const { pathname } = new URL(String(input))
        const body = new URLSearchParams(String(init?.body))
        requests.push(
          `${pathname} ${body.get('refresh_token') ?? body.get('token')}`,
        )
        return Promise.resolve(
          pathname === '/oauth2/revoke'
            ? new Response(null)
            : Response.json({
                access_token: 'refreshed',
                expires_in: 3600,
                refresh_token: 'refresh-refreshed',
                token_type: 'Bearer',
              }),
        )
      }) as typeof fetch,
      url: 'http://127.0.0.1:9',
    } as const
    await shared.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 3_600_000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const other = Accounts.create({ ...options, store: shared })
    await other.session.get()
    // The sign-out empties the store right after the refresh read it for its save, and then waits for
    // the lock that the refresh holds.
    let signOut: Promise<void> | undefined
    const accounts = Accounts.create({
      ...options,
      store: {
        ...shared,
        async getItem(key) {
          const value = await shared.getItem(key)
          if (key !== name || signOut || requests.length === 0) return value
          signOut = other.signOut()
          await expect
            .poll(async () => {
              const saved = (await shared.getItem(name)) as {
                state: { session?: unknown }
              }
              return saved.state.session
            })
            .toBeUndefined()
          return value
        },
      },
    })
    await accounts.session.get()

    const refreshed = await accounts.session.refresh()
    await signOut

    expect({
      refreshed: refreshed?.refreshToken,
      requests,
      status: accounts.session.status.get().status,
    }).toMatchInlineSnapshot(`
      {
        "refreshed": undefined,
        "requests": [
          "/oauth2/token refresh-token",
          "/oauth2/revoke refresh-refreshed",
        ],
        "status": "signedOut",
      }
    `)
  })

  test.each([
    { signedIn: 'another user', store: 'file' },
    { signedIn: 'another user', store: 'memory' },
    { signedIn: 'the same user', store: 'file' },
  ] as const)(
    "keeps a device sign-in of $signedIn that another process saves on one $store store between the refresh's last read and its save, and revokes the refreshed token",
    async ({ signedIn, store: kind }) => {
      const directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'accounts-'))
      onTestFinished(() =>
        Fs.rmSync(directory, { force: true, recursive: true }),
      )
      const memory = Store.memory()
      // Another process on the store sends no message to this one, so no instance connects.
      const open = (): Store.Store => ({
        ...(kind === 'file'
          ? Store.file(Path.join(directory, 'store.json'))
          : memory),
        connect: undefined,
      })
      const name =
        'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
      const user = { email: 'user@example.com', id: 'user_1' }
      const next =
        signedIn === 'the same user'
          ? user
          : { email: 'another@example.com', id: 'user_2' }
      const claims = Base64.fromString(
        JSON.stringify({
          aud: 'https://app.example.com',
          email: next.email,
          email_verified: true,
          exp: Math.floor(Date.now() / 1000) + 3600,
          iss: 'http://127.0.0.1:9',
          sub: next.id,
        }),
        { pad: false, url: true },
      )
      const requests: string[] = []
      const options = {
        account: false,
        chain: 42431,
        clientId: 'https://app.example.com',
        fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
          const { pathname } = new URL(String(input))
          const body = new URLSearchParams(String(init?.body))
          const token = body.get('refresh_token') ?? body.get('token')
          requests.push([pathname, token].filter(Boolean).join(' '))
          if (pathname === '/device/code')
            return Promise.resolve(
              Response.json({
                device_code: 'device-code',
                expires_in: 600,
                interval: 0.01,
                user_code: 'BCDF-GHJK',
                verification_uri: 'http://127.0.0.1:9/device',
                verification_uri_complete:
                  'http://127.0.0.1:9/device?code=BCDF-GHJK',
              }),
            )
          if (pathname === '/oauth2/revoke')
            return Promise.resolve(new Response(null))
          return Promise.resolve(
            Response.json({
              access_token: token ? 'refreshed' : 'signed-in',
              expires_in: 3600,
              ...(token ? {} : { id_token: `e30.${claims}.e30` }),
              refresh_token: token ? 'refresh-refreshed' : 'refresh-signed-in',
              token_type: 'Bearer',
            }),
          )
        }) as typeof fetch,
        url: 'http://127.0.0.1:9',
      } as const
      const other = Accounts.create({
        ...options,
        plugins: [device({ onCode() {} })],
        store: open(),
      })
      const store = open()
      await store.setItem(name, {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() + 3_600_000,
            refreshToken: 'refresh-token',
            user,
          }),
        },
        version: 0,
      })
      // The sign-in lands right after the refresh read the store for its save, as on a slow disk.
      let signIn: Promise<unknown> | undefined
      const signIns: (string | undefined)[] = []
      const accounts = Accounts.create({
        ...options,
        plugins: [
          Plugin.from({
            hooks: {
              afterSignIn(_, session) {
                signIns.push(session.user?.id)
              },
            },
            id: 'probe',
          }),
        ],
        store: {
          ...store,
          async getItem(key) {
            const value = await store.getItem(key)
            if (key !== name || signIn || requests.length === 0) return value
            signIn = other.device.signIn()
            await signIn
            return value
          },
        },
      })
      await accounts.session.get()

      const refreshed = await accounts.session.refresh()
      const restored = await Accounts.create({
        ...options,
        store: open(),
      }).session.get()
      expect({
        other: other.session.status.get().session?.refreshToken,
        refreshed: refreshed?.refreshToken,
        restored: restored?.refreshToken,
      }).toMatchInlineSnapshot(`
        {
          "other": "refresh-signed-in",
          "refreshed": "refresh-signed-in",
          "restored": "refresh-signed-in",
        }
      `)
      // The adopted sign-in of another user runs the plugins' hooks, as at a reload.
      await expect
        .poll(() => signIns)
        .toEqual(signedIn === 'another user' ? ['user_2'] : [])
      await expect.poll(() => requests.length).toBe(4)
      expect(requests).toMatchInlineSnapshot(`
        [
          "/oauth2/token refresh-token",
          "/device/code",
          "/oauth2/token",
          "/oauth2/revoke refresh-refreshed",
        ]
      `)
    },
  )

  test("refreshes the tokens on the `expo` preset's store in React Native, whose `crypto` holds only `getRandomValues`", async () => {
    // The program runs in a new `node:vm` realm with the globals of React Native. Its `crypto` is
    // the one that `react-native-get-random-values` installs, with `getRandomValues` only.
    const output = await Esbuild.build({
      bundle: true,
      format: 'iife',
      globalName: 'program',
      logLevel: 'silent',
      // Metro resolves the `react-native` condition, then the browser form of each package.
      conditions: ['react-native'],
      platform: 'browser',
      stdin: {
        contents: [
          "import * as Accounts from './Accounts.ts'",
          "import * as DeviceStore from './internal/DeviceStore.ts'",
          "import * as Session from './Session.ts'",
          'export async function run() {',
          '  const values = new Map()',
          '  const store = DeviceStore.create({',
          '    deleteItemAsync: async (key) => void values.delete(key),',
          '    getItemAsync: async (key) => values.get(key) ?? null,',
          '    setItemAsync: async (key, value) => void values.set(key, value),',
          '  })',
          '  const requests = []',
          '  const accounts = Accounts.create({',
          '    chain: 1337,',
          "    clientId: 'https://app.example.com',",
          '    async fetch(input, init) {',
          "      requests.push(new URL(String(input)).pathname + ' ' + new URLSearchParams(String(init?.body)).get('refresh_token'))",
          "      return Response.json({ access_token: 'access-token-1', expires_in: 3600, refresh_token: 'refresh-token-1', token_type: 'Bearer' })",
          '    },',
          '    store,',
          "    url: 'http://127.0.0.1:9',",
          '  })',
          '  await store.setItem(\'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]\', {',
          "    state: { session: Session.from({ accessToken: 'access-token', expiresAt: Date.now() + 3600000, refreshToken: 'refresh-token', user: { email: 'user@example.com', id: 'user_1' } }) },",
          '    version: 0,',
          '  })',
          '  await accounts.session.get()',
          '  const result = await accounts.session.refresh().then(',
          '    (session) => session?.refreshToken,',
          "    (error) => error.name + ': ' + error.message,",
          '  )',
          '  return JSON.stringify({ requests, result })',
          '}',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })

    const result = await Vm.runInNewContext(
      `${output.outputFiles[0]!.text};program.run()`,
      {
        AbortController,
        clearTimeout,
        crypto: { getRandomValues: crypto.getRandomValues.bind(crypto) },
        Headers,
        queueMicrotask,
        Request,
        Response,
        setTimeout,
        TextDecoder,
        TextEncoder,
        URL,
        URLSearchParams,
      },
    )

    expect(JSON.parse(result)).toMatchInlineSnapshot(`
      {
        "requests": [
          "/oauth2/token refresh-token",
        ],
        "result": "refresh-token-1",
      }
    `)
  }, 20_000)

  test('runs each `session.onSignOut` listener and sends the revocation, when an earlier listener throws', async () => {
    const store = Store.memory()
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]',
      {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() + 3_600_000,
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const events: string[] = []
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      fetch(input) {
        events.push(new URL(String(input)).pathname)
        return Promise.resolve(new Response(null))
      },
      plugins: [
        Plugin.from({
          actions(context) {
            context.session.onSignOut(() => {
              events.push('first')
              throw new Error('The listener failed.')
            })
            context.session.onSignOut(() => void events.push('second'))
            return {}
          },
          id: 'probe',
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()

    await accounts.signOut()

    expect(events).toMatchInlineSnapshot(`
      [
        "first",
        "second",
        "/oauth2/revoke",
      ]
    `)
  })

  test("runs `afterSignOut` in an instance whose refresh another instance's sign-out overtakes, and returns no session", async () => {
    const store = Store.memory()
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]',
      {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() + 3_600_000,
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const events: string[] = []
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    const create = (label: string) =>
      Accounts.create({
        chain: 1337,
        clientId: 'https://app.example.com',
        async fetch(input) {
          const { pathname } = new URL(String(input))
          events.push(`${label} ${pathname}`)
          if (pathname !== '/oauth2/token') return new Response(null)
          await held
          return Response.json({
            access_token: 'access-token-1',
            expires_in: 3600,
            refresh_token: 'refresh-token-1',
            token_type: 'Bearer',
          })
        },
        plugins: [
          Plugin.from({
            hooks: {
              afterSignOut: () => void events.push(`${label} afterSignOut`),
            },
            id: 'probe',
          }),
        ],
        store,
        url: 'http://127.0.0.1:9',
      })
    const first = create('first')
    const second = create('second')
    await Promise.all([first.session.get(), second.session.get()])

    // The second instance's token request waits until the first instance signs out.
    const refreshing = second.session.refresh()
    await expect.poll(() => events).toContain('second /oauth2/token')
    const signingOut = first.signOut()
    await expect.poll(() => first.session.status.get().status).toBe('signedOut')
    release()
    const [session] = await Promise.all([refreshing, signingOut])
    await expect.poll(() => events.includes('second afterSignOut')).toBe(true)

    expect({
      events: events.toSorted(),
      session,
      status: second.session.status.get().status,
    }).toMatchInlineSnapshot(`
      {
        "events": [
          "first afterSignOut",
          "second /oauth2/revoke",
          "second /oauth2/token",
          "second afterSignOut",
        ],
        "session": undefined,
        "status": "signedOut",
      }
    `)
  })

  test('throws RequestError with status 0 when no attempt receives a response', async () => {
    const store = Store.memory()
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      store,
      url: 'http://127.0.0.1:9',
    })
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]',
      {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    await accounts.session.get()

    // Nothing listens at the URL, so each attempt rejects with a network error.
    const error = await accounts.session
      .refresh()
      .catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(
      `[Accounts.RequestError: The refresh received no response. Check the connection, and refresh again.]`,
    )
    expect((error as Accounts.RequestError).status).toMatchInlineSnapshot(`0`)
  }, 20_000)

  test('sends the first attempt after a slow client assertion, and retries it within the replay window of its fetch', async () => {
    const store = Store.memory()
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]',
      {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() + 3_600_000,
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const requests: string[] = []
    let assertions = 0
    const accounts = Accounts.create({
      chain: 1337,
      // The first assertion takes 20 seconds, longer than an attempt's deadline and the replay window.
      async clientAssertion() {
        assertions += 1
        if (assertions === 1)
          await new Promise((resolve) => setTimeout(resolve, 20_000))
        return 'client-assertion'
      },
      clientId: 'https://app.example.com',
      fetch(input) {
        const { pathname } = new URL(String(input))
        requests.push(pathname)
        // The first attempt meets a network error, and the retry receives the tokens.
        if (requests.length === 1)
          return Promise.reject(new TypeError('fetch failed'))
        return Promise.resolve(
          Response.json({
            access_token: 'access-token-1',
            expires_in: 3600,
            refresh_token: 'refresh-token-1',
            token_type: 'Bearer',
          }),
        )
      },
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()

    const session = await accounts.session.refresh()

    expect({ refreshToken: session?.refreshToken, requests })
      .toMatchInlineSnapshot(`
        {
          "refreshToken": "refresh-token-1",
          "requests": [
            "/oauth2/token",
            "/oauth2/token",
          ],
        }
      `)
  }, 40_000)

  test('reads the session and the rotations once, in one round, before the request of a new instance', async () => {
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]'
    const memory = Store.memory()
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 3_600_000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    // Each read settles in a later task, as in a database, so the reads that start together share a
    // round.
    const rounds: string[][] = []
    let open = 0
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      fetch() {
        rounds.push(['POST /oauth2/token'])
        return Promise.resolve(
          Response.json({
            access_token: 'access-token-1',
            expires_in: 3600,
            refresh_token: 'refresh-token-1',
            token_type: 'Bearer',
          }),
        )
      },
      store: Store.from({
        ...memory,
        async getItem(key) {
          if (open === 0) rounds.push([])
          rounds.at(-1)!.push(key.replace(name, 'session'))
          open += 1
          await new Promise((resolve) => setImmediate(resolve))
          open -= 1
          return await memory.getItem(key)
        },
      }),
      url: 'http://127.0.0.1:9',
    })

    const session = await accounts.session.refresh()

    expect({
      refreshToken: session?.refreshToken,
      rounds: rounds
        .slice(0, rounds.findIndex(([call]) => call?.startsWith('POST')) + 1)
        .map((calls) => calls.toSorted()),
    }).toMatchInlineSnapshot(`
      {
        "refreshToken": "refresh-token-1",
        "rounds": [
          [
            "session",
            "session:chain",
            "session:rotated",
          ],
          [
            "POST /oauth2/token",
          ],
        ],
      }
    `)
  })

  test('sends no retry whose slow client assertion ends past the replay window of the first fetch', async () => {
    const store = Store.memory()
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]',
      {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() + 3_600_000,
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const requests: string[] = []
    let firstSentAt: number | undefined
    const accounts = Accounts.create({
      chain: 1337,
      // The retry's assertion ends 20.5 seconds after the first fetch, past the replay window.
      async clientAssertion() {
        const sentAt = firstSentAt
        if (sentAt !== undefined)
          await new Promise((resolve) =>
            setTimeout(resolve, sentAt + 20_500 - Date.now()),
          )
        return 'client-assertion'
      },
      clientId: 'https://app.example.com',
      fetch(input) {
        firstSentAt ??= Date.now()
        requests.push(new URL(String(input)).pathname)
        return Promise.reject(new TypeError('fetch failed'))
      },
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()

    const error = await accounts.session
      .refresh()
      .catch((error: unknown) => error)

    expect({
      error,
      requests,
      status: (error as Accounts.RequestError).status,
    }).toMatchInlineSnapshot(`
      {
        "error": [Accounts.RequestError: The refresh received no response. Check the connection, and refresh again.],
        "requests": [
          "/oauth2/token",
        ],
        "status": 0,
      }
    `)
  }, 40_000)

  test('keeps the session when the replay window blocks the resend of a refusal after an unanswered attempt', async () => {
    const store = Store.memory()
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]',
      {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() + 3_600_000,
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const requests: string[] = []
    let firstSentAt: number | undefined
    const accounts = Accounts.create({
      chain: 1337,
      // The second assertion ends 19.5 seconds after the first fetch, so its refusal leaves the resend
      // past the replay window.
      async clientAssertion() {
        const sentAt = firstSentAt
        if (sentAt !== undefined && requests.length === 1)
          await new Promise((resolve) =>
            setTimeout(resolve, sentAt + 19_500 - Date.now()),
          )
        return 'client-assertion'
      },
      clientId: 'https://app.example.com',
      fetch(input) {
        firstSentAt ??= Date.now()
        requests.push(new URL(String(input)).pathname)
        // The first attempt receives no answer, and Tempo ID refuses the second while it rotates.
        if (requests.length === 1)
          return Promise.reject(new TypeError('fetch failed'))
        return Promise.resolve(
          Response.json(
            {
              error: 'invalid_grant',
              error_description: 'invalid refresh token',
            },
            { status: 400 },
          ),
        )
      },
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()

    const error = await accounts.session
      .refresh()
      .catch((error: unknown) => error)

    expect({
      error,
      requests,
      session: (await accounts.session.get())?.refreshToken,
      status: (error as Accounts.RequestError).status,
    }).toMatchInlineSnapshot(`
      {
        "error": [Accounts.RequestError: The refresh received no response. Check the connection, and refresh again.],
        "requests": [
          "/oauth2/token",
          "/oauth2/token",
        ],
        "session": "refresh-token",
        "status": 0,
      }
    `)
  }, 40_000)

  test('keeps the session when the replay window ends the retries of an unanswered attempt after a refusal', async () => {
    const store = Store.memory()
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]',
      {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() + 3_600_000,
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const requests: string[] = []
    let firstSentAt: number | undefined
    const accounts = Accounts.create({
      chain: 1337,
      clientAssertion: () => Promise.resolve('client-assertion'),
      clientId: 'https://app.example.com',
      async fetch(input) {
        firstSentAt ??= Date.now()
        requests.push(new URL(String(input)).pathname)
        // Tempo ID refuses the second attempt while it rotates.
        if (requests.length === 2)
          return Response.json(
            {
              error: 'invalid_grant',
              error_description: 'invalid refresh token',
            },
            { status: 400 },
          )
        // The third attempt fails 15 seconds after the first fetch, so its retry passes the replay
        // window.
        if (requests.length === 3)
          await new Promise((resolve) =>
            setTimeout(resolve, firstSentAt! + 15_000 - Date.now()),
          )
        throw new TypeError('fetch failed')
      },
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()

    const error = await accounts.session
      .refresh()
      .catch((error: unknown) => error)

    expect({
      error,
      requests,
      session: (await accounts.session.get())?.refreshToken,
      status: (error as Accounts.RequestError).status,
    }).toMatchInlineSnapshot(`
      {
        "error": [Accounts.RequestError: The refresh received no response. Check the connection, and refresh again.],
        "requests": [
          "/oauth2/token",
          "/oauth2/token",
          "/oauth2/token",
        ],
        "session": "refresh-token",
        "status": 0,
      }
    `)
  }, 40_000)

  test('refreshes under the Web Lock alone when the lock of a shared store rejects before the run', async () => {
    const memory = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]'
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 3_600_000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const requests: string[] = []
    // A shared store whose server refuses writes, such as a Redis replica, rejects each `lock`.
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      fetch(input, init) {
        const token = new URLSearchParams(String(init?.body)).get(
          'refresh_token',
        )
        requests.push(`${new URL(String(input)).pathname} ${token}`)
        return Promise.resolve(
          Response.json({
            access_token: 'access-token-1',
            expires_in: 3600,
            refresh_token: 'refresh-token-1',
            token_type: 'Bearer',
          }),
        )
      },
      store: Store.from({
        getItem: (key) => memory.getItem(key),
        lock: () => Promise.reject(new Error('SET failed with READONLY.')),
        removeItem: (key) => memory.removeItem(key),
        setItem: (key, value) => memory.setItem(key, value),
      }),
      url: 'http://127.0.0.1:9',
    })

    await accounts.session.get()
    const session = await accounts.session.refresh()

    expect({ refreshToken: session?.refreshToken, requests })
      .toMatchInlineSnapshot(`
        {
          "refreshToken": "refresh-token-1",
          "requests": [
            "/oauth2/token refresh-token",
          ],
        }
      `)
  })

  test('ends the session at the first refusal of a refresh token that an earlier launch sent without an answer, and sends it twice only within a minute of that send', async () => {
    // Tempo ID refuses the refresh token, such as after a revocation while the app was closed.
    const requests: string[] = []
    const server = Http.createServer((request, response) => {
      request.resume()
      requests.push(request.url!)
      response.writeHead(400, { 'content-type': 'application/json' })
      response.end('{"error":"invalid_grant"}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const url = `http://127.0.0.1:${port}`
    /** Refreshes in a launch whose store holds an unanswered refresh of `age` milliseconds ago. */
    const relaunch = async (age: number) => {
      requests.length = 0
      const values = new Map<string, string>()
      const store = DeviceStore.create({
        deleteItemAsync(key) {
          values.delete(key)
          return Promise.resolve()
        },
        getItemAsync: (key) => Promise.resolve(values.get(key) ?? null),
        setItemAsync(key, value) {
          values.set(key, value)
          return Promise.resolve()
        },
      })
      const name = `tempo-id:session:["${url}","https://app.example.com",1337]`
      await Promise.all([
        store.setItem(name, {
          state: {
            session: Session.from({
              accessToken: 'access-token',
              expiresAt: Date.now() - 1_000,
              refreshToken: 'refresh-token',
              user: { email: 'user@example.com', id: 'user_1' },
            }),
          },
          version: 0,
        }),
        store.setItem(`${name}:rotated`, [
          {
            at: Date.now() - age,
            from: Hash.sha256(Bytes.fromString('refresh-token'), {
              as: 'Hex',
            }),
            id: 'launch-1',
            sentAt: Date.now() - age,
          },
        ]),
      ])
      const accounts = Accounts.create({
        chain: 1337,
        clientId: 'https://app.example.com',
        store,
        url,
      })
      const error = await accounts.session
        .refresh()
        .catch((error: unknown) => error)
      return {
        code: (error as Accounts.RequestError).code,
        requests: requests.length,
        status: accounts.session.status.get().status,
      }
    }

    const hours = await relaunch(3_600_000)
    const seconds = await relaunch(5_000)
    server.close()

    expect({ hours, seconds }).toMatchInlineSnapshot(`
      {
        "hours": {
          "code": "invalid_grant",
          "requests": 1,
          "status": "signedOut",
        },
        "seconds": {
          "code": "invalid_grant",
          "requests": 2,
          "status": "signedOut",
        },
      }
    `)
  })

  test("sends a refused refresh token twice after an earlier launch's unanswered send when the store's lock rejects", async () => {
    // The program runs without Web Locks, as in React Native, so only the store's lock serializes the
    // refreshes. The store holds a send of an hour ago without an answer.
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import * as Accounts from './Accounts.ts'",
          "import * as Session from './Session.ts'",
          "import * as Store from './Store.ts'",
          "import { Bytes, Hash } from 'ox'",
          'const relaunch = async (lock) => {',
          '  const requests = []',
          '  const memory = Store.memory()',
          '  const store = Store.from({ ...memory, ...(lock ? { lock } : {}) })',
          '  const accounts = Accounts.create({',
          '    chain: 1337,',
          "    clientId: 'https://app.example.com',",
          '    async fetch(input) {',
          '      requests.push(new URL(String(input)).pathname)',
          "      return Response.json({ error: 'invalid_grant' }, { status: 400 })",
          '    },',
          '    store,',
          "    url: 'http://127.0.0.1:9',",
          '  })',
          '  const name = \'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]\'',
          "  const from = Hash.sha256(Bytes.fromString('refresh-token'), { as: 'Hex' })",
          '  const at = Date.now() - 3600000',
          "  await store.setItem(name + ':rotated', [{ at, from, id: 'launch-1', sentAt: at }])",
          '  await store.setItem(name, {',
          "    state: { session: Session.from({ accessToken: 'access-token', expiresAt: Date.now() - 1000, refreshToken: 'refresh-token', user: { email: 'user@example.com', id: 'user_1' } }) },",
          '    version: 0,',
          '  })',
          '  await accounts.session.refresh().catch(() => undefined)',
          '  return requests',
          '}',
          'const held = await relaunch()',
          "const rejected = await relaunch(() => Promise.reject(new Error('The lock is busy.')))",
          'console.log(JSON.stringify({ held, rejected }))',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })

    const result = ChildProcess.spawnSync(
      process.execPath,
      ['--input-type=module', '--no-experimental-global-navigator'],
      { encoding: 'utf8', input: output.outputFiles[0]!.text },
    )

    expect(result.stderr).toMatchInlineSnapshot(`""`)
    expect(JSON.parse(result.stdout)).toMatchInlineSnapshot(`
      {
        "held": [
          "/oauth2/token",
        ],
        "rejected": [
          "/oauth2/token",
          "/oauth2/token",
        ],
      }
    `)
  }, 20_000)

  test('sends one refresh for two instances on `Store.memory` in a runtime without Web Locks, such as React Native', async () => {
    // The program runs in Node without `navigator`, so no Web Lock serializes the refreshes, as in
    // React Native. `fetch` records each request, and answers the refresh with new tokens.
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import * as Accounts from './Accounts.ts'",
          "import * as Session from './Session.ts'",
          "import * as Store from './Store.ts'",
          'const requests = []',
          'const store = Store.memory()',
          'const create = () => Accounts.create({',
          '  chain: 1337,',
          "  clientId: 'https://app.example.com',",
          '  async fetch(input, init) {',
          "    const token = new URLSearchParams(String(init?.body)).get('refresh_token')",
          '    requests.push(new URL(String(input)).pathname + " " + token)',
          "    return Response.json({ access_token: 'access-token-1', expires_in: 3600, refresh_token: 'refresh-token-1', token_type: 'Bearer' })",
          '  },',
          '  store,',
          "  url: 'http://127.0.0.1:9',",
          '})',
          'await store.setItem(\'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]\', {',
          "  state: { session: Session.from({ accessToken: 'access-token', expiresAt: Date.now() + 3600000, refreshToken: 'refresh-token', user: { email: 'user@example.com', id: 'user_1' } }) },",
          '  version: 0,',
          '})',
          'const instances = [create(), create()]',
          'await Promise.all(instances.map((accounts) => accounts.session.get()))',
          'const sessions = await Promise.all(instances.map((accounts) => accounts.session.refresh()))',
          'console.log(JSON.stringify({ refreshTokens: sessions.map((session) => session?.refreshToken), requests }))',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })

    const result = ChildProcess.spawnSync(
      process.execPath,
      ['--input-type=module', '--no-experimental-global-navigator'],
      { encoding: 'utf8', input: output.outputFiles[0]!.text },
    )

    expect(JSON.parse(result.stdout)).toMatchInlineSnapshot(`
      {
        "refreshTokens": [
          "refresh-token-1",
          "refresh-token-1",
        ],
        "requests": [
          "/oauth2/token refresh-token",
        ],
      }
    `)
  }, 20_000)

  test('revokes the refresh token at a sign-out that overtakes a refresh in an offline browser', async () => {
    const requests: string[] = []
    const server = Http.createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        const body = new URLSearchParams(Buffer.concat(chunks).toString())
        requests.push(`${request.url} ${body.get('token')}`)
        response.end()
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    // The program runs in a process whose `navigator` reports no connection. Another context saved
    // refreshed tokens, so the refresh reads the rotations twice. The sign-out runs at the second read.
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import * as Accounts from './Accounts.ts'",
          "import * as Session from './Session.ts'",
          "import * as Store from './Store.ts'",
          "import { Bytes, Hash } from 'ox'",
          "Object.defineProperty(navigator, 'onLine', { value: false })",
          `const url = ${JSON.stringify(url)}`,
          "const name = 'tempo-id:session:' + JSON.stringify([url, 'https://app.example.com', 1337])",
          'const memory = Store.memory()',
          'const save = (token, expiresAt) => memory.setItem(name, {',
          "  state: { session: Session.from({ accessToken: 'access-' + token, expiresAt, refreshToken: token, user: { email: 'user@example.com', id: 'user_1' } }) },",
          '  version: 0,',
          '})',
          'let reads',
          'let signingOut',
          'const store = Store.from({',
          '  ...memory,',
          '  async getItem(key) {',
          "    if (key === name + ':rotated' && reads !== undefined && ++reads === 2) {",
          '      signingOut = accounts.signOut()',
          "      while (accounts.session.status.get().status !== 'signedOut') await new Promise((resolve) => setImmediate(resolve))",
          '    }',
          '    return await memory.getItem(key)',
          '  },',
          '})',
          "const accounts = Accounts.create({ chain: 1337, clientId: 'https://app.example.com', store, url })",
          "await save('refresh-token', Date.now() + 1000)",
          'await accounts.session.get()',
          "await save('refresh-token-1', Date.now() + 2000)",
          "await memory.setItem(name + ':rotated', [{ at: Date.now(), from: Hash.sha256(Bytes.fromString('refresh-token'), { as: 'Hex' }), to: 'refresh-token-1' }])",
          'reads = 0',
          "const refreshed = await accounts.session.refresh().then(() => 'refreshed', (error) => error.name)",
          'await signingOut',
          'console.log(JSON.stringify({ reads: reads >= 2, refreshed }))',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })

    const child = ChildProcess.spawn(process.execPath, ['--input-type=module'])
    const lines: string[] = []
    child.stdout.on('data', (chunk: Buffer) => lines.push(chunk.toString()))
    child.stderr.on('data', (chunk: Buffer) => lines.push(chunk.toString()))
    const closed = new Promise((resolve) => child.on('close', resolve))
    child.stdin.end(output.outputFiles[0]!.text)
    await closed
    server.close()

    expect({ output: lines.join(''), requests }).toMatchInlineSnapshot(`
      {
        "output": "{"reads":true,"refreshed":"Accounts.SupersededError"}
      ",
        "requests": [
          "/oauth2/revoke refresh-token-1",
        ],
      }
    `)
  }, 20_000)

  test('keeps the retries of two instances on one store that refresh one token during an outage within the replay window of its first send', async () => {
    // Each send of the refresh token, in milliseconds since the epoch. The API answers none, as
    // during an outage, after 100 milliseconds.
    const sends: number[] = []
    const server = Http.createServer((request, response) => {
      request.resume()
      sends.push(Date.now())
      setTimeout(() => {
        response.writeHead(503, { 'content-type': 'application/json' })
        response.end('{"error":"temporarily_unavailable"}')
      }, 100)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const url = `http://127.0.0.1:${port}`
    const store = Store.memory()
    await store.setItem(
      `tempo-id:session:["${url}","https://tabs.example.com",1337]`,
      {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() - 1_000,
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const create = () =>
      Accounts.create({
        chain: 1337,
        clientId: 'https://tabs.example.com',
        store,
        url,
      })
    const instances = [create(), create()]

    // Both instances, such as two tabs, need the access token at once.
    const errors = await Promise.all(
      instances.map((accounts) =>
        accounts.session
          .accessToken()
          .catch((error: Accounts.RequestError) => error.code),
      ),
    ).finally(() => server.close())

    expect({
      errors,
      sends: sends.length,
      withinWindow: sends.every((at) => at - sends[0]! <= 20_000),
    }).toMatchInlineSnapshot(`
      {
        "errors": [
          "temporarily_unavailable",
          "temporarily_unavailable",
        ],
        "sends": 7,
        "withinWindow": true,
      }
    `)
  }, 30_000)

  test('refreshes with the refresh token of the recorded rotation when the app stopped before the save of its session', async () => {
    // Each refresh token rotates once. A rotated one is refused, as after its reuse interval.
    const requests: string[] = []
    let live = 0
    const server = Http.createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        const body = new URLSearchParams(Buffer.concat(chunks).toString())
        const token = body.get('refresh_token') ?? body.get('token')
        requests.push(`${request.url} ${token}`)
        const granted = token === `refresh-token-${live}`
        if (granted) live += 1
        response.writeHead(granted ? 200 : 400, {
          'content-type': 'application/json',
        })
        response.end(
          JSON.stringify(
            granted
              ? {
                  access_token: `access-token-${live}`,
                  expires_in: 3600,
                  refresh_token: `refresh-token-${live}`,
                  token_type: 'Bearer',
                }
              : { error: 'invalid_grant' },
          ),
        )
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const url = `http://127.0.0.1:${port}`
    // The secure store of the device, which outlives each launch of the app.
    const values = new Map<string, string>()
    /** Returns an instance of a new launch. With `stops`, no write of a refreshed session lands. */
    const launch = (options: { stops?: boolean } = {}) =>
      Accounts.create({
        chain: 1337,
        clientId: 'https://app.example.com',
        store: DeviceStore.create({
          deleteItemAsync(key) {
            values.delete(key)
            return Promise.resolve()
          },
          getItemAsync: (key) => Promise.resolve(values.get(key) ?? null),
          setItemAsync(key, value) {
            if (!options.stops || !value.includes('"access-token-1"'))
              values.set(key, value)
            return Promise.resolve()
          },
        }),
        url,
      })
    const stopped = launch({ stops: true })
    await stopped.config.store!.setItem(
      `tempo-id:session:["${url}","https://app.example.com",1337]`,
      {
        state: {
          session: Session.from({
            accessToken: 'access-token-0',
            expiresAt: Date.now() - 1_000,
            refreshToken: 'refresh-token-0',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )

    await stopped.session.refresh()
    const accounts = launch()
    const restored = await accounts.session.get()
    const refreshed = await accounts.session
      .refresh()
      .finally(() => server.close())
      .catch((error: unknown) => error)
    const relaunched = await launch().session.get()

    expect({
      refreshed:
        refreshed instanceof Error
          ? refreshed.message
          : (refreshed as Session.Session | undefined)?.accessToken,
      relaunched: relaunched?.refreshToken,
      requests,
      restored: restored?.accessToken,
      status: accounts.session.status.get().status,
    }).toMatchInlineSnapshot(`
      {
        "refreshed": "access-token-2",
        "relaunched": "refresh-token-2",
        "requests": [
          "/oauth2/token refresh-token-0",
          "/oauth2/token refresh-token-1",
        ],
        "restored": "access-token-0",
        "status": "signedIn",
      }
    `)
  })

  test('saves the refreshed session at the next read of the session, after the store refuses its first save, such as the secure store of a locked device', async () => {
    // Each refresh token rotates once. A rotated one is refused, as after its reuse interval.
    const requests: string[] = []
    let live = 0
    // The device locks while Tempo ID answers, so its secure store refuses each write.
    let locked = false
    const server = Http.createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        const body = new URLSearchParams(Buffer.concat(chunks).toString())
        const token = body.get('refresh_token') ?? body.get('token')
        requests.push(`${request.url} ${token}`)
        const granted = token === `refresh-token-${live}`
        if (granted) live += 1
        locked = live === 1
        response.writeHead(granted ? 200 : 400, {
          'content-type': 'application/json',
        })
        response.end(
          JSON.stringify(
            granted
              ? {
                  access_token: `access-token-${live}`,
                  expires_in: 3600,
                  refresh_token: `refresh-token-${live}`,
                  token_type: 'Bearer',
                }
              : { error: 'invalid_grant' },
          ),
        )
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const url = `http://127.0.0.1:${port}`
    const name = `tempo-id:session:["${url}","https://app.example.com",1337]`
    // The secure store of the device, which outlives each launch of the app.
    const values = new Map<string, string>()
    const store = DeviceStore.create({
      deleteItemAsync(key) {
        values.delete(key)
        return Promise.resolve()
      },
      getItemAsync: (key) => Promise.resolve(values.get(key) ?? null),
      setItemAsync(key, value) {
        if (locked)
          return Promise.reject(new Error('User interaction is not allowed.'))
        values.set(key, value)
        return Promise.resolve()
      },
    })
    const launch = () =>
      Accounts.create({
        chain: 1337,
        clientId: 'https://app.example.com',
        store,
        url,
      })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token-0',
          expiresAt: Date.now() - 1_000,
          refreshToken: 'refresh-token-0',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const accounts = launch()
    await accounts.session.get()

    const refused = await accounts.session
      .refresh()
      .catch((error: Error) => error.message)
    // The user unlocks the device, and the app reads the session, such as for a request.
    locked = false
    await accounts.session.accessToken()
    const saved = async () =>
      (
        (await store.getItem(name)) as {
          state: { session?: { refreshToken?: string } }
        }
      ).state.session?.refreshToken
    await expect
      .poll(saved, { timeout: 1_000 })
      .toBe('refresh-token-1')
      .catch(() => undefined)
    const stored = await saved()
    const relaunched = launch()
    const refreshed = await relaunched.session
      .refresh()
      .finally(() => server.close())
      .then(
        (session) => session?.refreshToken,
        (error: Accounts.RequestError) => error.code,
      )

    expect({
      refreshed,
      refused,
      requests,
      status: relaunched.session.status.get().status,
      stored,
    }).toMatchInlineSnapshot(`
      {
        "refreshed": "refresh-token-2",
        "refused": "User interaction is not allowed.",
        "requests": [
          "/oauth2/token refresh-token-0",
          "/oauth2/token refresh-token-1",
        ],
        "status": "signedIn",
        "stored": "refresh-token-1",
      }
    `)
  })

  test('saves the refreshed session once writable, after a read of the session during a save that the store refuses again', async () => {
    const url = 'http://127.0.0.1:9'
    const name = `tempo-id:session:["${url}","https://app.example.com",1337]`
    const values = new Map<string, string>()
    // While set, each write waits for the gate, and fails once it opens.
    let gate: { promise: Promise<void>; reject: () => void } | undefined
    let locked = false
    let writes = 0
    const store = DeviceStore.create({
      deleteItemAsync(key) {
        values.delete(key)
        return Promise.resolve()
      },
      getItemAsync: (key) => Promise.resolve(values.get(key) ?? null),
      setItemAsync(key, value) {
        writes += 1
        if (gate) return gate.promise
        if (locked)
          return Promise.reject(new Error('User interaction is not allowed.'))
        values.set(key, value)
        return Promise.resolve()
      },
    })
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      fetch() {
        locked = true
        return Promise.resolve(
          Response.json({
            access_token: 'access-token-1',
            expires_in: 3600,
            refresh_token: 'refresh-token-1',
            token_type: 'Bearer',
          }),
        )
      },
      store,
      url,
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token-0',
          expiresAt: Date.now() - 1_000,
          refreshToken: 'refresh-token-0',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()
    await accounts.session.refresh().catch(() => undefined)
    const saved = async () =>
      (
        (await store.getItem(name)) as {
          state: { session?: { refreshToken?: string } }
        }
      ).state.session?.refreshToken

    let reject = () => {}
    const promise = new Promise<void>((_, fail) => {
      reject = () => fail(new Error('User interaction is not allowed.'))
    })
    gate = { promise, reject }
    const before = writes
    await accounts.session.accessToken()
    await expect.poll(() => writes).toBeGreaterThan(before)
    // The second read runs while the first save waits for the store, which refuses it.
    await accounts.session.accessToken()
    gate = undefined
    locked = false
    reject()
    const stored = await expect
      .poll(saved, { timeout: 1_000 })
      .toBe('refresh-token-1')
      .then(saved, saved)

    expect(stored).toMatchInlineSnapshot(`"refresh-token-1"`)
  })

  test('saves no refreshed session whose refresh token another context revoked, after the store refuses its first save', async () => {
    const url = 'http://127.0.0.1:9'
    const name = `tempo-id:session:["${url}","https://app.example.com",1337]`
    const values = new Map<string, string>()
    let locked = false
    let reads = 0
    const store = DeviceStore.create({
      deleteItemAsync(key) {
        values.delete(key)
        return Promise.resolve()
      },
      getItemAsync(key) {
        if (key.includes('revoked')) reads += 1
        return Promise.resolve(values.get(key) ?? null)
      },
      setItemAsync(key, value) {
        if (locked)
          return Promise.reject(new Error('User interaction is not allowed.'))
        values.set(key, value)
        return Promise.resolve()
      },
    })
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      fetch() {
        locked = true
        return Promise.resolve(
          Response.json({
            access_token: 'access-token-1',
            expires_in: 3600,
            refresh_token: 'refresh-token-1',
            token_type: 'Bearer',
          }),
        )
      },
      store,
      url,
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token-0',
          expiresAt: Date.now() - 1_000,
          refreshToken: 'refresh-token-0',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()
    await accounts.session.refresh().catch(() => undefined)
    locked = false
    // Another context's sign-out revoked the new refresh token, and failed to empty the record.
    await store.setItem(`${name}:revoked`, [
      Hash.sha256(Bytes.fromString('refresh-token-1'), { as: 'Hex' }),
    ])
    const before = reads

    await accounts.session.accessToken()
    await expect.poll(() => reads).toBeGreaterThan(before)
    // A read during the first save starts the next one, which reads the digests after it ends.
    await accounts.session.accessToken()
    await expect.poll(() => reads).toBeGreaterThan(before + 1)

    expect(
      (
        (await store.getItem(name)) as {
          state: { session?: { refreshToken?: string } }
        }
      ).state.session?.refreshToken,
    ).toMatchInlineSnapshot(`"refresh-token-0"`)
  })

  test("adopts another user's session that lands during the save of a refreshed session that the store refused at first, and runs the sign-in hooks", async () => {
    const url = 'http://127.0.0.1:9'
    const name = `tempo-id:session:["${url}","https://app.example.com",1337]`
    const values = new Map<string, string>()
    // The record of another user's sign-in, which another process saves without the lock.
    const other = new Map<string, string>()
    await DeviceStore.create({
      deleteItemAsync: () => Promise.resolve(),
      getItemAsync: () => Promise.resolve(null),
      setItemAsync(key, value) {
        other.set(key, value)
        return Promise.resolve()
      },
    }).setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token-9',
          expiresAt: Date.now() + 3_600_000,
          refreshToken: 'refresh-token-9',
          user: { email: 'other@example.com', id: 'user_2' },
        }),
      },
      version: 0,
    })
    const [otherKey, otherValue] = [...other][0]!
    let locked = false
    // While set, the next read of the earlier session lands the other user's record after it.
    let lands = false
    const store = DeviceStore.create({
      deleteItemAsync(key) {
        values.delete(key)
        return Promise.resolve()
      },
      getItemAsync(key) {
        const value = values.get(key) ?? null
        if (lands && value?.includes('refresh-token-0')) {
          lands = false
          values.set(otherKey!, otherValue!)
        }
        return Promise.resolve(value)
      },
      setItemAsync(key, value) {
        if (locked)
          return Promise.reject(new Error('User interaction is not allowed.'))
        values.set(key, value)
        return Promise.resolve()
      },
    })
    const signIns: string[] = []
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      fetch() {
        locked = true
        return Promise.resolve(
          Response.json({
            access_token: 'access-token-1',
            expires_in: 3600,
            refresh_token: 'refresh-token-1',
            token_type: 'Bearer',
          }),
        )
      },
      plugins: [
        Plugin.from({
          hooks: {
            afterSignIn(_, session) {
              signIns.push(Session.subject(session))
            },
          },
          id: 'probe',
        }),
      ],
      store,
      url,
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token-0',
          expiresAt: Date.now() - 1_000,
          refreshToken: 'refresh-token-0',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()
    await accounts.session.refresh().catch(() => undefined)
    locked = false
    lands = true
    signIns.length = 0

    await accounts.session.accessToken()
    const subject = await expect
      .poll(() => accounts.session.status.get().session?.user?.id)
      .toBe('user_2')
      .then(
        () => 'user_2',
        () => accounts.session.status.get().session?.user?.id,
      )
    await expect
      .poll(() => signIns.length)
      .toBe(1)
      .catch(() => undefined)

    expect({ signIns, subject }).toMatchInlineSnapshot(`
      {
        "signIns": [
          "user_2",
        ],
        "subject": "user_2",
      }
    `)
  })

  test('saves no refreshed session while the read of the revoked refresh tokens fails, and saves it at a later read', async () => {
    const url = 'http://127.0.0.1:9'
    const name = `tempo-id:session:["${url}","https://app.example.com",1337]`
    const values = new Map<string, string>()
    let locked = false
    let failing = false
    let reads = 0
    const store = DeviceStore.create({
      deleteItemAsync(key) {
        values.delete(key)
        return Promise.resolve()
      },
      getItemAsync(key) {
        if (key.includes('revoked')) {
          reads += 1
          if (failing)
            return Promise.reject(new Error('User interaction is not allowed.'))
        }
        return Promise.resolve(values.get(key) ?? null)
      },
      setItemAsync(key, value) {
        if (locked)
          return Promise.reject(new Error('User interaction is not allowed.'))
        values.set(key, value)
        return Promise.resolve()
      },
    })
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      fetch() {
        locked = true
        return Promise.resolve(
          Response.json({
            access_token: 'access-token-1',
            expires_in: 3600,
            refresh_token: 'refresh-token-1',
            token_type: 'Bearer',
          }),
        )
      },
      store,
      url,
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token-0',
          expiresAt: Date.now() - 1_000,
          refreshToken: 'refresh-token-0',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()
    await accounts.session.refresh().catch(() => undefined)
    locked = false
    failing = true
    const saved = async () =>
      (
        (await store.getItem(name)) as {
          state: { session?: { refreshToken?: string } }
        }
      ).state.session?.refreshToken
    const before = reads

    await accounts.session.accessToken()
    await expect.poll(() => reads).toBeGreaterThan(before)
    // A read during the first save starts the next one, which reads the digests after it ends.
    await accounts.session.accessToken()
    await expect.poll(() => reads).toBeGreaterThan(before + 1)
    const kept = await saved()
    failing = false
    await accounts.session.accessToken()
    const later = await expect
      .poll(saved, { timeout: 1_000 })
      .toBe('refresh-token-1')
      .then(saved, saved)

    expect({ kept, later }).toMatchInlineSnapshot(`
      {
        "kept": "refresh-token-0",
        "later": "refresh-token-1",
      }
    `)
  })

  test("sends the refresh token again at a page's load, and saves the tokens, when an earlier page left before the answer of its refresh", async () => {
    // Tempo ID rotated the token of the earlier page, and returns the same tokens for 30 seconds.
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import { Bytes, Hash } from 'ox'",
          "import * as Accounts from './Accounts.ts'",
          "import * as Session from './Session.ts'",
          "import * as Store from './Store.ts'",
          "globalThis.document = { cookie: '' }",
          'const name = \'tempo-id:session:["http://127.0.0.1:9","tempo-wallet",1337]\'',
          // Loads a page whose store holds a send of `age` milliseconds ago without an answer.
          'async function load(age) {',
          '  const store = Store.memory()',
          "  await store.setItem(name, { state: { session: Session.from({ accessToken: 'access-token-0', expiresAt: Date.now() + 3600000, refreshToken: 'refresh-token-0', user: { email: 'user@example.com', id: 'user_1' } }) }, version: 0 })",
          "  const from = Hash.sha256(Bytes.fromString('refresh-token-0'), { as: 'Hex' })",
          "  if (age !== undefined) await store.setItem(name + ':rotated', [{ at: Date.now() - age, from, id: 'page-1', sentAt: Date.now() - age }])",
          '  const requests = []',
          '  const accounts = Accounts.create({',
          '    chain: 1337,',
          "    clientId: 'tempo-wallet',",
          '    fetch: async (input, init) => {',
          "      requests.push(new URL(String(input)).pathname + ' ' + new URLSearchParams(String(init.body)).get('refresh_token'))",
          "      return Response.json({ access_token: 'access-token-1', expires_in: 3600, refresh_token: 'refresh-token-1', token_type: 'Bearer' })",
          '    },',
          '    store,',
          "    url: 'http://127.0.0.1:9',",
          '  })',
          '  const refreshed = new Promise((resolve) => {',
          '    accounts.session.status.subscribe((status) => {',
          "      if (status.session?.refreshToken === 'refresh-token-1') resolve()",
          '    })',
          '  })',
          // Only the page's load runs, with no call that sends a token. The bound ends a page that
          // sends nothing.
          '  await accounts.session.get()',
          '  const { promise: bound, resolve } = Promise.withResolvers()',
          "  AbortSignal.timeout(1000).addEventListener('abort', resolve)",
          '  await Promise.race([refreshed, bound])',
          // A refresh in progress holds the lock until its save.
          "  await navigator.locks.request(name + ':exclusive', () => {})",
          '  const { state } = await store.getItem(name)',
          '  return { requests, saved: state.session.refreshToken, status: accounts.session.status.get().status }',
          '}',
          'const interrupted = await load(5000)',
          'const none = await load(undefined)',
          'const passed = await load(60000)',
          'console.log(JSON.stringify({ interrupted, none, passed }))',
          'process.exit(0)',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })

    const result = ChildProcess.spawnSync(
      process.execPath,
      ['--input-type=module'],
      { encoding: 'utf8', input: output.outputFiles[0]!.text, timeout: 15_000 },
    )

    expect(JSON.parse(result.stdout)).toMatchInlineSnapshot(`
      {
        "interrupted": {
          "requests": [
            "/oauth2/token refresh-token-0",
          ],
          "saved": "refresh-token-1",
          "status": "signedIn",
        },
        "none": {
          "requests": [],
          "saved": "refresh-token-0",
          "status": "signedIn",
        },
        "passed": {
          "requests": [],
          "saved": "refresh-token-0",
          "status": "signedIn",
        },
      }
    `)
  }, 20_000)

  test("sends no refresh token at a page's load when the replay window of the earlier page's send passes, or a successor replaces the token, while the page waits for the lock", async () => {
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import { Bytes, Hash } from 'ox'",
          "import * as Accounts from './Accounts.ts'",
          "import * as Session from './Session.ts'",
          "import * as Store from './Store.ts'",
          "globalThis.document = { cookie: '' }",
          'const name = \'tempo-id:session:["http://127.0.0.1:9","tempo-wallet",1337]\'',
          "const digest = (token) => Hash.sha256(Bytes.fromString(token), { as: 'Hex' })",
          // Loads a page whose store holds a send of `age` milliseconds ago without an answer. Another
          // tab holds the lock, and runs `during` once the page read the rotations.
          'async function load(age, during) {',
          '  const memory = Store.memory()',
          '  const { promise: read, resolve: onRead } = Promise.withResolvers()',
          '  const store = Store.from({ ...memory, async getItem(key) { const value = await memory.getItem(key); if (key === name + ":rotated") onRead(); return value } })',
          "  await store.setItem(name, { state: { session: Session.from({ accessToken: 'access-token-0', expiresAt: Date.now() + 3600000, refreshToken: 'refresh-token-0', user: { email: 'user@example.com', id: 'user_1' } }) }, version: 0 })",
          '  const sentAt = Date.now() - age',
          "  await store.setItem(name + ':rotated', [{ at: sentAt, from: digest('refresh-token-0'), id: 'page-1', sentAt }])",
          "  const held = navigator.locks.request(name + ':exclusive', async () => { await read; await during(store, sentAt) })",
          '  const requests = []',
          '  const accounts = Accounts.create({',
          '    chain: 1337,',
          "    clientId: 'tempo-wallet',",
          '    fetch: async (input, init) => {',
          "      requests.push(new URL(String(input)).pathname + ' ' + new URLSearchParams(String(init.body)).get('refresh_token'))",
          "      return Response.json({ access_token: 'access-token-2', expires_in: 3600, refresh_token: 'refresh-token-2', token_type: 'Bearer' })",
          '    },',
          '    store,',
          "    url: 'http://127.0.0.1:9',",
          '  })',
          '  await accounts.session.get()',
          '  await held',
          // The bound ends a page that sends nothing.
          '  await new Promise((resolve) => AbortSignal.timeout(1000).addEventListener("abort", resolve))',
          "  await navigator.locks.request(name + ':exclusive', () => {})",
          '  return requests',
          '}',
          // The other tab holds the lock until the window of the send passes.
          'const late = await load(19500, async (_, sentAt) => {',
          '  while (Date.now() - sentAt <= 20100) await new Promise((resolve) => setTimeout(resolve, 50))',
          '})',
          // The other tab's refresh of the token records its rotation, and fails to save the session.
          'const replaced = await load(5000, async (store) => {',
          "  await store.setItem(name + ':rotated', [{ at: Date.now(), expiresAt: Date.now() + 3600000, from: digest('refresh-token-0'), to: 'refresh-token-1' }])",
          '})',
          'console.log(JSON.stringify({ late, replaced }))',
          'process.exit(0)',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })

    const result = ChildProcess.spawnSync(
      process.execPath,
      ['--input-type=module'],
      { encoding: 'utf8', input: output.outputFiles[0]!.text, timeout: 15_000 },
    )

    expect(JSON.parse(result.stdout)).toMatchInlineSnapshot(`
      {
        "late": [],
        "replaced": [],
      }
    `)
  }, 20_000)

  test("sends the saved refresh token, and no recorded successor, when the store's lock rejects", async () => {
    // The program runs without Web Locks, as in React Native, so only the store's lock serializes the
    // refreshes. A lock that rejects can belong to a refresh that still saves the successor's session.
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import * as Accounts from './Accounts.ts'",
          "import * as Session from './Session.ts'",
          "import * as Store from './Store.ts'",
          "import { Bytes, Hash } from 'ox'",
          'const relaunch = async (lock) => {',
          '  const tokens = []',
          '  const memory = Store.memory()',
          '  const store = Store.from({ ...memory, ...(lock ? { lock } : {}) })',
          '  const accounts = Accounts.create({',
          '    chain: 1337,',
          "    clientId: 'https://app.example.com',",
          '    async fetch(_, init) {',
          "      tokens.push(new URLSearchParams(String(init?.body)).get('refresh_token'))",
          "      return Response.json({ access_token: 'access-token-2', expires_in: 3600, refresh_token: 'refresh-token-2', token_type: 'Bearer' })",
          '    },',
          '    store,',
          "    url: 'http://127.0.0.1:9',",
          '  })',
          '  const name = \'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]\'',
          "  const from = Hash.sha256(Bytes.fromString('refresh-token'), { as: 'Hex' })",
          "  await store.setItem(name + ':rotated', [{ at: Date.now(), from, to: 'refresh-token-1' }])",
          '  await store.setItem(name, {',
          "    state: { session: Session.from({ accessToken: 'access-token', expiresAt: Date.now() - 1000, refreshToken: 'refresh-token', user: { email: 'user@example.com', id: 'user_1' } }) },",
          '    version: 0,',
          '  })',
          '  await accounts.session.refresh()',
          '  return tokens',
          '}',
          'const held = await relaunch()',
          "const rejected = await relaunch(() => Promise.reject(new Error('The lock is busy.')))",
          'console.log(JSON.stringify({ held, rejected }))',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })

    const result = ChildProcess.spawnSync(
      process.execPath,
      ['--input-type=module', '--no-experimental-global-navigator'],
      { encoding: 'utf8', input: output.outputFiles[0]!.text },
    )

    expect(result.stderr).toMatchInlineSnapshot(`""`)
    expect(JSON.parse(result.stdout)).toMatchInlineSnapshot(`
      {
        "held": [
          "refresh-token-1",
        ],
        "rejected": [
          "refresh-token",
        ],
      }
    `)
  }, 20_000)

  test('sends no recorded successor that a failed sign-out queued for its revocation', async () => {
    const requests: string[] = []
    const store = Store.memory()
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      fetch(input, init) {
        const token = new URLSearchParams(String(init?.body)).get(
          'refresh_token',
        )
        requests.push(`${new URL(String(input)).pathname} ${token}`)
        return Promise.resolve(
          Response.json({ error: 'invalid_grant' }, { status: 400 }),
        )
      },
      store,
      url: 'http://127.0.0.1:9',
    })
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]'
    // The sign-out could neither empty the stored session nor revoke its successor.
    await Promise.all([
      store.setItem(name, {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() - 1_000,
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      }),
      store.setItem(`${name}:rotated`, [
        {
          at: Date.now() - 1_000,
          from: Hash.sha256(Bytes.fromString('refresh-token'), { as: 'Hex' }),
          to: 'refresh-token-1',
        },
      ]),
      store.setItem(`${name}:unanswered`, ['refresh-token-1']),
    ])

    await accounts.session.refresh().catch(() => undefined)

    expect(requests).toMatchInlineSnapshot(`
      [
        "/oauth2/token refresh-token",
      ]
    `)
    expect(accounts.session.status.get().status).toMatchInlineSnapshot(
      `"signedOut"`,
    )
  })

  test("keeps the session of an instance whose resend of a refused refresh token the replay window of another instance's unanswered sends blocks", async () => {
    // Tempo ID answers none of the first instance's four sends, as during an outage. It refuses the
    // second instance's send near the end of the replay window, while the first rotation can still
    // return.
    const sends: number[] = []
    const server = Http.createServer((request, response) => {
      request.resume()
      sends.push(Date.now())
      if (sends.length <= 4)
        return setTimeout(() => {
          response.writeHead(503, { 'content-type': 'application/json' })
          response.end('{"error":"temporarily_unavailable"}')
        }, 100)
      setTimeout(
        () => {
          response.writeHead(400, { 'content-type': 'application/json' })
          response.end('{"error":"invalid_grant"}')
        },
        sends[0]! + 19_300 - Date.now(),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const url = `http://127.0.0.1:${port}`
    const store = Store.memory()
    await store.setItem(
      `tempo-id:session:["${url}","https://tabs.example.com",1337]`,
      {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() - 1_000,
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const create = () =>
      Accounts.create({
        chain: 1337,
        clientId: 'https://tabs.example.com',
        store,
        url,
      })
    const instances = [create(), create()]

    const errors = await Promise.all(
      instances.map((accounts) =>
        accounts.session
          .accessToken()
          .catch((error: Accounts.RequestError) => error.code),
      ),
    ).finally(() => server.close())

    expect({
      errors,
      sends: sends.length,
      statuses: instances.map(
        (accounts) => accounts.session.status.get().status,
      ),
    }).toMatchInlineSnapshot(`
      {
        "errors": [
          "temporarily_unavailable",
          "temporarily_unavailable",
        ],
        "sends": 5,
        "statuses": [
          "signedIn",
          "signedIn",
        ],
      }
    `)
  }, 40_000)

  test("gives a refresh its own replay window after another instance's refresh of the token reached no network", async () => {
    // Tempo ID answers no send, as during an outage.
    const sends: number[] = []
    const server = Http.createServer((request, response) => {
      request.resume()
      sends.push(Date.now())
      setTimeout(() => {
        response.writeHead(503, { 'content-type': 'application/json' })
        response.end('{"error":"temporarily_unavailable"}')
      }, 100)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const url = `http://127.0.0.1:${port}`
    const store = Store.memory()
    await store.setItem(
      `tempo-id:session:["${url}","https://tabs.example.com",1337]`,
      {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() + 3_600_000,
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    // The first instance's client assertion fails, so its refresh sends nothing.
    const first = Accounts.create({
      clientAssertion: () =>
        Promise.reject(new Error('The signer is unavailable.')),
      chain: 1337,
      clientId: 'https://tabs.example.com',
      store,
      url,
    })
    const second = Accounts.create({
      chain: 1337,
      clientId: 'https://tabs.example.com',
      store,
      url,
    })
    await Promise.all([first.session.get(), second.session.get()])

    await first.session.refresh().catch(() => undefined)
    const rotations = (await store.getItem(
      `tempo-id:session:["${url}","https://tabs.example.com",1337]:rotated`,
    )) as readonly unknown[] | undefined
    const error = await second.session
      .refresh()
      .catch((error: Accounts.RequestError) => error.code)
      .finally(() => server.close())

    expect({
      error,
      rotations,
      sends: sends.length,
    }).toMatchInlineSnapshot(`
      {
        "error": "temporarily_unavailable",
        "rotations": undefined,
        "sends": 4,
      }
    `)
  }, 60_000)

  test("gives a refresh its own replay window after Tempo ID refused another instance's refresh of the token with a client error", async () => {
    // Tempo ID refuses the first instance's client, and then answers no send, as during an outage.
    const sends: number[] = []
    const server = Http.createServer((request, response) => {
      request.resume()
      sends.push(Date.now())
      if (sends.length === 1) {
        response.writeHead(401, { 'content-type': 'application/json' })
        return response.end('{"error":"invalid_client"}')
      }
      setTimeout(() => {
        response.writeHead(503, { 'content-type': 'application/json' })
        response.end('{"error":"temporarily_unavailable"}')
      }, 100)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const url = `http://127.0.0.1:${port}`
    const store = Store.memory()
    await store.setItem(
      `tempo-id:session:["${url}","https://tabs.example.com",1337]`,
      {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() + 3_600_000,
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const first = Accounts.create({
      chain: 1337,
      clientId: 'https://tabs.example.com',
      store,
      url,
    })
    const second = Accounts.create({
      chain: 1337,
      clientId: 'https://tabs.example.com',
      store,
      url,
    })
    await Promise.all([first.session.get(), second.session.get()])

    await first.session.refresh().catch(() => undefined)
    const rotations = (await store.getItem(
      `tempo-id:session:["${url}","https://tabs.example.com",1337]:rotated`,
    )) as readonly { sentAt?: number | undefined; to?: string | undefined }[]
    const error = await second.session
      .refresh()
      .catch((error: Accounts.RequestError) => error.code)
      .finally(() => server.close())

    expect({
      error,
      rotations: rotations.map((entry) => ({
        sentAt: entry.sentAt !== undefined,
        to: entry.to !== undefined,
      })),
      sends: sends.length,
    }).toMatchInlineSnapshot(`
      {
        "error": "temporarily_unavailable",
        "rotations": [
          {
            "sentAt": false,
            "to": false,
          },
        ],
        "sends": 5,
      }
    `)
  }, 60_000)

  test("sends no first attempt whose slow client assertion ends past the replay window of another instance's unanswered sends", async () => {
    // Tempo ID answers no send, as during an outage.
    const sends: number[] = []
    const server = Http.createServer((request, response) => {
      request.resume()
      sends.push(Date.now())
      response.writeHead(503, { 'content-type': 'application/json' })
      response.end('{"error":"temporarily_unavailable"}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const url = `http://127.0.0.1:${port}`
    const store = Store.memory()
    const name = `tempo-id:session:["${url}","https://tabs.example.com",1337]`
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 3_600_000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    // Another instance sent the refresh token 19.5 seconds ago, and has no answer yet.
    const sentAt = Date.now() - 19_500
    await store.setItem(`${name}:rotated`, [
      {
        at: sentAt,
        from: Hash.sha256(Bytes.fromString('refresh-token'), { as: 'Hex' }),
        sentAt,
      },
    ])
    // The client assertion ends after the replay window of the other instance's send.
    const accounts = Accounts.create({
      async clientAssertion() {
        await expect
          .poll(() => Date.now() - sentAt, { interval: 50, timeout: 5_000 })
          .toBeGreaterThan(20_000)
        return 'client-assertion'
      },
      chain: 1337,
      clientId: 'https://tabs.example.com',
      store,
      url,
    })
    await accounts.session.get()

    const error = await accounts.session
      .refresh()
      .catch((error: Accounts.RequestError) => error.code)
      .finally(() => server.close())

    expect({
      error,
      sends: sends.length,
      status: accounts.session.status.get().status,
    }).toMatchInlineSnapshot(`
      {
        "error": "temporarily_unavailable",
        "sends": 0,
        "status": "signedIn",
      }
    `)
  })

  test('starts the replay window that a refresh records at its first fetch, after a slow client assertion', async () => {
    const store = Store.memory()
    // When the client assertion ended, and the start of the replay window that the store holds at
    // the first fetch. Tempo ID refuses the client.
    let assertedAt: number | undefined
    let sentAt: number | undefined
    const server = Http.createServer((request, response) => {
      request.resume()
      // The server answers after its read of the store, which the refresh's fetch waits for.
      void store.getItem(`${name}:rotated`).then((rotations) => {
        sentAt = (
          rotations as readonly { sentAt?: number | undefined }[] | undefined
        )?.[0]?.sentAt
        response.writeHead(401, { 'content-type': 'application/json' })
        response.end('{"error":"invalid_client"}')
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const url = `http://127.0.0.1:${port}`
    const name = `tempo-id:session:["${url}","https://tabs.example.com",1337]`
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 3_600_000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const accounts = Accounts.create({
      async clientAssertion() {
        const startedAt = Date.now()
        await expect
          .poll(() => Date.now() - startedAt, { interval: 50, timeout: 5_000 })
          .toBeGreaterThan(500)
        assertedAt = Date.now()
        return 'client-assertion'
      },
      chain: 1337,
      clientId: 'https://tabs.example.com',
      store,
      url,
    })
    await accounts.session.get()

    const error = await accounts.session
      .refresh()
      .catch((error: Accounts.RequestError) => error.code)
      .finally(() => server.close())

    expect({
      error,
      recordedAfterAssertion:
        sentAt !== undefined &&
        assertedAt !== undefined &&
        sentAt >= assertedAt,
    }).toMatchInlineSnapshot(`
      {
        "error": "invalid_client",
        "recordedAfterAssertion": true,
      }
    `)
  })

  test("resends within the replay window that another host on a shared store recorded with a clock that runs behind this one's", async () => {
    // Tempo ID answers no send, as during an outage.
    const sends: number[] = []
    const server = Http.createServer((request, response) => {
      request.resume()
      sends.push(Date.now())
      response.writeHead(503, { 'content-type': 'application/json' })
      response.end('{"error":"temporarily_unavailable"}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const url = `http://127.0.0.1:${port}`
    // Processes on several hosts share the store, such as a database.
    const store = Store.from({ ...Store.memory(), local: false })
    const name = `tempo-id:session:["${url}","https://tabs.example.com",1337]`
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 3_600_000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    // Another host sent the refresh token 18.7 seconds ago, and has no answer yet. Its clock runs
    // 800 milliseconds behind, so its record reads 19.5 seconds ago here.
    const sentAt = Date.now() - 19_500
    await store.setItem(`${name}:rotated`, [
      {
        at: sentAt,
        from: Hash.sha256(Bytes.fromString('refresh-token'), { as: 'Hex' }),
        sentAt,
      },
    ])
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://tabs.example.com',
      store,
      url,
    })
    await accounts.session.get()

    const error = await accounts.session
      .refresh()
      .catch((error: Accounts.RequestError) => error.code)
      .finally(() => server.close())

    expect({
      error,
      sends: sends.length,
      status: accounts.session.status.get().status,
    }).toMatchInlineSnapshot(`
      {
        "error": "temporarily_unavailable",
        "sends": 2,
        "status": "signedIn",
      }
    `)
  })

  test("sends no first attempt of a token that the refresh adopts at its reload past the replay window of another instance's unanswered sends", async () => {
    // Tempo ID answers no send, as during an outage.
    const sends: number[] = []
    const server = Http.createServer((request, response) => {
      request.resume()
      sends.push(Date.now())
      response.writeHead(503, { 'content-type': 'application/json' })
      response.end('{"error":"temporarily_unavailable"}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const url = `http://127.0.0.1:${port}`
    const memory = Store.memory()
    const name = `tempo-id:session:["${url}","https://tabs.example.com",1337]`
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() - 2_000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    // Once the refresh reads the rotations, another instance saves its rotation of the token. It
    // sent the new refresh token 19.5 seconds ago, and has no answer yet.
    let rotate = false
    const sentAt = Date.now() - 19_500
    const store = Store.from({
      ...memory,
      async getItem(key) {
        const value = await memory.getItem(key)
        if (!rotate || key !== `${name}:rotated`) return value
        rotate = false
        await memory.setItem(name, {
          state: {
            session: Session.from({
              accessToken: 'access-token-2',
              expiresAt: Date.now() - 1_000,
              refreshToken: 'refresh-token-2',
              user: { email: 'user@example.com', id: 'user_1' },
            }),
          },
          version: 0,
        })
        await memory.setItem(`${name}:rotated`, [
          {
            at: sentAt,
            from: Hash.sha256(Bytes.fromString('refresh-token'), { as: 'Hex' }),
            to: 'refresh-token-2',
          },
          {
            at: sentAt,
            from: Hash.sha256(Bytes.fromString('refresh-token-2'), {
              as: 'Hex',
            }),
            sentAt,
          },
        ])
        return value
      },
    })
    // The client assertion ends after the replay window of the other instance's send.
    const accounts = Accounts.create({
      async clientAssertion() {
        await expect
          .poll(() => Date.now() - sentAt, { interval: 50, timeout: 5_000 })
          .toBeGreaterThan(20_000)
        return 'client-assertion'
      },
      chain: 1337,
      clientId: 'https://tabs.example.com',
      store,
      url,
    })
    await accounts.session.get()
    rotate = true

    const error = await accounts.session
      .refresh()
      .catch((error: Accounts.RequestError) => error.code)
      .finally(() => server.close())

    expect({
      error,
      sends: sends.length,
    }).toMatchInlineSnapshot(`
      {
        "error": "temporarily_unavailable",
        "sends": 0,
      }
    `)
  }, 60_000)

  test('keeps the rotation that another process completes during the client assertion, on a store without a lock', async () => {
    // Tempo ID answers no send, as during an outage.
    const server = Http.createServer((request, response) => {
      request.resume()
      response.writeHead(503, { 'content-type': 'application/json' })
      response.end('{"error":"temporarily_unavailable"}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const url = `http://127.0.0.1:${port}`
    const name = `tempo-id:session:["${url}","https://tabs.example.com",1337]`
    // A store that other processes share, such as a database, without a lock.
    const memory = Store.memory()
    const store = Store.from({
      getItem: memory.getItem,
      removeItem: memory.removeItem,
      setItem: memory.setItem,
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 3_600_000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    let rotated = false
    const accounts = Accounts.create({
      // Another process rotates the token while the first client assertion runs.
      async clientAssertion() {
        if (rotated) return 'client-assertion'
        rotated = true
        await store.setItem(`${name}:rotated`, [
          {
            at: Date.now(),
            from: Hash.sha256(Bytes.fromString('refresh-token'), { as: 'Hex' }),
            to: 'refresh-token-2',
          },
        ])
        return 'client-assertion'
      },
      chain: 1337,
      clientId: 'https://tabs.example.com',
      store,
      url,
    })
    await accounts.session.get()

    await accounts.session
      .refresh()
      .catch(() => undefined)
      .finally(() => server.close())

    const rotations = (await store.getItem(`${name}:rotated`)) as
      | readonly { to?: string | undefined }[]
      | undefined
    expect(rotations?.map((entry) => entry.to)).toMatchInlineSnapshot(`
      [
        "refresh-token-2",
      ]
    `)
  }, 60_000)

  test('joins the replay window of a send that another process starts during the client assertion, on a store without a lock', async () => {
    // Tempo ID answers no send, as during an outage.
    let sends = 0
    const server = Http.createServer((request, response) => {
      request.resume()
      sends++
      response.writeHead(503, { 'content-type': 'application/json' })
      response.end('{"error":"temporarily_unavailable"}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const url = `http://127.0.0.1:${port}`
    const name = `tempo-id:session:["${url}","https://tabs.example.com",1337]`
    // A store that other processes share, such as a database, without a lock.
    const memory = Store.memory()
    const store = Store.from({
      getItem: memory.getItem,
      removeItem: memory.removeItem,
      setItem: memory.setItem,
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 3_600_000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    // Another process sent the token 19 seconds ago, and records it while the first client
    // assertion runs. Its host's clock can run 1 second behind, so the window ends 21 seconds after.
    const sentAt = Date.now() - 19_000
    let recorded = false
    const accounts = Accounts.create({
      async clientAssertion() {
        if (recorded) return 'client-assertion'
        recorded = true
        await store.setItem(`${name}:rotated`, [
          {
            at: sentAt,
            from: Hash.sha256(Bytes.fromString('refresh-token'), { as: 'Hex' }),
            sentAt,
          },
        ])
        return 'client-assertion'
      },
      chain: 1337,
      clientId: 'https://tabs.example.com',
      store,
      url,
    })
    await accounts.session.get()

    await accounts.session
      .refresh()
      .catch(() => undefined)
      .finally(() => server.close())

    const rotations = (await store.getItem(`${name}:rotated`)) as
      | readonly { sentAt?: number | undefined }[]
      | undefined
    expect({
      sends,
      sentAt: rotations?.[0]?.sentAt === sentAt,
    }).toMatchInlineSnapshot(`
      {
        "sends": 2,
        "sentAt": true,
      }
    `)
  }, 60_000)

  test('keeps the replay window that it joined when the rotations read again at the first fetch hold an expired window, on a store without a lock', async () => {
    // Tempo ID answers no send, as during an outage.
    const sends: number[] = []
    const server = Http.createServer((request, response) => {
      request.resume()
      sends.push(Date.now())
      response.writeHead(503, { 'content-type': 'application/json' })
      response.end('{"error":"temporarily_unavailable"}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const url = `http://127.0.0.1:${port}`
    const name = `tempo-id:session:["${url}","https://tabs.example.com",1337]`
    // A store that other processes share, such as a database, without a lock.
    const memory = Store.memory()
    const store = Store.from({
      getItem: memory.getItem,
      removeItem: memory.removeItem,
      setItem: memory.setItem,
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 3_600_000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    // Another process sent the token 19 seconds ago. While the first client assertion runs, the
    // store's record of that send reads as past its replay window, as after a slow assertion.
    const from = Hash.sha256(Bytes.fromString('refresh-token'), { as: 'Hex' })
    const sentAt = Date.now() - 19_000
    await store.setItem(`${name}:rotated`, [{ at: sentAt, from, sentAt }])
    let aged = false
    const accounts = Accounts.create({
      async clientAssertion() {
        if (aged) return 'client-assertion'
        aged = true
        const expired = Date.now() - 40_000
        await store.setItem(`${name}:rotated`, [
          { at: expired, from, sentAt: expired },
        ])
        return 'client-assertion'
      },
      chain: 1337,
      clientId: 'https://tabs.example.com',
      store,
      url,
    })
    await accounts.session.get()

    await accounts.session
      .refresh()
      .catch(() => undefined)
      .finally(() => server.close())

    // The other host's clock can run 1 second behind, so the window ends 21 seconds after its send.
    expect({
      withinWindow: sends.every((at) => at - sentAt <= 21_000),
    }).toMatchInlineSnapshot(`
      {
        "withinWindow": true,
      }
    `)
  }, 60_000)

  test('joins the replay window of a send that a process beside the holder of the own lock of the store starts during the client assertion', async () => {
    // Tempo ID answers no send, as during an outage.
    const sends: number[] = []
    const server = Http.createServer((request, response) => {
      request.resume()
      sends.push(Date.now())
      response.writeHead(503, { 'content-type': 'application/json' })
      response.end('{"error":"temporarily_unavailable"}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const url = `http://127.0.0.1:${port}`
    const name = `tempo-id:session:["${url}","https://tabs.example.com",1337]`
    // A store that other processes share, whose own lock another process runs beside, as after its
    // lock rejected or the lease of this holder lapsed.
    const memory = Store.memory()
    const store = Store.from({
      getItem: memory.getItem,
      lock: (_key, fn) => fn(),
      removeItem: memory.removeItem,
      setItem: memory.setItem,
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 3_600_000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const from = Hash.sha256(Bytes.fromString('refresh-token'), { as: 'Hex' })
    // The other process sends the token 19 seconds before, and records it during the first client
    // assertion. Its host's clock can run 1 second behind, so the window ends 21 seconds after.
    const sentAt = Date.now() - 19_000
    let recorded = false
    const accounts = Accounts.create({
      async clientAssertion() {
        if (recorded) return 'client-assertion'
        recorded = true
        await store.setItem(`${name}:rotated`, [{ at: sentAt, from, sentAt }])
        return 'client-assertion'
      },
      chain: 1337,
      clientId: 'https://tabs.example.com',
      store,
      url,
    })
    await accounts.session.get()

    await accounts.session
      .refresh()
      .catch(() => undefined)
      .finally(() => server.close())

    const rotations = (await store.getItem(`${name}:rotated`)) as
      | readonly { sentAt?: number | undefined }[]
      | undefined
    expect({
      sentAt: rotations?.[0]?.sentAt === sentAt,
      withinWindow: sends.every((at) => at - sentAt <= 21_000),
    }).toMatchInlineSnapshot(`
      {
        "sentAt": true,
        "withinWindow": true,
      }
    `)
  }, 60_000)

  test('keeps the record of a newer pending send that the rotations read again at the first fetch hold, on a store without a lock', async () => {
    // Tempo ID answers no send, as during an outage.
    const sends: number[] = []
    const server = Http.createServer((request, response) => {
      request.resume()
      sends.push(Date.now())
      response.writeHead(503, { 'content-type': 'application/json' })
      response.end('{"error":"temporarily_unavailable"}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const url = `http://127.0.0.1:${port}`
    const name = `tempo-id:session:["${url}","https://tabs.example.com",1337]`
    // A store that other processes share, such as a database, without a lock.
    const memory = Store.memory()
    const store = Store.from({
      getItem: memory.getItem,
      removeItem: memory.removeItem,
      setItem: memory.setItem,
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 3_600_000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const from = Hash.sha256(Bytes.fromString('refresh-token'), { as: 'Hex' })
    // Another process sent the token 19 seconds ago. During the first client assertion, a third
    // process sends it again and records its newer send.
    const sentAt = Date.now() - 19_000
    await store.setItem(`${name}:rotated`, [{ at: sentAt, from, sentAt }])
    let newer: number | undefined
    const accounts = Accounts.create({
      async clientAssertion() {
        if (newer !== undefined) return 'client-assertion'
        newer = Date.now()
        await store.setItem(`${name}:rotated`, [
          { at: newer, from, sentAt: newer },
        ])
        return 'client-assertion'
      },
      chain: 1337,
      clientId: 'https://tabs.example.com',
      store,
      url,
    })
    await accounts.session.get()

    await accounts.session
      .refresh()
      .catch(() => undefined)
      .finally(() => server.close())

    const rotations = (await store.getItem(`${name}:rotated`)) as
      | readonly { sentAt?: number | undefined }[]
      | undefined
    expect({
      sentAt: rotations?.[0]?.sentAt === newer,
      withinWindow: sends.every((at) => at - sentAt <= 21_000),
    }).toMatchInlineSnapshot(`
      {
        "sentAt": true,
        "withinWindow": true,
      }
    `)
  }, 60_000)

  test('does not retry when the pending rotation write rejects with TypeError, and sends no request', async () => {
    const requests: string[] = []
    const server = Http.createServer((request, response) => {
      request.resume()
      requests.push(request.url ?? '')
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({
          access_token: 'access-token-2',
          expires_in: 3600,
          refresh_token: 'refresh-token-2',
        }),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const url = `http://127.0.0.1:${port}`
    const name = `tempo-id:session:["${url}","https://tabs.example.com",1337]`
    const memory = Store.memory()
    let rotationWrites = 0
    const store = Store.from({
      ...memory,
      async setItem(key, value, options) {
        if (key === `${name}:rotated`) {
          rotationWrites++
          if (rotationWrites === 1) throw new TypeError('store write failed')
        }
        return memory.setItem(key, value, options)
      },
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 3_600_000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://tabs.example.com',
      store,
      url,
    })
    await accounts.session.get()

    const error = await accounts.session
      .refresh()
      .catch((error: unknown) =>
        error instanceof TypeError ? error.message : String(error),
      )
      .finally(() => server.close())

    expect({
      error,
      requests,
      rotationWrites,
    }).toMatchInlineSnapshot(`
      {
        "error": "store write failed",
        "requests": [],
        "rotationWrites": 1,
      }
    `)
  })

  test('preserves a concurrent completed rotation when clearing a client-refused refresh on a shared store with update', async () => {
    const server = Http.createServer((request, response) => {
      request.resume()
      response.writeHead(401, { 'content-type': 'application/json' })
      response.end('{"error":"invalid_client"}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const url = `http://127.0.0.1:${port}`
    const name = `tempo-id:session:["${url}","https://tabs.example.com",1337]`
    const from = Hash.sha256(Bytes.fromString('refresh-token'), { as: 'Hex' })
    const backing = new Map<string, { value: unknown; version: number }>()
    let updateCalls = 0
    let injected = false
    const store = Store.from({
      getItem(key) {
        return Promise.resolve(backing.get(key)?.value)
      },
      removeItem(key) {
        backing.delete(key)
        return Promise.resolve()
      },
      setItem(key, value) {
        const current = backing.get(key)
        backing.set(key, { value, version: (current?.version ?? 0) + 1 })
        return Promise.resolve()
      },
      update(key, fn) {
        updateCalls++
        const call = updateCalls
        while (true) {
          const snapshot = backing.get(key)
          const expectedVersion = snapshot?.version ?? 0
          const next = fn(snapshot?.value)
          // On the second update (unsent cleanup), another process commits a completed rotation
          // between the read and the conditional write.
          if (key === `${name}:rotated` && call === 2 && !injected) {
            injected = true
            backing.set(key, {
              value: [{ at: Date.now(), from, to: 'refresh-token-2' }],
              version: expectedVersion + 1,
            })
          }
          const current = backing.get(key)
          if ((current?.version ?? 0) !== expectedVersion) continue
          if (next.value === undefined) backing.delete(key)
          else
            backing.set(key, {
              value: next.value,
              version: expectedVersion + 1,
            })
          return Promise.resolve(next.result)
        }
      },
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 3_600_000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://tabs.example.com',
      store,
      url,
    })
    await accounts.session.get()

    const error = await accounts.session
      .refresh()
      .catch((error: Accounts.RequestError) => error.code)
      .finally(() => server.close())

    const rotations = (await store.getItem(`${name}:rotated`)) as
      | readonly { sentAt?: number | undefined; to?: string | undefined }[]
      | undefined
    expect({
      error,
      injected,
      rotations: rotations?.map((entry) => ({
        sentAt: entry.sentAt !== undefined,
        to: entry.to,
      })),
    }).toMatchInlineSnapshot(`
      {
        "error": "invalid_client",
        "injected": true,
        "rotations": [
          {
            "sentAt": false,
            "to": "refresh-token-2",
          },
        ],
      }
    `)
  })

  test('skips clearing the replay window on an unserialized shared store without update', async () => {
    const server = Http.createServer((request, response) => {
      request.resume()
      response.writeHead(401, { 'content-type': 'application/json' })
      response.end('{"error":"invalid_client"}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const url = `http://127.0.0.1:${port}`
    const name = `tempo-id:session:["${url}","https://tabs.example.com",1337]`
    const memory = Store.memory()
    let rotationWrites = 0
    const store = Store.from({
      getItem: memory.getItem,
      removeItem: memory.removeItem,
      setItem(key, value, options) {
        if (key === `${name}:rotated`) rotationWrites++
        return memory.setItem(key, value, options)
      },
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 3_600_000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://tabs.example.com',
      store,
      url,
    })
    await accounts.session.get()

    const error = await accounts.session
      .refresh()
      .catch((error: Accounts.RequestError) => error.code)
      .finally(() => server.close())

    expect({
      error,
      rotationWrites,
    }).toMatchInlineSnapshot(`
      {
        "error": "invalid_client",
        "rotationWrites": 1,
      }
    `)
  })

  test('does not rewrite another refresh newer replay window when its own joined window passed, so the owner clears it', async () => {
    let releaseSecond: (() => void) | undefined
    let secondArrived: (() => void) | undefined
    const secondAtServer = new Promise<void>((resolve) => {
      secondArrived = resolve
    })
    let requests = 0
    const server = Http.createServer((request, response) => {
      request.resume()
      requests++
      secondArrived?.()
      void new Promise<void>((resolve) => {
        releaseSecond = resolve
      }).then(() => {
        response.writeHead(401, { 'content-type': 'application/json' })
        response.end('{"error":"invalid_client"}')
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const url = `http://127.0.0.1:${port}`
    const firstName = `tempo-id:session:["${url}","https://first.example.com",1337]`
    const secondName = `tempo-id:session:["${url}","https://second.example.com",1337]`
    const from = Hash.sha256(Bytes.fromString('refresh-token'), { as: 'Hex' })
    const backing = new Map<string, { value: unknown; version: number }>()
    let pauseFirstUpdate = false
    let firstInUpdate: (() => void) | undefined
    const firstAtUpdate = new Promise<void>((resolve) => {
      firstInUpdate = resolve
    })
    let releaseFirstUpdate: (() => void) | undefined
    // Two separate processes share one backing store without a shared Web Lock. Giving each
    // instance its own client ID keeps their in-process Web Locks separate while both read and
    // write the same backing keys.
    const view = (prefix: string) => {
      const mapKey = (key: string) =>
        key.startsWith(prefix) ? `shared${key.slice(prefix.length)}` : key
      return Store.from({
        getItem(key) {
          return Promise.resolve(backing.get(mapKey(key))?.value)
        },
        removeItem(key) {
          backing.delete(mapKey(key))
          return Promise.resolve()
        },
        setItem(key, value) {
          const mapped = mapKey(key)
          const current = backing.get(mapped)
          backing.set(mapped, { value, version: (current?.version ?? 0) + 1 })
          return Promise.resolve()
        },
        async update(key, fn) {
          const mapped = mapKey(key)
          // Pause the first refresh inside update so its joined window expires after entering
          // prepare while the second refresh opens its newer pending entry.
          if (mapped === 'shared:rotated' && pauseFirstUpdate) {
            pauseFirstUpdate = false
            firstInUpdate?.()
            await new Promise<void>((resolve) => {
              releaseFirstUpdate = resolve
            })
          }
          while (true) {
            const snapshot = backing.get(mapped)
            const expectedVersion = snapshot?.version ?? 0
            const next = fn(snapshot?.value)
            const current = backing.get(mapped)
            if ((current?.version ?? 0) !== expectedVersion) continue
            if (next.value === undefined) backing.delete(mapped)
            else
              backing.set(mapped, {
                value: next.value,
                version: expectedVersion + 1,
              })
            return next.result
          }
        },
      })
    }
    const firstStore = view(firstName)
    const secondStore = view(secondName)
    await firstStore.setItem(firstName, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 3_600_000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    // An earlier host sent the token 20.5 seconds ago. On a shared store with 1 second of clock
    // skew, its window expires 500 milliseconds from now.
    const oldSentAt = Date.now() - 20_500
    await firstStore.setItem(`${firstName}:rotated`, [
      { at: oldSentAt, from, sentAt: oldSentAt },
    ])
    let releaseFirstAssertion: (() => void) | undefined
    let firstInAssertion: (() => void) | undefined
    const firstWaiting = new Promise<void>((resolve) => {
      firstInAssertion = resolve
    })
    const first = Accounts.create({
      async clientAssertion() {
        firstInAssertion?.()
        await new Promise<void>((resolve) => {
          releaseFirstAssertion = resolve
        })
        return 'client-assertion'
      },
      chain: 1337,
      clientId: 'https://first.example.com',
      store: firstStore,
      url,
    })
    const second = Accounts.create({
      chain: 1337,
      clientId: 'https://second.example.com',
      store: secondStore,
      url,
    })
    await Promise.all([first.session.get(), second.session.get()])

    // First refresh reads the old window and blocks in clientAssertion.
    pauseFirstUpdate = true
    const firstRefresh = first.session
      .refresh()
      .catch((error: Accounts.RequestError) => error.code)
    await firstWaiting
    // Release clientAssertion while the old window is still live so first enters prepare's update
    // and pauses before join runs.
    releaseFirstAssertion?.()
    await firstAtUpdate
    // Wait until the old window expires past replayWindow + replaySkew.
    await expect
      .poll(() => Date.now() - oldSentAt, { interval: 50, timeout: 5_000 })
      .toBeGreaterThan(21_100)
    // Second refresh starts after the old window expired, opens a fresh replay window, and pauses
    // at the server.
    const secondRefresh = second.session
      .refresh()
      .catch((error: Accounts.RequestError) => error.code)
    await secondAtServer
    // First refresh resumes inside prepare's update, sees the second refresh's newer entry, and
    // aborts without rewriting it.
    releaseFirstUpdate?.()
    const firstError = await firstRefresh
    // Server refuses the second refresh with invalid_client; the second refresh clears its own
    // untouched window.
    releaseSecond?.()
    const secondError = await secondRefresh
    server.close()

    const rotations = (await firstStore.getItem(`${firstName}:rotated`)) as
      | readonly { sentAt?: number | undefined; to?: string | undefined }[]
      | undefined
    expect({
      firstError,
      requests,
      rotations: rotations?.map((entry) => ({
        sentAt: entry.sentAt !== undefined,
        to: entry.to !== undefined,
      })),
      secondError,
    }).toMatchInlineSnapshot(`
      {
        "firstError": "temporarily_unavailable",
        "requests": 1,
        "rotations": [
          {
            "sentAt": false,
            "to": false,
          },
        ],
        "secondError": "invalid_client",
      }
    `)
  })

  test('re-signs client assertion and DPoP proof and preserves token lifetime after a slow pending rotation write', async () => {
    let receivedAssertion: string | undefined
    let receivedDpop: string | undefined
    let serverReceivedAt: number | undefined
    const server = Http.createServer((request, response) => {
      let body = ''
      request.setEncoding('utf8')
      request.on('data', (chunk: string) => {
        body += chunk
      })
      request.on('end', () => {
        serverReceivedAt = Date.now()
        const parameters = new URLSearchParams(body)
        receivedAssertion = parameters.get('client_assertion') ?? undefined
        receivedDpop =
          typeof request.headers.dpop === 'string'
            ? request.headers.dpop
            : undefined
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({
            access_token: 'access-token-2',
            expires_in: 60,
            refresh_token: 'refresh-token-2',
          }),
        )
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const url = `http://127.0.0.1:${port}`
    const name = `tempo-id:session:["${url}","https://tabs.example.com",1337]`
    const memory = Store.memory()
    let writeFinishedAt: number | undefined
    let slowed = false
    const store = Store.from({
      ...memory,
      async setItem(key, value, options) {
        if (key === `${name}:rotated` && !slowed) {
          slowed = true
          const startedAt = Date.now()
          await expect
            .poll(() => Date.now() - startedAt, {
              interval: 50,
              timeout: 5_000,
            })
            .toBeGreaterThan(1_100)
          writeFinishedAt = Date.now()
        }
        return memory.setItem(key, value, options)
      },
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 3_600_000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const pair = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify'],
    )
    const privateKey = await crypto.subtle.exportKey('jwk', pair.privateKey)
    const signer = ClientAssertion.fromPrivateKey({
      expiresIn: 60,
      privateKey,
    })
    const signedAssertions: string[] = []
    const dpop = await Dpop.create()
    const accounts = Accounts.create({
      async clientAssertion(context) {
        const jwt = await signer(context)
        signedAssertions.push(jwt)
        return jwt
      },
      chain: 1337,
      clientId: 'https://tabs.example.com',
      dpop,
      store,
      url,
    })
    await accounts.session.get()

    const refreshed = await accounts.session
      .refresh()
      .finally(() => server.close())

    const decodePayload = (jwt: string) =>
      JSON.parse(Base64.toString(jwt.split('.')[1]!)) as {
        iat: number
        jti: string
      }
    const firstClaims = decodePayload(signedAssertions[0]!)
    const sentClaims = decodePayload(receivedAssertion!)
    const dpopClaims = decodePayload(receivedDpop!)
    expect({
      freshAssertion:
        signedAssertions.length === 2 &&
        receivedAssertion === signedAssertions[1] &&
        sentClaims.jti !== firstClaims.jti &&
        sentClaims.iat >= Math.floor(writeFinishedAt! / 1000),
      freshDpop: dpopClaims.iat >= Math.floor(writeFinishedAt! / 1000) - 60,
      lifetimePreserved:
        refreshed!.expiresAt >= serverReceivedAt! + 59_000 &&
        refreshed!.expiresAt <= serverReceivedAt! + 61_000,
    }).toMatchInlineSnapshot(`
      {
        "freshAssertion": true,
        "freshDpop": true,
        "lifetimePreserved": true,
      }
    `)
  })

  test('revokes the session of a sign-out on `Store.file` in a runtime without Web Locks, whose folder refuses the lock file', async () => {
    const directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'accounts-'))
    const path = Path.join(directory, 'store.json')
    // The program runs in Node without `navigator`, as Bun or Deno without Web Locks. The folder
    // holds the session, then refuses new files, such as a read-only mount.
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import * as Fs from 'node:fs/promises'",
          "import * as Accounts from './Accounts.ts'",
          "import * as Session from './Session.ts'",
          "import * as Store from './Store.ts'",
          'const requests = []',
          `const path = ${JSON.stringify(path)}`,
          'await Store.file(path).setItem(\'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]\', {',
          "  state: { session: Session.from({ accessToken: 'access-token', expiresAt: Date.now() + 3600000, refreshToken: 'refresh-token', user: { email: 'user@example.com', id: 'user_1' } }) },",
          '  version: 0,',
          '})',
          `await Fs.chmod(${JSON.stringify(directory)}, 0o500)`,
          'const accounts = Accounts.create({',
          '  chain: 1337,',
          "  clientId: 'https://app.example.com',",
          '  async fetch(input) {',
          '    requests.push(new URL(String(input)).pathname)',
          '    return new Response(null, { status: 200 })',
          '  },',
          '  store: Store.file(path),',
          "  url: 'http://127.0.0.1:9',",
          '})',
          'await accounts.session.get()',
          'await accounts.signOut().catch(() => undefined)',
          'console.log(JSON.stringify({ requests }))',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })

    const result = ChildProcess.spawnSync(
      process.execPath,
      ['--input-type=module', '--no-experimental-global-navigator'],
      { encoding: 'utf8', input: output.outputFiles[0]!.text },
    )
    Fs.chmodSync(directory, 0o700)
    Fs.rmSync(directory, { force: true, recursive: true })

    expect(JSON.parse(result.stdout)).toMatchInlineSnapshot(`
      {
        "requests": [
          "/oauth2/revoke",
        ],
      }
    `)
  }, 20_000)

  test('keeps the session at a refusal under the lock file of `Store.file` while a process whose lock rejected rotates the token', async () => {
    const directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'accounts-'))
    const path = Path.join(directory, 'store.json')
    // The program runs in Node without `navigator`, so each instance stands for one process. While
    // the first instance holds the lock file, the second one's lock rejects, as after a timeout. It
    // sends the same refresh token, and Tempo ID refuses the first send during its rotation. A
    // later send of the token returns that rotation's tokens, as within 30 seconds of a rotation.
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import * as Accounts from './Accounts.ts'",
          "import * as Session from './Session.ts'",
          "import * as Store from './Store.ts'",
          'const requests = []',
          `const file = Store.file(${JSON.stringify(path)})`,
          'await file.setItem(\'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]\', {',
          "  state: { session: Session.from({ accessToken: 'access-token', expiresAt: Date.now() + 3600000, refreshToken: 'refresh-token', user: { email: 'user@example.com', id: 'user_1' } }) },",
          '  version: 0,',
          '})',
          "const tokens = () => Response.json({ access_token: 'access-token-1', expires_in: 3600, refresh_token: 'refresh-token-1', token_type: 'Bearer' })",
          'let rotate',
          'let sent',
          'const rotating = new Promise((resolve) => { rotate = resolve })',
          'const sending = new Promise((resolve) => { sent = resolve })',
          'const create = (options) => Accounts.create({',
          '  chain: 1337,',
          "  clientId: 'https://app.example.com',",
          "  url: 'http://127.0.0.1:9',",
          '  ...options,',
          '})',
          'const unlocked = create({',
          '  async fetch(input, init) {',
          "    requests.push('unlocked ' + new URLSearchParams(String(init?.body)).get('refresh_token'))",
          '    sent()',
          '    await rotating',
          '    return tokens()',
          '  },',
          '  store: Store.from({',
          '    getItem: (key) => file.getItem(key),',
          "    lock: () => Promise.reject(new Error('Timed out on the lock.')),",
          '    removeItem: (key) => file.removeItem(key),',
          '    setItem: (key, value, options) => file.setItem(key, value, options),',
          '  }),',
          '})',
          'let first',
          'const locked = create({',
          '  async fetch(input, init) {',
          "    requests.push('locked ' + new URLSearchParams(String(init?.body)).get('refresh_token'))",
          '    if (first) return tokens()',
          '    first = unlocked.session.refresh()',
          '    await sending',
          "    return Response.json({ error: 'invalid_grant', error_description: 'invalid refresh token' }, { status: 400 })",
          '  },',
          '  store: file,',
          '})',
          'await Promise.all([unlocked.session.get(), locked.session.get()])',
          'const session = await locked.session.refresh().catch((error) => ({ error: error.code }))',
          'rotate()',
          'await first',
          'console.log(JSON.stringify({ error: session.error, refreshToken: session.refreshToken, requests }))',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })

    const result = ChildProcess.spawnSync(
      process.execPath,
      ['--input-type=module', '--no-experimental-global-navigator'],
      { encoding: 'utf8', input: output.outputFiles[0]!.text },
    )
    Fs.rmSync(directory, { force: true, recursive: true })

    expect(JSON.parse(result.stdout)).toMatchInlineSnapshot(`
      {
        "refreshToken": "refresh-token-1",
        "requests": [
          "locked refresh-token",
          "unlocked refresh-token",
          "locked refresh-token",
        ],
      }
    `)
  }, 20_000)

  test("revokes the new tokens of a refresh that another instance's sign-out overtook, and never the rotated token", async () => {
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]'
    const store = Store.memory()
    /** The value that the store holds under the session's key. */
    type Saved = { state: { session?: Session.Any | undefined } }
    /** Returns the session that the store holds. */
    const stored = async () =>
      ((await store.getItem(name)) as Saved | undefined)?.state.session
    const requests: string[] = []
    /** Returns an instance on a local Tempo node, whose token endpoint answers after the store empties. */
    const create = () =>
      Accounts.create({
        chain: 1337,
        clientId: 'https://app.example.com',
        async fetch(input, init) {
          const body = new URLSearchParams(String(init?.body))
          const { pathname } = new URL(String(input))
          requests.push(
            `${pathname} ${body.get('refresh_token') ?? body.get('token')}`,
          )
          if (pathname !== '/oauth2/token')
            return new Response(null, { status: 200 })
          // The other instance's sign-out empties the store while the refresh waits for its answer.
          await expect.poll(stored).toBeUndefined()
          return Response.json({
            access_token: 'access-token-1',
            expires_in: 3600,
            refresh_token: 'refresh-token-1',
            token_type: 'Bearer',
          })
        },
        store,
        url: 'http://127.0.0.1:9',
      })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const refreshing = create()
    const signingOut = create()
    await Promise.all([refreshing.session.get(), signingOut.session.get()])

    const [refreshed] = await Promise.all([
      refreshing.session.refresh(),
      signingOut.signOut(),
    ])

    expect(refreshed).toMatchInlineSnapshot(`undefined`)
    expect(requests).toMatchInlineSnapshot(`
      [
        "/oauth2/token refresh-token",
        "/oauth2/revoke refresh-token-1",
      ]
    `)
    expect(await stored()).toMatchInlineSnapshot(`undefined`)
  })

  test("revokes the refresh token that another instance's refresh saved right before a sign-out empties the store, and never the rotated token", async () => {
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]'
    const store = Store.memory()
    const requests: string[] = []
    // The empty write of the sign-out, which waits until the refresh saves its tokens.
    const saved = Promise.withResolvers<void>()
    const emptying = Promise.withResolvers<void>()
    /** Returns an instance on `store`, whose token endpoint answers once the sign-out read the store. */
    const create = (store: Store.Store) =>
      Accounts.create({
        chain: 1337,
        clientId: 'https://app.example.com',
        async fetch(input, init) {
          const body = new URLSearchParams(String(init?.body))
          const { pathname } = new URL(String(input))
          requests.push(
            `${pathname} ${body.get('refresh_token') ?? body.get('token')}`,
          )
          if (pathname !== '/oauth2/token')
            return new Response(null, { status: 200 })
          await emptying.promise
          return Response.json({
            access_token: 'access-token-1',
            expires_in: 3600,
            refresh_token: 'refresh-token-1',
            token_type: 'Bearer',
          })
        },
        store,
        url: 'http://127.0.0.1:9',
      })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const refreshing = create(store)
    const signingOut = create(
      Store.from({
        ...store,
        async setItem(key, value, options) {
          if (key === name) {
            emptying.resolve()
            await saved.promise
          }
          await store.setItem(key, value, options)
        },
      }),
    )
    await Promise.all([refreshing.session.get(), signingOut.session.get()])

    const refreshed = refreshing.session.refresh()
    await expect.poll(() => requests.length).toBe(1)
    const signedOut = signingOut.signOut()
    await refreshed
    saved.resolve()
    await signedOut

    expect(requests).toMatchInlineSnapshot(`
      [
        "/oauth2/token refresh-token",
        "/oauth2/revoke refresh-token-1",
      ]
    `)
    expect(await signingOut.session.get()).toMatchInlineSnapshot(`undefined`)
    await expect
      .poll(() => refreshing.session.status.get().status)
      .toBe('signedOut')
  })

  test("revokes no new token that another process received through the same rotation and revoked, after another instance's sign-out", async () => {
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]'
    const store = Store.memory()
    /** The value that the store holds under the session's key. */
    type Saved = { state: { session?: Session.Any | undefined } }
    /** Returns the session that the store holds. */
    const stored = async () =>
      ((await store.getItem(name)) as Saved | undefined)?.state.session
    const requests: string[] = []
    /** Returns an instance on a local Tempo node, whose token endpoint answers after the store empties. */
    const create = () =>
      Accounts.create({
        chain: 1337,
        clientId: 'https://app.example.com',
        async fetch(input, init) {
          const body = new URLSearchParams(String(init?.body))
          const { pathname } = new URL(String(input))
          requests.push(
            `${pathname} ${body.get('refresh_token') ?? body.get('token')}`,
          )
          if (pathname !== '/oauth2/token')
            return new Response(null, { status: 200 })
          // The other instance's sign-out empties the store while the refresh waits for its answer.
          await expect.poll(stored).toBeUndefined()
          // Another process on the store received the same new token through the rotation grace
          // period, and revoked it, so a second revocation would count as a reuse.
          await store.setItem(`${name}:revoked`, [
            Hash.sha256(Bytes.fromString('refresh-token-1'), { as: 'Hex' }),
          ])
          return Response.json({
            access_token: 'access-token-1',
            expires_in: 3600,
            refresh_token: 'refresh-token-1',
            token_type: 'Bearer',
          })
        },
        store,
        url: 'http://127.0.0.1:9',
      })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const refreshing = create()
    const signingOut = create()
    await Promise.all([refreshing.session.get(), signingOut.session.get()])

    const [refreshed] = await Promise.all([
      refreshing.session.refresh(),
      signingOut.signOut(),
    ])

    expect(refreshed).toMatchInlineSnapshot(`undefined`)
    expect(requests).toMatchInlineSnapshot(`
      [
        "/oauth2/token refresh-token",
      ]
    `)
    expect(await stored()).toMatchInlineSnapshot(`undefined`)
  })

  test('returns no superseded credentials when a deferred afterSignIn hook signs out during refresh', async () => {
    const requests: string[] = []
    let origin = ''
    let first = ''
    let second = ''
    const server = Http.createServer((request, response) => {
      const url = new URL(request.url!, origin)
      requests.push(`${request.method} ${url.pathname}`)
      response.setHeader('content-type', 'application/json')
      if (url.pathname === '/oauth2/token') {
        response.writeHead(200)
        return response.end(
          JSON.stringify({
            access_token: second,
            expires_in: 300,
            refresh_token: 'refresh-token-2',
            token_type: 'Bearer',
          }),
        )
      }
      response.writeHead(200)
      response.end(JSON.stringify({ ok: true }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    origin = `http://127.0.0.1:${port}`
    const name = `tempo-id:session:["${origin}","https://app.example.com",42431]`
    const jwt = (version: number) =>
      [
        { alg: 'RS256', typ: 'at+jwt' },
        { aud: [origin], iss: origin, sub: 'user_1', version },
      ]
        .map((part) =>
          Base64.fromString(JSON.stringify(part), { pad: false, url: true }),
        )
        .concat('signature')
        .join('.')
    first = jwt(1)
    second = jwt(2)
    try {
      const memory = Store.memory()
      const accounts = Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        plugins: [
          Plugin.from({
            hooks: {
              afterSignIn: async () => {
                await accounts.signOut()
              },
            },
            id: 'sign-out',
          }),
        ],
        store: memory,
        url: origin,
      })
      await memory.setItem(name, {
        state: {
          session: Session.from({
            accessToken: first,
            expiresAt: Date.now() + 1_000,
            refreshToken: 'refresh-token-1',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      })
      await accounts.session.get()

      const error = await accounts.session
        .fetch({ url: `${origin}/protected` })
        .catch((error: unknown) => error)

      expect({
        requests,
        session: await accounts.session.get(),
        signedOut: error instanceof Accounts.SignedOutError,
      }).toMatchInlineSnapshot(`
        {
          "requests": [
            "POST /oauth2/token",
            "POST /oauth2/revoke",
          ],
          "session": undefined,
          "signedOut": true,
        }
      `)
    } finally {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  })
})

describe('signOut', () => {
  test('types the result as `signInUrl` for a `returnTo`, `void` without one, and either for a `returnTo` that may be absent', () => {
    const accounts = Accounts.create({ clientId: 'tempo-example-web' })
    const returnTo = undefined as string | undefined
    // Uncalled, so no request goes out. Each one infers the call's own type.
    const calls = {
      either: () => accounts.signOut({ everywhere: true, returnTo }),
      none: () => accounts.signOut({ everywhere: true }),
      page: () => accounts.signOut({ everywhere: true, returnTo: '/' }),
    }
    type Resolved<key extends keyof typeof calls> = Awaited<
      ReturnType<(typeof calls)[key]>
    >
    type Result = { signInUrl?: string | undefined }

    expectTypeOf<Resolved<'page'>>().toEqualTypeOf<Result>()
    expectTypeOf<
      [Resolved<'none'>] extends [void] ? true : false
    >().toEqualTypeOf<true>()
    expectTypeOf<Resolved<'either'>>().toEqualTypeOf<Result | undefined>()
  })

  test('revokes the refresh token of a sign-out whose store is unreachable, such as a Redis that is down', async () => {
    const memory = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]'
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 3_600_000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const held = { down: false }
    const requests: string[] = []
    // A shared store whose server goes down after the session loads, such as Redis, rejects each call.
    const reject = () =>
      Promise.reject(new Error('GET failed with ECONNREFUSED.'))
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      fetch(input, init) {
        const token = new URLSearchParams(String(init?.body)).get('token')
        requests.push(`${new URL(String(input)).pathname} ${token}`)
        return Promise.resolve(new Response(null, { status: 200 }))
      },
      store: Store.from({
        getItem: (key) => (held.down ? reject() : memory.getItem(key)),
        lock: (_key, fn) => (held.down ? reject() : fn()),
        removeItem: (key) => (held.down ? reject() : memory.removeItem(key)),
        setItem: (key, value) =>
          held.down ? reject() : memory.setItem(key, value),
      }),
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()

    held.down = true
    const error = await accounts
      .signOut()
      .catch((error: Error) => error.message)

    expect({ error, requests }).toMatchInlineSnapshot(`
      {
        "error": "GET failed with ECONNREFUSED.",
        "requests": [
          "/oauth2/revoke refresh-token",
        ],
      }
    `)
  })

  test('settles signOut while a refresh receives no response, once the deadline of the refresh passes', async () => {
    const store = Store.memory()
    const requests: string[] = []
    // The server never answers a refresh, as over a stalled connection, and answers every other request.
    const server = Http.createServer((request, response) => {
      requests.push(request.url ?? '')
      if (request.url === '/oauth2/token') return
      response.end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const url = `http://127.0.0.1:${port}`
    await store.setItem(
      `tempo-id:session:${JSON.stringify([url, 'https://app.example.com', 1337])}`,
      {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() + 3_600_000,
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      store,
      url,
    })
    await accounts.session.get()

    const refreshed = accounts.session
      .refresh()
      .catch((error: Error) => error.message)
    await expect.poll(() => requests).toContain('/oauth2/token')
    const signedOut = await accounts.signOut().then(
      () => 'settled',
      (error: Error) => error.message,
    )

    server.closeAllConnections()
    server.close()

    expect({
      refreshed: await refreshed,
      requests,
      signedOut,
      status: accounts.session.status.get().status,
    }).toMatchInlineSnapshot(`
      {
        "refreshed": "Another sign-in or a sign-out completed while this sign-in was pending. Sign in again.",
        "requests": [
          "/oauth2/token",
        ],
        "signedOut": "The refresh received no response. Check the connection, and refresh again.",
        "status": "signedOut",
      }
    `)
  }, 40_000)

  const name =
    'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'

  /** Returns an instance whose `test.commit` commits a session after `before` resolves. */
  function create(store: Store.Store) {
    return Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      plugins: [
        Plugin.from({
          actions: (context) => ({
            async commit(
              session: Session.Any,
              before: Promise<void> = Promise.resolve(),
            ) {
              const change = context.session.change()
              await before
              await change.commit(session)
            },
          }),
          id: 'test',
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
  }

  const session = () =>
    Session.from({
      accessToken: 'access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      user: { email: 'user@example.com', id: 'user_1' },
    })

  test('revokes the last refresh token that the rotations name when its own rotation is pending, and never the rotated token', async () => {
    const store = Store.memory()
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch(input, init) {
        const token = new URLSearchParams(String(init?.body)).get('token')
        requests.push(`${new URL(String(input)).pathname} ${token}`)
        return Promise.resolve(new Response(null, { status: 200 }))
      },
      store,
      url: 'http://127.0.0.1:9',
    })
    await store.setItem(name, {
      state: {
        session: Session.from({ ...session(), refreshToken: 'refresh-token' }),
      },
      version: 0,
    })
    const digest = (token: string) =>
      Hash.sha256(Bytes.fromString(token), { as: 'Hex' })
    // Another tab refreshed twice, and its second refresh received no answer.
    await store.setItem(`${name}:rotated`, [
      { at: 1, from: digest('refresh-token'), to: 'refresh-token-1' },
      { at: 2, from: digest('refresh-token-1') },
    ])
    await accounts.session.get()

    await accounts.signOut()

    expect(requests).toMatchInlineSnapshot(`
      [
        "/oauth2/revoke refresh-token-1",
      ]
    `)
    expect(accounts.session.status.get().status).toMatchInlineSnapshot(
      `"signedOut"`,
    )
  })

  test("reads the saved session once before the revocation, in a sign-out of a new instance, as a CLI's logout runs", async () => {
    const memory = Store.memory()
    await create(memory).test.commit(
      Session.from({ ...session(), refreshToken: 'refresh-token' }),
    )
    // Each call names its entry by the suffix after the session's key, such as `get revoked`.
    const calls: string[] = []
    const entry = (key: string) =>
      key === name ? 'session' : key.slice(name.length + 1)
    const store = Store.from({
      getItem: (key) => {
        calls.push(`get ${entry(key)}`)
        return memory.getItem(key)
      },
      removeItem: (key) => {
        calls.push(`remove ${entry(key)}`)
        return memory.removeItem(key)
      },
      setItem: (key, value, options) => {
        calls.push(`set ${entry(key)}`)
        return memory.setItem(key, value, options)
      },
    })

    // Nothing listens at the URL, so the revocation rejects with a network error.
    await create(store)
      .signOut()
      .catch(() => undefined)

    // The new instance's first read holds the store's latest copy, so the sign-out reads the
    // session again only after it empties it, under the lock.
    expect(calls).toMatchInlineSnapshot(`
      [
        "set signed-out",
        "get session",
        "get chain",
        "get unanswered",
        "get revoked",
        "get rotated",
        "set session",
        "get session",
        "set unanswered",
      ]
    `)
  })

  test('keeps the signed-out mark of a sign-out that starts while a sign-in saves its session', async () => {
    const memory = Store.memory()
    // The sign-in's save waits until the sign-out starts. Later saves run at once.
    const held: (() => void)[] = []
    const store = Store.from({
      getItem: (key) => memory.getItem(key),
      removeItem: (key) => memory.removeItem(key),
      setItem: async (key, value, options) => {
        if (key === name && held.length === 0)
          await new Promise<void>((resolve) => held.push(resolve))
        return memory.setItem(key, value, options)
      },
    })
    const accounts = create(store)
    await accounts.session.get()

    const committed = accounts.test.commit(session())
    await expect.poll(() => held.length).toBe(1)
    // Nothing listens at the URL, so the logout rejects with a network error.
    const signedOut = accounts.signOut().catch(() => undefined)
    held[0]!()
    await Promise.all([committed, signedOut])

    expect(await memory.getItem(`${name}:signed-out`)).toMatchInlineSnapshot(
      `true`,
    )
  })

  test('empties the session of another instance on the store at once, without a page to post to it, as in React Native', async () => {
    const store = Store.memory()
    const accounts = create(store)
    const other = create(store)
    await accounts.test.commit(session())
    await other.session.get()

    await accounts.signOut()

    await expect.poll(() => other.session.status.get().status).toBe('signedOut')
    expect(await other.session.get()).toMatchInlineSnapshot(`undefined`)
  })

  describe("another instance's sign-in during a sign-out", () => {
    /**
     * Signs an instance out, and signs another instance on its store in while the server holds the
     * request at `options.held`. Returns the statuses and the session of the instance that signed out,
     * once both calls settle and the server answers with `options.status`.
     */
    async function run(options: {
      everywhere: boolean
      held: string
      kind?: 'local'
      overlap?: 'refusal' | 'signOut'
      status: number
    }) {
      const owner = Account.fromSecp256k1(Secp256k1.randomPrivateKey())
      const authorization = await owner.signKeyAuthorization(
        { address: owner.address, type: 'secp256k1' },
        {
          chainId: 1337n,
          expiry: Math.floor(Date.now() / 1000) + 60 * 60,
        },
      )
      const requests: string[] = []
      const arrived = Promise.withResolvers<void>()
      const answer = Promise.withResolvers<void>()
      const server = Http.createServer((request, response) => {
        requests.push(`${request.method} ${request.url}`)
        request.resume()
        if (request.url !== options.held) return void response.end()
        arrived.resolve()
        void answer.promise.then(() => {
          response.writeHead(options.status)
          response.end()
        })
      })
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      )
      const { port } = server.address() as AddressInfo
      const store = Store.memory()
      const create = () =>
        Accounts.create({
          chain: 1337,
          clientId: 'tempo-example-web',
          plugins: [
            Plugin.from({
              actions: (context) => ({
                // Resolves once each earlier run of the lock ends, such as an adoption's.
                idle: () => context.session.exclusive(async () => {}),
                /** Signs in with an account of the app's own, which holds no token of Tempo ID. */
                signInLocal: () =>
                  context.session.change().commit(
                    Session.from({
                      accessKey: {
                        account: '0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326',
                        chainId: 1337,
                        keyAuthorization: KeyAuthorization.toRpc(authorization),
                      },
                      address: '0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326',
                      kind: 'local',
                      revision: Date.now(),
                    }),
                  ),
                signIn: (user: string) =>
                  context.session.change().commit(
                    Session.from({
                      accessToken: `access-${user}`,
                      expiresAt: Date.now() + 3_600_000,
                      refreshToken: `refresh-${user}`,
                      user: { email: `${user}@example.com`, id: user },
                    }),
                  ),
              }),
              id: 'test',
            }),
          ],
          store,
          url: `http://127.0.0.1:${port}`,
        })
      const accounts = create()
      const other = create()

      try {
        await accounts.test.signIn('user_1')
        await expect
          .poll(() => other.session.status.get().session?.user.id)
          .toBe('user_1')
        const statuses: string[] = []
        accounts.session.status.subscribe((status) =>
          statuses.push(
            [status.status, status.session?.user?.id].filter(Boolean).join(' '),
          ),
        )

        const signedOut = accounts
          .signOut({ everywhere: options.everywhere })
          .catch(() => undefined)
        await arrived.promise
        await expect
          .poll(() => other.session.status.get().status)
          .toBe('signedOut')
        if (options.kind === 'local') await other.test.signInLocal()
        else await other.test.signIn('user_2')
        const post = store.connect!(
          `tempo-id:session:["http://127.0.0.1:${port}","tempo-example-web",1337]`,
          () => {},
        )
        if (options.overlap === 'refusal')
          post({ at: Date.now(), everywhere: true, id: 'peer', signOut: true })
        const second =
          options.overlap === 'signOut' ? accounts.signOut() : undefined
        answer.resolve()
        await Promise.all([signedOut, second])
        if (options.overlap === 'refusal') {
          await accounts.test.idle()
          expect(accounts.session.status.get().status).toMatchInlineSnapshot(
            `"signedOut"`,
          )
          post({ at: Date.now(), id: 'peer', refused: true, signOut: false })
          await expect
            .poll(() => accounts.session.status.get().status)
            .toBe('signedIn')
        }
        await accounts.test.idle()

        const session = await accounts.session.get()
        return {
          requests,
          session: session?.user?.id ?? session?.address,
          statuses,
        }
      } finally {
        server.closeAllConnections()
        await new Promise((resolve) => server.close(resolve))
      }
    }

    test('adopts the sign-in after a peer reports a late refusal', async () => {
      const result = await run({
        everywhere: false,
        held: '/oauth2/revoke',
        overlap: 'refusal',
        status: 200,
      })

      expect(result.session).toMatchInlineSnapshot(`"user_2"`)
    })

    test('revokes the new session when a second sign-out follows the peer sign-in', async () => {
      const result = await run({
        everywhere: false,
        held: '/oauth2/revoke',
        overlap: 'signOut',
        status: 200,
      })

      expect(result.session).toMatchInlineSnapshot(`undefined`)
      expect(result.requests).toMatchInlineSnapshot(`
        [
          "POST /oauth2/revoke",
          "POST /oauth2/revoke",
        ]
      `)
    })

    test('sets the session once the revocation of the sign-out settles', async () => {
      const result = await run({
        everywhere: false,
        held: '/oauth2/revoke',
        status: 200,
      })

      expect(result).toMatchInlineSnapshot(`
        {
          "requests": [
            "POST /oauth2/revoke",
          ],
          "session": "user_2",
          "statuses": [
            "signedOut",
            "signedIn user_2",
          ],
        }
      `)
    })

    test('sends no logout with `everywhere` after a sign-in of another user during the revocation, which holds the Tempo ID session, and sets its session', async () => {
      const result = await run({
        everywhere: true,
        held: '/oauth2/revoke',
        status: 200,
      })

      expect(result).toMatchInlineSnapshot(`
        {
          "requests": [
            "POST /oauth2/revoke",
          ],
          "session": "user_2",
          "statuses": [
            "signedOut",
            "signedIn user_2",
          ],
        }
      `)
    })

    test('sends the logout with `everywhere` after a sign-in without tokens during the revocation, which holds no Tempo ID session, and sets its session', async () => {
      const result = await run({
        everywhere: true,
        held: '/oauth2/revoke',
        kind: 'local',
        status: 200,
      })

      expect(result).toMatchInlineSnapshot(`
        {
          "requests": [
            "POST /oauth2/revoke",
            "POST /v1/auth/logout",
          ],
          "session": "0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326",
          "statuses": [
            "signedOut",
            "signedIn",
          ],
        }
      `)
    })

    test('sets the session after a logout with `everywhere` that Tempo ID refused, which ended no session', async () => {
      const result = await run({
        everywhere: true,
        held: '/v1/auth/logout',
        status: 403,
      })

      expect(result).toMatchInlineSnapshot(`
        {
          "requests": [
            "POST /oauth2/revoke",
            "POST /v1/auth/logout",
          ],
          "session": "user_2",
          "statuses": [
            "signedOut",
            "signedIn user_2",
          ],
        }
      `)
    })

    test('sets a session without tokens after a logout with `everywhere` that Tempo ID answered, which cannot end it', async () => {
      const result = await run({
        everywhere: true,
        held: '/v1/auth/logout',
        kind: 'local',
        status: 200,
      })

      expect(result).toMatchInlineSnapshot(`
        {
          "requests": [
            "POST /oauth2/revoke",
            "POST /v1/auth/logout",
          ],
          "session": "0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326",
          "statuses": [
            "signedOut",
            "signedIn",
          ],
        }
      `)
    })

    test('keeps the instance signed out after a logout with `everywhere` that Tempo ID answered, which can have ended the session', async () => {
      const result = await run({
        everywhere: true,
        held: '/v1/auth/logout',
        status: 200,
      })

      expect(result).toMatchInlineSnapshot(`
        {
          "requests": [
            "POST /oauth2/revoke",
            "POST /v1/auth/logout",
          ],
          "session": undefined,
          "statuses": [
            "signedOut",
          ],
        }
      `)
    })
  })

  test('keeps the signed-out mark of a sign-out that starts during a sign-in and ends the session after its commit', async () => {
    const memory = Store.memory()
    // The sign-out's read of the session waits until the sign-in commits. Later reads run at once.
    const held: (() => void)[] = []
    let holding = false
    const store = Store.from({
      getItem: async (key) => {
        if (key === name && holding && held.length === 0)
          await new Promise<void>((resolve) => held.push(resolve))
        return memory.getItem(key)
      },
      removeItem: (key) => memory.removeItem(key),
      setItem: (key, value, options) => memory.setItem(key, value, options),
    })
    const accounts = create(store)
    await accounts.session.get()
    holding = true

    const before = Promise.withResolvers<void>()
    const committed = accounts.test.commit(session(), before.promise)
    // Nothing listens at the URL, so the logout rejects with a network error.
    const signedOut = accounts.signOut().catch(() => undefined)
    await expect.poll(() => held.length).toBe(1)
    before.resolve()
    await committed
    held[0]!()
    await signedOut

    expect(await memory.getItem(`${name}:signed-out`)).toMatchInlineSnapshot(
      `true`,
    )
  })

  test('resolves `context.session.ended` once the sign-out that runs settles, and at once without one', async () => {
    const store = Store.memory()
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      plugins: [
        Plugin.from({
          actions: (context) => ({ ended: context.session.ended }),
          id: 'test',
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const idle = await accounts.test.ended()
    // Nothing listens at the URL, so the revocation receives no answer, and the sign-out saves its
    // refresh token for the next sign-out before it settles.
    const signedOut = accounts.signOut().catch(() => undefined)
    const ended = await accounts.test.ended()
    const unanswered = await store.getItem(`${name}:unanswered`)
    await signedOut

    expect(idle).toMatchInlineSnapshot(`false`)
    expect(ended).toMatchInlineSnapshot(`true`)
    expect(unanswered).toMatchInlineSnapshot(`
      [
        "refresh-token",
      ]
    `)
  })

  test('keeps the refresh token of a session that a plugin discards for the next sign-out, when the revocation receives no response', async () => {
    const store = Store.memory()
    const contexts: Plugin.Context[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      plugins: [
        Plugin.from({
          extend(_, context) {
            contexts.push(context)
            return {}
          },
          id: 'discard',
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    // A renewal that no change saved. Nothing listens at the URL, so its revocation receives no answer.
    contexts[0]!.session.discard(
      Session.from({
        accessToken: 'renewed-access-token',
        expiresAt: Date.now() + 60 * 60 * 1000,
        refreshToken: 'renewed-refresh-token',
        user: { email: 'user@example.com', id: 'user_1' },
      }),
    )
    await expect
      .poll(() => store.getItem(name + ':unanswered'), { timeout: 10_000 })
      .toEqual(['renewed-refresh-token'])
  })

  test('throws RequestError with status 0, and keeps the refresh token for the next sign-out, when the revocation receives no response', async () => {
    const store = Store.memory()
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      store,
      url: 'http://127.0.0.1:9',
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    // Nothing listens at the URL, so the revocation receives no answer.
    const error = await accounts.signOut().catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(
      `[Accounts.RequestError: The revocation received no response. Check the connection, and sign out again.]`,
    )
    expect((error as Accounts.RequestError).status).toMatchInlineSnapshot(`0`)
    expect(await accounts.session.get()).toMatchInlineSnapshot(`undefined`)
    expect(await store.getItem(`${name}:unanswered`)).toMatchInlineSnapshot(`
      [
        "refresh-token",
      ]
    `)
  })

  test('sends the revocation again at the next sign-out, after Ctrl+C ends a process during the first', async () => {
    const directory = await Fs.promises.mkdtemp(
      Path.join(Os.tmpdir(), 'accounts-'),
    )
    const path = Path.join(directory, 'store.json')
    const revoked: (string | null)[] = []
    // The server leaves the first revocation without an answer, as a connection that stalls does.
    const server = Http.createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        const body = new URLSearchParams(Buffer.concat(chunks).toString())
        revoked.push(body.get('token'))
        if (revoked.length > 1) response.end()
      })
    })
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve()),
    )
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const name = `tempo-id:session:${JSON.stringify([url, 'cli:acme-example', 42431])}`
    const store = Store.file(path)
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import * as Accounts from './Accounts.ts'",
          "import * as Store from './Store.ts'",
          'const accounts = Accounts.create({',
          '  chain: 42431,',
          "  clientId: 'cli:acme-example',",
          `  store: Store.file(${JSON.stringify(path)}),`,
          `  url: ${JSON.stringify(url)},`,
          '})',
          'await accounts.signOut()',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })

    const child = ChildProcess.spawn(process.execPath, ['--input-type=module'])
    const closed = new Promise<NodeJS.Signals | null>((resolve) =>
      child.on('close', (_, signal) => resolve(signal)),
    )
    child.stdin.end(output.outputFiles[0]!.text)
    await expect
      .poll(() => store.getItem(`${name}:unanswered`), { timeout: 10_000 })
      .toEqual(['refresh-token'])
    await expect.poll(() => revoked.length, { timeout: 10_000 }).toBe(1)
    child.kill('SIGINT')
    const signal = await closed
    // The lock file of the ended process counts as stale once it is older than 10 seconds.
    const past = new Date(Date.now() - 60_000)
    for (const file of await Fs.promises.readdir(directory))
      if (file.endsWith('.lock'))
        await Fs.promises.utimes(Path.join(directory, file), past, past)
    await Accounts.create({
      chain: 42431,
      clientId: 'cli:acme-example',
      store,
      url,
    }).signOut()
    const unanswered = await store.getItem(`${name}:unanswered`)
    server.closeAllConnections()
    server.close()
    await Fs.promises.rm(directory, { force: true, recursive: true })

    expect({ revoked, signal, unanswered }).toMatchInlineSnapshot(`
      {
        "revoked": [
          "refresh-token",
          "refresh-token",
        ],
        "signal": "SIGINT",
        "unanswered": undefined,
      }
    `)
  }, 30_000)

  test('stores the refresh token during its revocation when only the second empty write of the session succeeds', async () => {
    const memory = Store.memory()
    let failing = false
    let during: unknown
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      async fetch() {
        // The write runs beside the request, so the answer waits for it for at most a second.
        await expect
          .poll(async () => {
            during = await memory.getItem(`${name}:unanswered`)
            return during
          })
          .toBeDefined()
          .catch(() => undefined)
        return new Response(null, { status: 200 })
      },
      store: Store.from({
        ...memory,
        async setItem(key, value, options) {
          if (key === name && failing) {
            failing = false
            throw new Error('The store is busy.')
          }
          await memory.setItem(key, value, options)
        },
      }),
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: {
        session: Session.from({ ...session(), refreshToken: 'refresh-token' }),
      },
      version: 0,
    })
    await accounts.session.get()

    failing = true
    await accounts.signOut().catch(() => undefined)

    expect(during).toMatchInlineSnapshot(`
      [
        "refresh-token",
      ]
    `)
    expect(await memory.getItem(`${name}:unanswered`)).toMatchInlineSnapshot(
      `undefined`,
    )
  })

  test('keeps the refresh token of an unanswered revocation when another process without a shared lock replaces the entry meanwhile', async () => {
    const memory = Store.memory()
    const store = Store.from({ ...memory, local: undefined, lock: undefined })
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      async fetch() {
        await expect
          .poll(() => memory.getItem(`${name}:unanswered`))
          .toEqual(['refresh-token'])
          .catch(() => undefined)
        // The other process ends its own sign-out, whose answer empties the entry.
        await memory.removeItem(`${name}:unanswered`)
        return new Response(null, { status: 503 })
      },
      store,
      url: 'http://127.0.0.1:9',
    })
    await store.setItem(name, {
      state: {
        session: Session.from({ ...session(), refreshToken: 'refresh-token' }),
      },
      version: 0,
    })

    await accounts.signOut().catch(() => undefined)

    expect(await memory.getItem(`${name}:unanswered`)).toMatchInlineSnapshot(`
      [
        "refresh-token",
      ]
    `)
  })

  test('sends the revocation of a saved session again at the next sign-out, when the store refuses the unanswered entry', async () => {
    const memory = Store.memory()
    // The store refuses only the unanswered entry, such as at a full quota.
    const store = Store.from({
      getItem: (key) => memory.getItem(key),
      removeItem: (key) => memory.removeItem(key),
      setItem: (key, value, options) =>
        key === `${name}:unanswered`
          ? Promise.reject(new Error('The store is full.'))
          : memory.setItem(key, value, options),
    })
    const revocations: (string | null)[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        if (new URL(String(input)).pathname === '/oauth2/revoke')
          revocations.push(new URLSearchParams(String(init?.body)).get('token'))
        return globalThis.fetch(input, init)
      },
      store,
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    // Nothing listens at the URL, so each revocation receives no answer.
    await accounts.signOut().catch(() => undefined)
    const first = [...revocations]
    const error = await accounts.signOut().catch((error: unknown) => error)

    expect(await memory.getItem(`${name}:unanswered`)).toMatchInlineSnapshot(
      `undefined`,
    )
    expect(first).toMatchInlineSnapshot(`
      [
        "refresh-token",
      ]
    `)
    expect(revocations).toMatchInlineSnapshot(`
      [
        "refresh-token",
        "refresh-token",
      ]
    `)
    expect(error).toMatchInlineSnapshot(
      `[Accounts.RequestError: The revocation received no response. Check the connection, and sign out again.]`,
    )
  })

  test('retains no token of a session that the store still holds, when the store refuses the erase and the unanswered entry', async () => {
    const memory = Store.memory()
    // The store refuses each write, such as at a full quota, so it keeps the session.
    const store = Store.from({
      getItem: (key) => memory.getItem(key),
      removeItem: () => Promise.reject(new Error('The store is full.')),
      setItem: () => Promise.reject(new Error('The store is full.')),
    })
    const revocations: (string | null)[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        if (new URL(String(input)).pathname === '/oauth2/revoke')
          revocations.push(new URLSearchParams(String(init?.body)).get('token'))
        return globalThis.fetch(input, init)
      },
      store,
      url: 'http://127.0.0.1:9',
    })
    const stored = Session.from({
      accessToken: 'access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      refreshToken: 'refresh-token',
      user: { email: 'user@example.com', id: 'user_1' },
    })
    await memory.setItem(name, { state: { session: stored }, version: 0 })
    await accounts.session.get()

    // Nothing listens at the URL, so each revocation receives no answer.
    const first = await accounts.signOut().catch((error: unknown) => error)
    // Another context refreshes the session that the store still holds.
    await memory.setItem(name, {
      state: { session: { ...stored, refreshToken: 'rotated-refresh-token' } },
      version: 0,
    })
    await accounts.signOut().catch(() => undefined)

    expect(first).toMatchInlineSnapshot(`[Error: The store is full.]`)
    expect(revocations).toMatchInlineSnapshot(`
      [
        "refresh-token",
        "rotated-refresh-token",
      ]
    `)
  })

  test('sends the revocation of a saved session again at the next sign-out, when the store refuses the first erase and the unanswered entry', async () => {
    const memory = Store.memory()
    let refused = false
    // The store refuses the first write of the session, and each write of the unanswered entry. The
    // sign-out's second erase then succeeds, so the store holds the session no more.
    const write = (key: string) => {
      if (key === `${name}:unanswered`) return false
      if (key !== name || refused) return true
      refused = true
      return false
    }
    const store = Store.from({
      getItem: (key) => memory.getItem(key),
      removeItem: (key) =>
        write(key)
          ? memory.removeItem(key)
          : Promise.reject(new Error('The store is full.')),
      setItem: (key, value, options) =>
        write(key)
          ? memory.setItem(key, value, options)
          : Promise.reject(new Error('The store is full.')),
    })
    const revocations: (string | null)[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        if (new URL(String(input)).pathname === '/oauth2/revoke')
          revocations.push(new URLSearchParams(String(init?.body)).get('token'))
        return globalThis.fetch(input, init)
      },
      store,
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    // Nothing listens at the URL, so each revocation receives no answer.
    const first = await accounts.signOut().catch((error: unknown) => error)
    const erased = await memory.getItem(name)
    const error = await accounts.signOut().catch((error: unknown) => error)

    expect(first).toMatchInlineSnapshot(`[Error: The store is full.]`)
    expect(erased).toMatchInlineSnapshot(`
      {
        "state": {
          "session": undefined,
        },
        "version": 0,
      }
    `)
    expect(revocations).toMatchInlineSnapshot(`
      [
        "refresh-token",
        "refresh-token",
      ]
    `)
    expect(error).toMatchInlineSnapshot(
      `[Accounts.RequestError: The revocation received no response. Check the connection, and sign out again.]`,
    )
  })

  // Each restore commits after a sign-out with `everywhere` overtook it: after the logout received
  // no answer, or during the logout. Such a logout can have revoked the restore's token.
  const restores = [
    [
      'sends no revocation after the logout of `everywhere` received no answer',
      'after',
    ],
    [
      'sends no revocation once the logout of `everywhere` in progress receives no answer',
      'during',
    ],
  ] as const

  for (const [name, commit] of restores)
    test(`${name}, for a restore that the sign-out overtook`, async () => {
      const requests: string[] = []
      const answer = Promise.withResolvers<void>()
      const requested = Promise.withResolvers<void>()
      const committing = Promise.withResolvers<void>()
      // A first-party client ID, so the sign-out logs out, and a restore skips a revoked token.
      const accounts = Accounts.create({
        chain: 42431,
        clientId: 'client_test',
        // The logout leaves once `answer` resolves. Nothing listens at the URL, so it then receives
        // no answer.
        fetch: async (input, init) => {
          const { pathname } = new URL(String(input))
          if (pathname === '/oauth2/revoke') {
            const token = new URLSearchParams(String(init?.body)).get('token')
            requests.push(`${init?.method} ${pathname} ${token}`)
            return globalThis.fetch(input, init)
          }
          requests.push(`${init?.method} ${pathname}`)
          requested.resolve()
          await answer.promise
          return globalThis.fetch(input, init)
        },
        plugins: [
          Plugin.from({
            actions: (context) => ({
              async restore(session: Session.Any) {
                const change = context.session.change({ restore: true })
                await committing.promise
                await change.commit(session)
              },
            }),
            id: 'test',
          }),
        ],
        store: Store.memory(),
        url: 'http://127.0.0.1:9',
      })

      const restore = accounts.test
        .restore(
          Session.from({
            ...session(),
            refreshToken: 'restore-refresh-token',
          }),
        )
        .then(
          () => 'resolved',
          () => 'rejected',
        )
      const signOut = accounts.signOut({ everywhere: true }).then(
        () => 'resolved',
        () => 'rejected',
      )
      await requested.promise
      if (commit === 'after') {
        answer.resolve()
        await signOut
      }
      committing.resolve()
      answer.resolve()
      const result = { restore: await restore, signOut: await signOut }

      expect(requests).toMatchInlineSnapshot(`
        [
          "POST /v1/auth/logout",
        ]
      `)
      expect(result).toMatchInlineSnapshot(`
        {
          "restore": "rejected",
          "signOut": "rejected",
        }
      `)
    })

  test('keeps the refresh token of a restore that the sign-out overtook for the next sign-out, when its revocation receives no response', async () => {
    const memory = Store.memory()
    // Nothing listens at the URL, so a revocation that goes there receives no answer.
    let listens = false
    const requests: string[] = []
    const committing = Promise.withResolvers<void>()
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: async (input, init) => {
        const { pathname } = new URL(String(input))
        const token = new URLSearchParams(String(init?.body)).get('token')
        requests.push(`${init?.method} ${pathname} ${token}`)
        if (listens) return new Response(null, { status: 200 })
        return globalThis.fetch(input, init)
      },
      plugins: [
        Plugin.from({
          actions: (context) => ({
            async restore(session: Session.Any) {
              const change = context.session.change({ restore: true })
              await committing.promise
              await change.commit(session)
            },
          }),
          id: 'test',
        }),
      ],
      store: memory,
      url: 'http://127.0.0.1:9',
    })

    const restore = accounts.test
      .restore(
        Session.from({
          ...session(),
          refreshToken: 'restore-refresh-token',
        }),
      )
      .then(
        () => undefined,
        (error: unknown) => error,
      )
    await accounts.signOut()
    committing.resolve()
    const error = await restore
    const unanswered = await memory.getItem(`${name}:unanswered`)
    listens = true
    await accounts.signOut()

    // Only the restore holds its token. Without the entry, no later sign-out sends its revocation
    // again, and Tempo ID accepts it until it expires.
    expect(error).toMatchInlineSnapshot(
      `[Accounts.RequestError: The revocation received no response. Check the connection, and sign out again.]`,
    )
    expect(unanswered).toMatchInlineSnapshot(`
      [
        "restore-refresh-token",
      ]
    `)
    expect(requests).toMatchInlineSnapshot(`
      [
        "POST /oauth2/revoke restore-refresh-token",
        "POST /oauth2/revoke restore-refresh-token",
      ]
    `)
    expect(await memory.getItem(`${name}:unanswered`)).toMatchInlineSnapshot(
      `undefined`,
    )
  })

  test('keeps the stored session out of a reload that waits for a save, after a sign-out whose read of the store started before the save', async () => {
    const memory = Store.memory()
    // The reads and the writes of the session in the store that wait, in the order of their calls.
    // A read returns the value at its call, and a write changes the store, at its release.
    const reads: (() => void)[] = []
    const writes: (() => void)[] = []
    let holds: 'all' | 'none' | 'writes' = 'none'
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        const { pathname } = new URL(String(input))
        const token = new URLSearchParams(String(init?.body)).get('token')
        requests.push(`${init?.method} ${pathname} ${token}`)
        return Promise.resolve(new Response(null, { status: 200 }))
      },
      plugins: [
        Plugin.from({
          actions: (context) => ({
            reload: () => context.session.reload(),
            update: (session: Session.Any) =>
              context.session.change({ update: true }).commit(session),
          }),
          id: 'test',
        }),
      ],
      store: Store.from({
        async getItem(key) {
          const value = await memory.getItem(key)
          if (holds === 'all' && key === name)
            await new Promise<void>((resolve) => reads.push(resolve))
          return value
        },
        removeItem: (key) => memory.removeItem(key),
        async setItem(key, value) {
          if (holds !== 'none' && key === name)
            await new Promise<void>((resolve) => writes.push(resolve))
          await memory.setItem(key, value)
        },
      }),
      url: 'http://127.0.0.1:9',
    })
    const signedIn = Session.from({
      ...session(),
      refreshToken: 'refresh-token',
    })
    await memory.setItem(name, { state: { session: signedIn }, version: 0 })
    await accounts.session.get()

    // The sign-out reads the store before it empties the session.
    holds = 'all'
    const signOut = accounts.signOut()
    await expect.poll(() => reads.length).toBe(1)
    holds = 'writes'
    // A save of the same tokens starts, such as one that keeps the session's account, and the
    // reload waits for it.
    const update = accounts.test.update({ ...signedIn, accessToken: 'later' })
    await expect.poll(() => writes.length).toBe(1)
    const reload = accounts.test.reload()
    // The sign-out's read completes, then the save. The sign-out empties the session, and its
    // empty write follows the save. A reload that read the store between the two writes, and
    // counted the sign-out as no change since, would set the stored session again.
    reads[0]!()
    writes[0]!()
    await expect.poll(() => writes.length).toBe(2)
    writes[1]!()
    await Promise.all([reload, signOut, update])

    expect({
      status: accounts.session.status.get().status,
      stored: await memory.getItem(name),
    }).toMatchInlineSnapshot(`
      {
        "status": "signedOut",
        "stored": {
          "state": {
            "session": undefined,
          },
          "version": 0,
        },
      }
    `)
    expect(requests).toMatchInlineSnapshot(`
      [
        "POST /oauth2/revoke refresh-token",
      ]
    `)
  })

  test("keeps another context's later tokens out of a reload that waits for the empty write of a sign-out, and revokes them", async () => {
    const memory = Store.memory()
    // The writes of the session in the store that wait, in the order of their calls.
    const writes: (() => void)[] = []
    let holds = false
    // The session that another context saves right after the next write of the session.
    let saves: Session.Any | undefined
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        const { pathname } = new URL(String(input))
        const token = new URLSearchParams(String(init?.body)).get('token')
        requests.push(`${init?.method} ${pathname} ${token}`)
        return Promise.resolve(new Response(null, { status: 200 }))
      },
      plugins: [
        Plugin.from({
          actions: (context) => ({
            reload: () => context.session.reload(),
          }),
          id: 'test',
        }),
      ],
      store: Store.from({
        getItem: (key) => memory.getItem(key),
        removeItem: (key) => memory.removeItem(key),
        async setItem(key, value) {
          if (holds && key === name)
            await new Promise<void>((resolve) => writes.push(resolve))
          await memory.setItem(key, value)
          if (!saves || key !== name) return
          await memory.setItem(name, { state: { session: saves }, version: 0 })
          saves = undefined
        },
      }),
      url: 'http://127.0.0.1:9',
    })
    const signedIn = Session.from({
      ...session(),
      refreshToken: 'refresh-token',
    })
    await memory.setItem(name, { state: { session: signedIn }, version: 0 })
    await accounts.session.get()

    // The sign-out empties the session, and the reload waits for its empty write.
    holds = true
    const signOut = accounts.signOut()
    await expect.poll(() => writes.length).toBe(1)
    holds = false
    const reload = accounts.test.reload()
    // Another tab's refresh saves the session's later tokens after the empty write, before the
    // reload and the sign-out read the store.
    saves = Session.from({
      ...signedIn,
      expiresAt: signedIn.expiresAt + 1,
      refreshToken: 'later-refresh-token',
    })
    writes[0]!()
    const reloaded = await reload
    await signOut

    expect({
      reloaded,
      status: accounts.session.status.get().status,
      stored: await memory.getItem(name),
    }).toMatchInlineSnapshot(`
      {
        "reloaded": undefined,
        "status": "signedOut",
        "stored": {
          "state": {
            "session": undefined,
          },
          "version": 0,
        },
      }
    `)
    // The first token is rotated, so the sign-out revokes its successor.
    expect(requests).toMatchInlineSnapshot(`
      [
        "POST /oauth2/revoke later-refresh-token",
      ]
    `)
  })

  test('revokes the refresh token of a sign-in of another user that commits during the read of the store, in the sign-out that empties its session', async () => {
    const memory = Store.memory()
    // The reads of the session that the store holds, in the order of their calls. Each one returns
    // the value at its call, at its release.
    const reads: (() => void)[] = []
    let holds = false
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        const { pathname } = new URL(String(input))
        const token = new URLSearchParams(String(init?.body)).get('token')
        requests.push(`${init?.method} ${pathname} ${token}`)
        return Promise.resolve(new Response(null, { status: 200 }))
      },
      plugins: [
        Plugin.from({
          actions: (context) => ({
            commit: (session: Session.Any) =>
              context.session.change().commit(session),
          }),
          id: 'test',
        }),
      ],
      store: Store.from({
        async getItem(key) {
          const value = await memory.getItem(key)
          if (holds && key === name)
            await new Promise<void>((resolve) => reads.push(resolve))
          return value
        },
        removeItem: (key) => memory.removeItem(key),
        setItem: (key, value) => memory.setItem(key, value),
      }),
      url: 'http://127.0.0.1:9',
    })
    // After a change in the instance, such as this sign-in, a sign-out reads the store again.
    await accounts.test.commit(
      Session.from({ ...session(), refreshToken: 'refresh-token' }),
    )
    await accounts.session.get()

    // The sign-out reads the store before it empties the session.
    holds = true
    const signOut = accounts.signOut()
    await expect.poll(() => reads.length).toBe(1)
    holds = false
    // The sign-in of another user saves its session during that read, and revokes the token of the
    // session that it replaced.
    await accounts.test.commit(
      Session.from({
        ...session(),
        refreshToken: 'other-refresh-token',
        user: { email: 'other@example.com', id: 'user_2' },
      }),
    )
    reads[0]!()
    await signOut

    // The sign-out empties the session of the sign-in, so it revokes that session's token, which
    // nothing else holds.
    expect(requests).toMatchInlineSnapshot(`
      [
        "POST /oauth2/revoke refresh-token",
        "POST /oauth2/revoke other-refresh-token",
      ]
    `)
    expect({
      status: accounts.session.status.get().status,
      stored: await memory.getItem(name),
    }).toMatchInlineSnapshot(`
      {
        "status": "signedOut",
        "stored": {
          "state": {
            "session": undefined,
          },
          "version": 0,
        },
      }
    `)
  })

  test('revokes the later refresh token that the store holds, after a reload that sets an earlier one during the read of the store', async () => {
    const memory = Store.memory()
    // The reads of the session that the store holds, in the order of their calls. Each one returns
    // the value at its call, at its release.
    const reads: (() => void)[] = []
    let holds = false
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        const { pathname } = new URL(String(input))
        const token = new URLSearchParams(String(init?.body)).get('token')
        requests.push(`${init?.method} ${pathname} ${token}`)
        return Promise.resolve(new Response(null, { status: 200 }))
      },
      plugins: [
        Plugin.from({
          actions: (context) => ({
            reload: () => context.session.reload(),
          }),
          id: 'test',
        }),
      ],
      store: Store.from({
        async getItem(key) {
          const value = await memory.getItem(key)
          if (holds && key === name)
            await new Promise<void>((resolve) => reads.push(resolve))
          return value
        },
        removeItem: (key) => memory.removeItem(key),
        setItem: (key, value) => memory.setItem(key, value),
      }),
      url: 'http://127.0.0.1:9',
    })
    const signedIn = session()
    await memory.setItem(name, { state: { session: signedIn }, version: 0 })
    await accounts.session.get()

    // Another tab's refresh saves the session's second tokens, which the reload reads.
    holds = true
    await memory.setItem(name, {
      state: {
        session: Session.from({
          ...signedIn,
          expiresAt: signedIn.expiresAt + 1,
          refreshToken: 'second-refresh-token',
        }),
      },
      version: 0,
    })
    const reload = accounts.test.reload()
    await expect.poll(() => reads.length).toBe(1)
    // Its next refresh rotates that token, and saves the third tokens, which the sign-out reads.
    await memory.setItem(name, {
      state: {
        session: Session.from({
          ...signedIn,
          expiresAt: signedIn.expiresAt + 2,
          refreshToken: 'third-refresh-token',
        }),
      },
      version: 0,
    })
    const signOut = accounts.signOut()
    await expect.poll(() => reads.length).toBe(2)
    holds = false
    // The reload sets the second tokens during the sign-out's read.
    reads[0]!()
    await reload
    reads[1]!()
    await signOut

    // The second token is rotated, so its revocation counts as a reuse. The sign-out empties the
    // store, so nothing else revokes the third.
    expect(requests).toMatchInlineSnapshot(`
      [
        "POST /oauth2/revoke third-refresh-token",
      ]
    `)
    expect(await memory.getItem(name)).toMatchInlineSnapshot(`
      {
        "state": {
          "session": undefined,
        },
        "version": 0,
      }
    `)
  })

  test('revokes the refresh token of the stored session too, after a sign-in of another user whose save fails after the read of the store', async () => {
    const memory = Store.memory()
    // The reads and the writes of the session in the store, in the order of their calls. A read
    // returns the value at its call, at its release. A write fails at its release.
    const reads: (() => void)[] = []
    const writes: (() => void)[] = []
    let holds = false
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        const { pathname } = new URL(String(input))
        const token = new URLSearchParams(String(init?.body)).get('token')
        requests.push(`${init?.method} ${pathname} ${token}`)
        return Promise.resolve(new Response(null, { status: 200 }))
      },
      plugins: [
        Plugin.from({
          actions: (context) => ({
            commit: (session: Session.Any) =>
              context.session.change().commit(session),
          }),
          id: 'test',
        }),
      ],
      store: Store.from({
        async getItem(key) {
          const value = await memory.getItem(key)
          if (holds && key === name)
            await new Promise<void>((resolve) => reads.push(resolve))
          return value
        },
        removeItem: (key) => memory.removeItem(key),
        async setItem(key, value) {
          if (holds && key === name) {
            await new Promise<void>((resolve) => writes.push(resolve))
            throw new Error('The store refused the write.')
          }
          await memory.setItem(key, value)
        },
      }),
      url: 'http://127.0.0.1:9',
    })
    await accounts.test.commit(
      Session.from({ ...session(), refreshToken: 'refresh-token' }),
    )
    await accounts.session.get()

    // The sign-out reads the store before it empties the session.
    holds = true
    const signOut = accounts.signOut()
    await expect.poll(() => reads.length).toBe(1)
    // The sign-in of another user sets its session during that read. Its save is in progress when
    // the read completes, and fails after it.
    const signIn = accounts.test
      .commit(
        Session.from({
          ...session(),
          refreshToken: 'other-refresh-token',
          user: { email: 'other@example.com', id: 'user_2' },
        }),
      )
      .then(
        () => undefined,
        (error: unknown) => error,
      )
    await expect.poll(() => writes.length).toBe(1)
    reads[0]!()
    holds = false
    writes[0]!()
    const [error] = await Promise.all([signIn, signOut])

    // No store holds the failed sign-in's session, so its refresh token ends beside its rejection.
    // The sign-in revokes no session that it replaced, and the sign-out revokes the stored one.
    expect(error).toMatchInlineSnapshot(`[Error: The store refused the write.]`)
    expect(requests).toMatchInlineSnapshot(`
      [
        "POST /oauth2/revoke other-refresh-token",
        "POST /oauth2/revoke refresh-token",
      ]
    `)
    expect(await memory.getItem(name)).toMatchInlineSnapshot(`
      {
        "state": {
          "session": undefined,
        },
        "version": 0,
      }
    `)
  })

  test('throws RequestError with status 0 when the logout of `everywhere` receives no response', async () => {
    const store = Store.memory()
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'client_test',
      store,
      url: 'http://127.0.0.1:9',
    })
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","client_test",42431]',
      {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    await accounts.session.get()

    // Nothing listens at the URL, so the revocation and the logout receive no answer.
    const error = await accounts
      .signOut({ everywhere: true })
      .catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(
      `[Accounts.RequestError: The logout received no response. Check the connection, and sign out again.]`,
    )
    expect((error as Accounts.RequestError).status).toMatchInlineSnapshot(`0`)
  })

  test('sends one revocation and one logout for two calls of `everywhere` at once, as two clicks of a sign-out button', async () => {
    const store = Store.memory()
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'client_test',
      fetch: (input, init) => {
        requests.push(`${init?.method} ${new URL(String(input)).pathname}`)
        return globalThis.fetch(input, init)
      },
      store,
      url: 'http://127.0.0.1:9',
    })
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","client_test",42431]',
      {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    await accounts.session.get()

    // Nothing listens at the URL, so both calls reject with the one logout's error.
    const results = await Promise.allSettled([
      accounts.signOut({ everywhere: true }),
      accounts.signOut({ everywhere: true }),
    ])

    expect(requests).toMatchInlineSnapshot(`
      [
        "POST /oauth2/revoke",
        "POST /v1/auth/logout",
      ]
    `)
    expect(results.map((result) => result.status)).toMatchInlineSnapshot(`
      [
        "rejected",
        "rejected",
      ]
    `)
  })

  test('resolves the sign-in page of the one logout for two calls of `everywhere` with `returnTo` at once, as two clicks of a sign-out button', async () => {
    const requests: string[] = []
    // Tempo ID answers the revocation, and the logout with the sign-in page of its handoff.
    const server = Http.createServer((request, response) => {
      const parsed = new URL(
        request.url ?? '/',
        `http://${request.headers.host}`,
      )
      requests.push(`${request.method} ${parsed.pathname}`)
      response.setHeader('content-type', 'application/json')
      if (parsed.pathname !== '/v1/auth/logout') return response.end('{}')
      response.end(
        JSON.stringify({
          sign_in_url:
            'https://tempo.example/login?handoff=state&return_to=https%3A%2F%2Fwallet.example%2F',
          signed_out: true,
        }),
      )
    })
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve()),
    )
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const store = Store.memory()
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'client_test',
      store,
      url,
    })
    await store.setItem(`tempo-id:session:["${url}","client_test",42431]`, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    try {
      // Each click passes its result to `redirect.login`, so each one needs the sign-in page. A
      // call with another `returnTo` gets no page, since the page returns to the first one's.
      const results = await Promise.all([
        accounts.signOut({
          everywhere: true,
          returnTo: 'https://wallet.example/',
        }),
        accounts.signOut({
          everywhere: true,
          returnTo: 'https://wallet.example/',
        }),
        accounts.signOut({
          everywhere: true,
          returnTo: 'https://wallet.example/settings',
        }),
      ])

      expect({ requests, results }).toMatchInlineSnapshot(`
        {
          "requests": [
            "POST /oauth2/revoke",
            "POST /v1/auth/logout",
          ],
          "results": [
            {
              "signInUrl": "https://tempo.example/login?handoff=state&return_to=https%3A%2F%2Fwallet.example%2F",
            },
            {
              "signInUrl": "https://tempo.example/login?handoff=state&return_to=https%3A%2F%2Fwallet.example%2F",
            },
            {},
          ],
        }
      `)
    } finally {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  })

  test('reads the revoked digests and the unanswered entry once, beside the session, and writes each once after the revocations', async () => {
    const memory = Store.memory()
    const calls: string[] = []
    const entry = (key: string) => key.slice(name.length) || 'session'
    const store = Store.from({
      async getItem(key) {
        calls.push(`getItem ${entry(key)}`)
        return memory.getItem(key)
      },
      async removeItem(key) {
        calls.push(`removeItem ${entry(key)}`)
        return memory.removeItem(key)
      },
      async setItem(key, value) {
        calls.push(`setItem ${entry(key)}`)
        return memory.setItem(key, value)
      },
    })
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      store,
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    // An earlier sign-out's revocation that received no answer.
    await memory.setItem(`${name}:unanswered`, ['earlier-refresh-token'])
    await accounts.session.get()
    calls.length = 0

    // Nothing listens at the URL, so the revocations and the logout receive no answer.
    const error = await accounts.signOut().catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(
      `[Accounts.RequestError: The revocation received no response. Check the connection, and sign out again.]`,
    )
    expect(calls).toMatchInlineSnapshot(`
      [
        "setItem :signed-out",
        "getItem session",
        "getItem :unanswered",
        "getItem :revoked",
        "getItem :rotated",
        "setItem session",
        "getItem session",
        "setItem :unanswered",
      ]
    `)
    expect(await memory.getItem(`${name}:unanswered`)).toMatchInlineSnapshot(`
      [
        "earlier-refresh-token",
        "refresh-token",
      ]
    `)
  })
  test('ends the session of an instance in a worker at a sign-out of another context on its store', async () => {
    // Each instance stands for a browser worker on the origin's store, which has no `connect`, as
    // IndexedDB. A worker has no `document`, so only the channel tells it of the other's sign-out.
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import * as Accounts from './Accounts.ts'",
          "import * as Session from './Session.ts'",
          "import * as Store from './Store.ts'",
          'globalThis.WorkerGlobalScope = class {}',
          // Resolves once the instance's machine reaches a snapshot that `done` accepts.
          'const until = (accounts, done) => new Promise((resolve) => {',
          '  const subscription = accounts.session.actor.subscribe((snapshot) => {',
          '    if (!done(snapshot)) return',
          '    subscription.unsubscribe()',
          '    resolve()',
          '  })',
          '  if (done(accounts.session.actor.getSnapshot())) resolve()',
          '})',
          'const memory = Store.memory()',
          'const store = Store.from({',
          '  getItem: (key) => memory.getItem(key),',
          '  removeItem: (key) => memory.removeItem(key),',
          '  setItem: (key, value) => memory.setItem(key, value),',
          '})',
          'await store.setItem(\'tempo-id:session:["http://127.0.0.1:9","tempo-wallet",1337]\', {',
          "  state: { session: Session.from({ accessToken: 'access-token', expiresAt: Date.now() + 3600000, refreshToken: 'refresh-token', user: { email: 'user@example.com', id: 'user_1' } }) },",
          '  version: 0,',
          '})',
          'const fetch = async () => new Response(null, { status: 200 })',
          'const create = async () => {',
          "  const accounts = Accounts.create({ chain: 1337, clientId: 'tempo-wallet', fetch, store, url: 'http://127.0.0.1:9' })",
          '  await accounts.session.get()',
          '  return accounts',
          '}',
          'const a = await create()',
          'const b = await create()',
          'const before = b.session.status.get().status',
          "const signedOut = until(b, (snapshot) => snapshot.matches('signedOut'))",
          'await a.signOut()',
          'await signedOut',
          'console.log(JSON.stringify({ after: b.session.status.get().status, before, session: (await b.session.get()) ?? null }))',
          'process.exit(0)',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })

    const result = ChildProcess.spawnSync(
      process.execPath,
      ['--input-type=module'],
      { encoding: 'utf8', input: output.outputFiles[0]!.text, timeout: 15_000 },
    )

    expect(JSON.parse(result.stdout)).toMatchInlineSnapshot(`
      {
        "after": "signedOut",
        "before": "signedIn",
        "session": null,
      }
    `)
  }, 20_000)
  test("ends another tab's session on a local store only once its logout with `everywhere` succeeded", async () => {
    // Each instance stands for a tab with its own `Store.memory`, as on a page, so a tab's sign-out
    // cannot empty the other's session. A logout that Tempo ID refuses revoked no token, so the
    // other tab keeps its session, and its own sign-out revokes it.
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import * as Accounts from './Accounts.ts'",
          "import * as Session from './Session.ts'",
          "import * as Store from './Store.ts'",
          "globalThis.document = { cookie: '' }",
          // Resolves once the instance's machine reaches a snapshot that `done` accepts.
          'const until = (accounts, done) => new Promise((resolve) => {',
          '  const subscription = accounts.session.actor.subscribe((snapshot) => {',
          '    if (!done(snapshot)) return',
          '    subscription.unsubscribe()',
          '    resolve()',
          '  })',
          '  if (done(accounts.session.actor.getSnapshot())) resolve()',
          '})',
          'const run = async (clientId, status) => {',
          '  const revoked = []',
          '  const fetch = async (input, init) => {',
          '    const { pathname } = new URL(String(input))',
          "    if (pathname === '/oauth2/revoke') revoked.push(new URLSearchParams(String(init.body)).get('token'))",
          "    if (pathname === '/v1/auth/logout') return Response.json({}, { status })",
          '    return new Response(null, { status: 200 })',
          '  }',
          '  const create = async (refreshToken) => {',
          '    const store = Store.memory()',
          '    await store.setItem(`tempo-id:session:["http://127.0.0.1:9","${clientId}",1337]`, {',
          "      state: { session: Session.from({ accessToken: 'access-token', expiresAt: Date.now() + 3600000, refreshToken, user: { email: 'user@example.com', id: 'user_1' } }) },",
          '      version: 0,',
          '    })',
          "    const accounts = Accounts.create({ chain: 1337, clientId, fetch, store, url: 'http://127.0.0.1:9' })",
          '    await accounts.session.get()',
          '    return accounts',
          '  }',
          "  const a = await create('refresh-a')",
          "  const b = await create('refresh-b')",
          // The other tab signs out at the end of a logout that succeeded, and counts one that Tempo
          // ID refused.
          "  const received = until(b, (snapshot) => status === 200 ? snapshot.matches('signedOut') : snapshot.context.logouts.refused > 0)",
          '  await a.signOut({ everywhere: true }).catch(() => undefined)',
          '  await received',
          '  const kept = (await b.session.get())?.refreshToken',
          '  await b.signOut().catch(() => undefined)',
          '  return { kept, revoked }',
          '}',
          "const refused = await run('tempo-wallet', 403)",
          "const succeeded = await run('tempo-cash', 200)",
          'console.log(JSON.stringify({ refused, succeeded }))',
          'process.exit(0)',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })

    const result = ChildProcess.spawnSync(
      process.execPath,
      ['--input-type=module'],
      { encoding: 'utf8', input: output.outputFiles[0]!.text },
    )

    expect(JSON.parse(result.stdout)).toMatchInlineSnapshot(`
      {
        "refused": {
          "kept": "refresh-b",
          "revoked": [
            "refresh-a",
            "refresh-b",
          ],
        },
        "succeeded": {
          "revoked": [
            "refresh-a",
          ],
        },
      }
    `)
  }, 20_000)
  test("signs out another instance on the page's `Store.memory` at a sign-out without `everywhere`, and overtakes its sign-in, but not another tab's sign-in", async () => {
    // Two instances of the page share one `Store.memory`, and a third stands for another tab, whose
    // own store holds no session while it signs in. The sign-out ends the session that the page's
    // instances share, so it overtakes the sign-in of the other instance on the store, and runs its
    // hooks. It ends no session of the other tab's store, so that tab's sign-in stays. A page outside
    // a secure context, such as one on `http:`, has no `crypto.randomUUID`, and behaves the same.
    // A store without `connect` cannot tell the instance on it from the other tab, so the sign-out
    // overtakes both sign-ins.
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import * as Accounts from './Accounts.ts'",
          "import * as Plugin from './Plugin.ts'",
          "import * as Session from './Session.ts'",
          "import * as Store from './Store.ts'",
          "globalThis.document = { cookie: '' }",
          'const fetch = async () => new Response(null, { status: 200 })',
          'const run = async (clientId, memory = () => Store.memory()) => {',
          '  const signedOut = { b: 0, c: 0 }',
          '  const create = (id, store) => Accounts.create({',
          '    chain: 1337,',
          '    clientId,',
          '    fetch,',
          '    plugins: [',
          '      Plugin.from({',
          '        actions: (context) => ({ change: () => context.session.change({ signIn: true }) }),',
          '        hooks: { afterSignOut: () => { if (id) signedOut[id]++ } },',
          "        id: 'tab',",
          '      }),',
          '    ],',
          '    store,',
          "    url: 'http://127.0.0.1:9',",
          '  })',
          '  const shared = memory()',
          '  await shared.setItem(`tempo-id:session:["http://127.0.0.1:9","${clientId}",1337]`, {',
          "    state: { session: Session.from({ accessToken: 'access-token', expiresAt: Date.now() + 3600000, refreshToken: 'refresh-token', user: { email: 'user@example.com', id: 'user_1' } }) },",
          '    version: 0,',
          '  })',
          '  const a = create(undefined, shared)',
          "  const b = create('b', shared)",
          "  const c = create('c', memory())",
          '  await Promise.all([a.session.get(), b.session.get(), c.session.get()])',
          '  const pending = { b: b.tab.change(), c: c.tab.change() }',
          '  await a.signOut()',
          // The page's channel delivers in a later task than the store's `connect`.
          '  await new Promise((resolve) => setTimeout(resolve, 100))',
          '  return {',
          '    overtaken: { b: pending.b.overtaken(), c: pending.c.overtaken() },',
          '    session: { b: (await b.session.get())?.refreshToken ?? null },',
          '    signedOut,',
          '  }',
          '}',
          "const secure = await run('tempo-wallet')",
          "const connectless = await run('tempo-id', () => ({ ...Store.memory(), connect: undefined }))",
          "Object.defineProperty(crypto, 'randomUUID', { configurable: true, value: undefined })",
          "const insecure = await run('tempo-cash')",
          'console.log(JSON.stringify({ connectless, insecure, secure }))',
          'process.exit(0)',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })

    const result = ChildProcess.spawnSync(
      process.execPath,
      ['--input-type=module'],
      { encoding: 'utf8', input: output.outputFiles[0]!.text, timeout: 15_000 },
    )

    expect(JSON.parse(result.stdout)).toMatchInlineSnapshot(`
      {
        "connectless": {
          "overtaken": {
            "b": true,
            "c": true,
          },
          "session": {
            "b": null,
          },
          "signedOut": {
            "b": 1,
            "c": 1,
          },
        },
        "insecure": {
          "overtaken": {
            "b": true,
            "c": false,
          },
          "session": {
            "b": null,
          },
          "signedOut": {
            "b": 1,
            "c": 0,
          },
        },
        "secure": {
          "overtaken": {
            "b": true,
            "c": false,
          },
          "session": {
            "b": null,
          },
          "signedOut": {
            "b": 1,
            "c": 0,
          },
        },
      }
    `)
  }, 20_000)

  test("ends another tab's session at the end of a logout with `everywhere` that started before a change of that tab", async () => {
    // The other tab begins a change, such as a refresh, while the logout runs. The end of the logout
    // still empties its session, and a sign-in that the change then commits stays.
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import * as Accounts from './Accounts.ts'",
          "import * as Plugin from './Plugin.ts'",
          "import * as Session from './Session.ts'",
          "import * as Store from './Store.ts'",
          "globalThis.document = { cookie: '' }",
          // Resolves once the instance's machine reaches a snapshot that `done` accepts.
          'const until = (accounts, done) => new Promise((resolve) => {',
          '  const subscription = accounts.session.actor.subscribe((snapshot) => {',
          '    if (!done(snapshot)) return',
          '    subscription.unsubscribe()',
          '    resolve()',
          '  })',
          '  if (done(accounts.session.actor.getSnapshot())) resolve()',
          '})',
          'const revoked = []',
          'let b',
          'let pending',
          'const fetch = async (input, init) => {',
          '  const { pathname } = new URL(String(input))',
          "  if (pathname === '/oauth2/revoke') revoked.push(new URLSearchParams(String(init.body)).get('token'))",
          "  if (pathname === '/v1/auth/logout') {",
          // The change starts in a later millisecond than the logout.
          '    const at = Date.now()',
          '    while (Date.now() === at) {}',
          '    pending = b.tab.change()',
          '    return Response.json({})',
          '  }',
          '  return new Response(null, { status: 200 })',
          '}',
          "const from = (refreshToken) => Session.from({ accessToken: 'access-token', expiresAt: Date.now() + 3600000, refreshToken, user: { email: 'user@example.com', id: 'user_1' } })",
          'const create = async (refreshToken) => {',
          '  const store = Store.memory()',
          '  await store.setItem(\'tempo-id:session:["http://127.0.0.1:9","tempo-wallet",1337]\', { state: { session: from(refreshToken) }, version: 0 })',
          '  const accounts = Accounts.create({',
          '    chain: 1337,',
          "    clientId: 'tempo-wallet',",
          '    fetch,',
          "    plugins: [Plugin.from({ actions: (context) => ({ change: () => context.session.change() }), id: 'tab' })],",
          '    store,',
          "    url: 'http://127.0.0.1:9',",
          '  })',
          '  await accounts.session.get()',
          '  return accounts',
          '}',
          "const a = await create('refresh-a')",
          "b = await create('refresh-b')",
          "const signedOut = until(b, (snapshot) => snapshot.matches('signedOut'))",
          'await a.signOut({ everywhere: true })',
          'await signedOut',
          'const overtaken = pending.overtaken()',
          "await pending.commit(from('refresh-c'))",
          'const kept = (await b.session.get())?.refreshToken',
          'await b.signOut()',
          'console.log(JSON.stringify({ kept, overtaken, revoked }))',
          'process.exit(0)',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })

    const result = ChildProcess.spawnSync(
      process.execPath,
      ['--input-type=module'],
      { encoding: 'utf8', input: output.outputFiles[0]!.text, timeout: 15_000 },
    )

    expect(JSON.parse(result.stdout)).toMatchInlineSnapshot(`
      {
        "kept": "refresh-c",
        "overtaken": false,
        "revoked": [
          "refresh-a",
          "refresh-b",
          "refresh-c",
        ],
      }
    `)
  }, 20_000)

  test('counts a refused logout with `everywhere` of another tab once when its sign-out empties the store again', async () => {
    // Another context of the tab saves the session's tokens again right after the sign-out emptied
    // the store, so the sign-out empties it a second time. The other tab still counts one logout,
    // which Tempo ID refused, so its own sign-out revokes its tokens.
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import * as Accounts from './Accounts.ts'",
          "import * as Session from './Session.ts'",
          "import * as Store from './Store.ts'",
          "globalThis.document = { cookie: '' }",
          // Resolves once the instance's machine reaches a snapshot that `done` accepts.
          'const until = (accounts, done) => new Promise((resolve) => {',
          '  const subscription = accounts.session.actor.subscribe((snapshot) => {',
          '    if (!done(snapshot)) return',
          '    subscription.unsubscribe()',
          '    resolve()',
          '  })',
          '  if (done(accounts.session.actor.getSnapshot())) resolve()',
          '})',
          'const revoked = []',
          'const fetch = async (input, init) => {',
          '  const { pathname } = new URL(String(input))',
          "  if (pathname === '/oauth2/revoke') revoked.push(new URLSearchParams(String(init.body)).get('token'))",
          "  if (pathname === '/v1/auth/logout') return Response.json({}, { status: 403 })",
          '  return new Response(null, { status: 200 })',
          '}',
          'const key = \'tempo-id:session:["http://127.0.0.1:9","tempo-wallet",1337]\'',
          "const saved = (refreshToken) => ({ state: { session: Session.from({ accessToken: 'access-token', expiresAt: Date.now() + 3600000, refreshToken, user: { email: 'user@example.com', id: 'user_1' } }) }, version: 0 })",
          'const create = async (store, refreshToken) => {',
          '  await store.setItem(key, saved(refreshToken))',
          "  const accounts = Accounts.create({ chain: 1337, clientId: 'tempo-wallet', fetch, store, url: 'http://127.0.0.1:9' })",
          '  await accounts.session.get()',
          '  return accounts',
          '}',
          'const inner = Store.memory()',
          'let again = true',
          'const store = {',
          '  ...inner,',
          '  async setItem(name, value, options) {',
          '    await inner.setItem(name, value, options)',
          '    if (!again || name !== key || value.state.session) return',
          '    again = false',
          "    await inner.setItem(key, saved('refresh-a'))",
          '  },',
          '}',
          "const a = await create(store, 'refresh-a')",
          "const b = await create(Store.memory(), 'refresh-b')",
          'const refused = until(b, (snapshot) => snapshot.context.logouts.refused > 0)',
          'await a.signOut({ everywhere: true }).catch(() => undefined)',
          'await refused',
          'const { logouts } = b.session.actor.getSnapshot().context',
          'const kept = (await b.session.get())?.refreshToken',
          'await b.signOut()',
          'console.log(JSON.stringify({ again, kept, logouts, revoked }))',
          'process.exit(0)',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })

    const result = ChildProcess.spawnSync(
      process.execPath,
      ['--input-type=module'],
      { encoding: 'utf8', input: output.outputFiles[0]!.text, timeout: 15_000 },
    )

    expect(JSON.parse(result.stdout)).toMatchInlineSnapshot(`
      {
        "again": false,
        "kept": "refresh-b",
        "logouts": {
          "ended": 0,
          "refused": 1,
          "remote": 1,
          "running": 0,
          "started": 1,
          "succeeded": 0,
          "unknown": 0,
        },
        "revoked": [
          "refresh-a",
          "refresh-b",
        ],
      }
    `)
  }, 20_000)

  test('sends no revocation of a session that a later logout with `everywhere` of another tab ended, after the refusal of one that started before the session', async () => {
    // A tab obtains a new session during another tab's logout, which Tempo ID then refuses. A third
    // tab's logout starts later, and the tab signs out while it runs. The sign-out waits for that
    // logout's outcome, and adopts no end. That logout ended the session's tokens, so the sign-out
    // sends no revocation of them.
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import * as Accounts from './Accounts.ts'",
          "import * as Plugin from './Plugin.ts'",
          "import * as Session from './Session.ts'",
          "import * as Store from './Store.ts'",
          "globalThis.document = { cookie: '' }",
          // Resolves once the instance's machine reaches a snapshot that `done` accepts.
          'const until = (accounts, done) => new Promise((resolve) => {',
          '  const subscription = accounts.session.actor.subscribe((snapshot) => {',
          '    if (!done(snapshot)) return',
          '    subscription.unsubscribe()',
          '    resolve()',
          '  })',
          '  if (done(accounts.session.actor.getSnapshot())) resolve()',
          '})',
          'const revoked = []',
          'const key = \'tempo-id:session:["http://127.0.0.1:9","tempo-wallet",1337]\'',
          "const from = (refreshToken) => Session.from({ accessToken: 'access-token', expiresAt: Date.now() + 3600000, refreshToken, user: { email: 'user@example.com', id: 'user_1' } })",
          // Each instance stands for a tab, with its own store and its answer to a logout.
          'const create = async (options) => {',
          '  const { logout, refreshToken, store = Store.memory() } = options',
          '  await store.setItem(key, { state: { session: from(refreshToken) }, version: 0 })',
          '  const fetch = async (input, init) => {',
          '    const { pathname } = new URL(String(input))',
          "    if (pathname === '/oauth2/revoke') revoked.push(new URLSearchParams(String(init.body)).get('token'))",
          "    if (pathname === '/v1/auth/logout') return logout()",
          '    return new Response(null, { status: 200 })',
          '  }',
          '  const accounts = Accounts.create({',
          '    chain: 1337,',
          "    clientId: 'tempo-wallet',",
          '    fetch,',
          "    plugins: [Plugin.from({ actions: (context) => ({ change: () => context.session.change(), discard: (session) => context.session.discard(session) }), id: 'tab' })],",
          '    store,',
          "    url: 'http://127.0.0.1:9',",
          '  })',
          '  await accounts.session.get()',
          '  return accounts',
          '}',
          'let b',
          'let signedOut',
          'const c = await create({',
          '  logout: async () => {',
          '    await until(b, (snapshot) => snapshot.context.logouts.remote > 0)',
          "    await b.tab.change().commit(from('refresh-b2'))",
          '    return Response.json({}, { status: 403 })',
          '  },',
          "  refreshToken: 'refresh-c',",
          '})',
          "b = await create({ logout: () => Response.json({}), refreshToken: 'refresh-b' })",
          'const a = await create({',
          '  logout: async () => {',
          '    await until(b, (snapshot) => snapshot.context.logouts.remote > 1)',
          '    signedOut = b.signOut()',
          '    return Response.json({})',
          '  },',
          "  refreshToken: 'refresh-a',",
          '})',
          'const refused = until(b, (snapshot) => snapshot.context.logouts.refused > 0)',
          'await c.signOut({ everywhere: true }).catch(() => undefined)',
          'await refused',
          'await a.signOut({ everywhere: true })',
          'await signedOut',
          'console.log(JSON.stringify({ revoked }))',
          'process.exit(0)',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })

    const result = ChildProcess.spawnSync(
      process.execPath,
      ['--input-type=module'],
      { encoding: 'utf8', input: output.outputFiles[0]!.text, timeout: 15_000 },
    )

    expect(JSON.parse(result.stdout)).toMatchInlineSnapshot(`
      {
        "revoked": [
          "refresh-c",
          "refresh-b",
          "refresh-a",
        ],
      }
    `)
  }, 20_000)

  test('revokes the session at the sign-out after a logout with `everywhere` of a tab of an earlier version that never ended', async () => {
    // A tab of an earlier version names no ID in its messages, and reports no refusal. Its logout
    // counts only at its end, so without one the other tab revokes its own tokens.
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import * as Accounts from './Accounts.ts'",
          "import * as Plugin from './Plugin.ts'",
          "import * as Session from './Session.ts'",
          "import * as Store from './Store.ts'",
          "globalThis.document = { cookie: '' }",
          // Resolves once the instance's machine reaches a snapshot that `done` accepts.
          'const until = (accounts, done) => new Promise((resolve) => {',
          '  const subscription = accounts.session.actor.subscribe((snapshot) => {',
          '    if (!done(snapshot)) return',
          '    subscription.unsubscribe()',
          '    resolve()',
          '  })',
          '  if (done(accounts.session.actor.getSnapshot())) resolve()',
          '})',
          'const revoked = []',
          'const key = \'tempo-id:session:["http://127.0.0.1:9","tempo-wallet",1337]\'',
          "const from = (refreshToken) => Session.from({ accessToken: 'access-token', expiresAt: Date.now() + 3600000, refreshToken, user: { email: 'user@example.com', id: 'user_1' } })",
          // Each instance stands for a tab, with its own store and its answer to a logout.
          'const create = async (options) => {',
          '  const { logout, refreshToken, store = Store.memory() } = options',
          '  await store.setItem(key, { state: { session: from(refreshToken) }, version: 0 })',
          '  const fetch = async (input, init) => {',
          '    const { pathname } = new URL(String(input))',
          "    if (pathname === '/oauth2/revoke') revoked.push(new URLSearchParams(String(init.body)).get('token'))",
          "    if (pathname === '/v1/auth/logout') return logout()",
          '    return new Response(null, { status: 200 })',
          '  }',
          '  const accounts = Accounts.create({',
          '    chain: 1337,',
          "    clientId: 'tempo-wallet',",
          '    fetch,',
          "    plugins: [Plugin.from({ actions: (context) => ({ change: () => context.session.change(), discard: (session) => context.session.discard(session) }), id: 'tab' })],",
          '    store,',
          "    url: 'http://127.0.0.1:9',",
          '  })',
          '  await accounts.session.get()',
          '  return accounts',
          '}',
          "const b = await create({ logout: () => Response.json({}), refreshToken: 'refresh-b' })",
          'const started = until(b, (snapshot) => snapshot.context.logouts.remote > 0)',
          // The message that a tab of an earlier version sends once its sign-out saved the empty session.
          "const channel = new BroadcastChannel(key + ':session')",
          'channel.postMessage({ at: Date.now(), everywhere: true, signOut: true })',
          'await started',
          'channel.close()',
          'const kept = (await b.session.get())?.refreshToken',
          'await b.signOut()',
          'console.log(JSON.stringify({ kept, revoked }))',
          'process.exit(0)',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })

    const result = ChildProcess.spawnSync(
      process.execPath,
      ['--input-type=module'],
      { encoding: 'utf8', input: output.outputFiles[0]!.text, timeout: 15_000 },
    )

    expect(JSON.parse(result.stdout)).toMatchInlineSnapshot(`
      {
        "kept": "refresh-b",
        "revoked": [
          "refresh-b",
        ],
      }
    `)
  }, 20_000)

  test('revokes at the next sign-out a token that a caller discards while the store holds the mark of a logout that no tab finished', async () => {
    // A tab that closed during its logout leaves its mark in the store. A discarded token then waits
    // for the next sign-out, which revokes it.
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import * as Accounts from './Accounts.ts'",
          "import * as Plugin from './Plugin.ts'",
          "import * as Session from './Session.ts'",
          "import * as Store from './Store.ts'",
          "globalThis.document = { cookie: '' }",
          // Resolves once the instance's machine reaches a snapshot that `done` accepts.
          'const until = (accounts, done) => new Promise((resolve) => {',
          '  const subscription = accounts.session.actor.subscribe((snapshot) => {',
          '    if (!done(snapshot)) return',
          '    subscription.unsubscribe()',
          '    resolve()',
          '  })',
          '  if (done(accounts.session.actor.getSnapshot())) resolve()',
          '})',
          'const revoked = []',
          'const key = \'tempo-id:session:["http://127.0.0.1:9","tempo-wallet",1337]\'',
          "const from = (refreshToken) => Session.from({ accessToken: 'access-token', expiresAt: Date.now() + 3600000, refreshToken, user: { email: 'user@example.com', id: 'user_1' } })",
          // Each instance stands for a tab, with its own store and its answer to a logout.
          'const create = async (options) => {',
          '  const { logout, refreshToken, store = Store.memory() } = options',
          '  await store.setItem(key, { state: { session: from(refreshToken) }, version: 0 })',
          '  const fetch = async (input, init) => {',
          '    const { pathname } = new URL(String(input))',
          "    if (pathname === '/oauth2/revoke') revoked.push(new URLSearchParams(String(init.body)).get('token'))",
          "    if (pathname === '/v1/auth/logout') return logout()",
          '    return new Response(null, { status: 200 })',
          '  }',
          '  const accounts = Accounts.create({',
          '    chain: 1337,',
          "    clientId: 'tempo-wallet',",
          '    fetch,',
          "    plugins: [Plugin.from({ actions: (context) => ({ change: () => context.session.change(), discard: (session) => context.session.discard(session) }), id: 'tab' })],",
          '    store,',
          "    url: 'http://127.0.0.1:9',",
          '  })',
          '  await accounts.session.get()',
          '  return accounts',
          '}',
          'const inner = Store.memory()',
          "await inner.setItem(key + ':signed-out:logout', 'logout')",
          'let retain',
          'const retained = new Promise((resolve) => {',
          '  retain = resolve',
          '})',
          'const store = {',
          '  ...inner,',
          '  async setItem(name, value, options) {',
          '    await inner.setItem(name, value, options)',
          "    if (name === key + ':unanswered') retain(value)",
          '  },',
          '}',
          "const a = await create({ logout: () => Response.json({}), refreshToken: 'refresh-a', store })",
          "a.tab.discard(from('refresh-x'))",
          'const unanswered = await retained',
          'const before = [...revoked]',
          'await a.signOut()',
          'console.log(JSON.stringify({ before, revoked, unanswered }))',
          'process.exit(0)',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })

    const result = ChildProcess.spawnSync(
      process.execPath,
      ['--input-type=module'],
      { encoding: 'utf8', input: output.outputFiles[0]!.text, timeout: 15_000 },
    )

    expect(JSON.parse(result.stdout)).toMatchInlineSnapshot(`
      {
        "before": [],
        "revoked": [
          "refresh-a",
          "refresh-x",
        ],
        "unanswered": [
          "refresh-x",
        ],
      }
    `)
  }, 20_000)

  test('sends no revocation at the next sign-out of a token that a caller discards while the store holds the mark of a logout that then ends', async () => {
    // The logout of the mark ran when the token entered the unanswered entry, so its end revoked
    // the token, and a second revocation counts as a reuse.
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import * as Accounts from './Accounts.ts'",
          "import * as Plugin from './Plugin.ts'",
          "import * as Session from './Session.ts'",
          "import * as Store from './Store.ts'",
          "globalThis.document = { cookie: '' }",
          // Resolves once the instance's machine reaches a snapshot that `done` accepts.
          'const until = (accounts, done) => new Promise((resolve) => {',
          '  const subscription = accounts.session.actor.subscribe((snapshot) => {',
          '    if (!done(snapshot)) return',
          '    subscription.unsubscribe()',
          '    resolve()',
          '  })',
          '  if (done(accounts.session.actor.getSnapshot())) resolve()',
          '})',
          'const revoked = []',
          'const key = \'tempo-id:session:["http://127.0.0.1:9","tempo-wallet",1337]\'',
          "const from = (refreshToken) => Session.from({ accessToken: 'access-token', expiresAt: Date.now() + 3600000, refreshToken, user: { email: 'user@example.com', id: 'user_1' } })",
          'const inner = Store.memory()',
          "await inner.setItem(key, { state: { session: from('refresh-b') }, version: 0 })",
          "await inner.setItem(key + ':signed-out:logout', 'logout')",
          'let retain',
          'const retained = new Promise((resolve) => {',
          '  retain = resolve',
          '})',
          'const store = {',
          '  ...inner,',
          '  async setItem(name, value, options) {',
          '    await inner.setItem(name, value, options)',
          "    if (name === key + ':unanswered') retain(value)",
          '  },',
          '}',
          'const fetch = async (input, init) => {',
          '  const { pathname } = new URL(String(input))',
          "  if (pathname === '/oauth2/revoke') revoked.push(new URLSearchParams(String(init.body)).get('token'))",
          "  if (pathname === '/v1/auth/logout') return Response.json({})",
          '  return new Response(null, { status: 200 })',
          '}',
          'const b = Accounts.create({',
          '  chain: 1337,',
          "  clientId: 'tempo-wallet',",
          '  fetch,',
          "  plugins: [Plugin.from({ actions: (context) => ({ discard: (session) => context.session.discard(session) }), id: 'tab' })],",
          '  store,',
          "  url: 'http://127.0.0.1:9',",
          '})',
          'await b.session.get()',
          "const channel = new BroadcastChannel(key + ':session')",
          // Another tab's logout starts, and its tab saves the mark.
          'const started = until(b, (snapshot) => snapshot.context.logouts.remote > 0)',
          "channel.postMessage({ at: Date.now(), everywhere: true, id: 'logout', signOut: true })",
          'await started',
          "b.tab.discard(from('refresh-x'))",
          'const unanswered = await retained',
          // The logout ends, which revokes the token.
          'const ended = until(b, (snapshot) => snapshot.context.logouts.ended > 0)',
          "channel.postMessage({ at: Date.now(), id: 'logout', logout: true, signOut: false })",
          'await ended',
          'channel.close()',
          'await b.signOut()',
          "const after = (await inner.getItem(key + ':unanswered')) ?? []",
          'console.log(JSON.stringify({ after, revoked, unanswered }))',
          'process.exit(0)',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })

    const result = ChildProcess.spawnSync(
      process.execPath,
      ['--input-type=module'],
      { encoding: 'utf8', input: output.outputFiles[0]!.text, timeout: 15_000 },
    )

    expect(JSON.parse(result.stdout)).toMatchInlineSnapshot(`
      {
        "after": [],
        "revoked": [],
        "unanswered": [
          "refresh-x",
        ],
      }
    `)
  }, 20_000)

  test('sends no revocation at a later sign-out of a token that a logout outlived, after the store refused to drop it from the unanswered entry', async () => {
    // The entry keeps the token after the refused write, so the instance keeps its mark, and its next
    // sign-out drops the token instead of sending a second revocation.
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import * as Accounts from './Accounts.ts'",
          "import * as Plugin from './Plugin.ts'",
          "import * as Session from './Session.ts'",
          "import * as Store from './Store.ts'",
          "globalThis.document = { cookie: '' }",
          // Resolves once the instance's machine reaches a snapshot that `done` accepts.
          'const until = (accounts, done) => new Promise((resolve) => {',
          '  const subscription = accounts.session.actor.subscribe((snapshot) => {',
          '    if (!done(snapshot)) return',
          '    subscription.unsubscribe()',
          '    resolve()',
          '  })',
          '  if (done(accounts.session.actor.getSnapshot())) resolve()',
          '})',
          'const revoked = []',
          'const key = \'tempo-id:session:["http://127.0.0.1:9","tempo-wallet",1337]\'',
          "const from = (refreshToken) => Session.from({ accessToken: 'access-token', expiresAt: Date.now() + 3600000, refreshToken, user: { email: 'user@example.com', id: 'user_1' } })",
          'const inner = Store.memory()',
          "await inner.setItem(key, { state: { session: from('refresh-b') }, version: 0 })",
          "await inner.setItem(key + ':signed-out:logout', 'logout')",
          'let retain',
          'const retained = new Promise((resolve) => {',
          '  retain = resolve',
          '})',
          'let refuse = false',
          'const store = {',
          '  ...inner,',
          '  async removeItem(name) {',
          "    if (refuse && name === key + ':unanswered') {",
          '      refuse = false',
          "      throw new Error('refused')",
          '    }',
          '    await inner.removeItem(name)',
          '  },',
          '  async setItem(name, value, options) {',
          '    await inner.setItem(name, value, options)',
          "    if (name === key + ':unanswered') retain(value)",
          '  },',
          '}',
          'const fetch = async (input, init) => {',
          '  const { pathname } = new URL(String(input))',
          "  if (pathname === '/oauth2/revoke') revoked.push(new URLSearchParams(String(init.body)).get('token'))",
          "  if (pathname === '/v1/auth/logout') return Response.json({})",
          '  return new Response(null, { status: 200 })',
          '}',
          'const b = Accounts.create({',
          '  chain: 1337,',
          "  clientId: 'tempo-wallet',",
          '  fetch,',
          "  plugins: [Plugin.from({ actions: (context) => ({ discard: (session) => context.session.discard(session) }), id: 'tab' })],",
          '  store,',
          "  url: 'http://127.0.0.1:9',",
          '})',
          'await b.session.get()',
          "const channel = new BroadcastChannel(key + ':session')",
          // Another tab's logout starts, and its tab saves the mark.
          'const started = until(b, (snapshot) => snapshot.context.logouts.remote > 0)',
          "channel.postMessage({ at: Date.now(), everywhere: true, id: 'logout', signOut: true })",
          'await started',
          "b.tab.discard(from('refresh-x'))",
          'const unanswered = await retained',
          // The logout ends, which revokes the token.
          'const ended = until(b, (snapshot) => snapshot.context.logouts.ended > 0)',
          "channel.postMessage({ at: Date.now(), id: 'logout', logout: true, signOut: false })",
          'await ended',
          'channel.close()',
          'refuse = true',
          "const first = await b.signOut().then(() => 'resolved', () => 'rejected')",
          "const kept = (await inner.getItem(key + ':unanswered')) ?? []",
          'await b.signOut()',
          "const after = (await inner.getItem(key + ':unanswered')) ?? []",
          'console.log(JSON.stringify({ after, first, kept, revoked, unanswered }))',
          'process.exit(0)',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })

    const result = ChildProcess.spawnSync(
      process.execPath,
      ['--input-type=module'],
      { encoding: 'utf8', input: output.outputFiles[0]!.text, timeout: 15_000 },
    )

    expect(JSON.parse(result.stdout)).toMatchInlineSnapshot(`
      {
        "after": [],
        "first": "resolved",
        "kept": [
          "refresh-x",
        ],
        "revoked": [],
        "unanswered": [
          "refresh-x",
        ],
      }
    `)
  }, 20_000)

  test("revokes at the next sign-out a token that a caller discards while the store holds the mark of a logout, after another tab's logout that Tempo ID refused", async () => {
    // A refused logout revoked no token, so the token waits in the unanswered entry for the next
    // sign-out, which revokes it.
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import * as Accounts from './Accounts.ts'",
          "import * as Plugin from './Plugin.ts'",
          "import * as Session from './Session.ts'",
          "import * as Store from './Store.ts'",
          "globalThis.document = { cookie: '' }",
          // Resolves once the instance's machine reaches a snapshot that `done` accepts.
          'const until = (accounts, done) => new Promise((resolve) => {',
          '  const subscription = accounts.session.actor.subscribe((snapshot) => {',
          '    if (!done(snapshot)) return',
          '    subscription.unsubscribe()',
          '    resolve()',
          '  })',
          '  if (done(accounts.session.actor.getSnapshot())) resolve()',
          '})',
          'const revoked = []',
          'const key = \'tempo-id:session:["http://127.0.0.1:9","tempo-wallet",1337]\'',
          "const from = (refreshToken) => Session.from({ accessToken: 'access-token', expiresAt: Date.now() + 3600000, refreshToken, user: { email: 'user@example.com', id: 'user_1' } })",
          'const inner = Store.memory()',
          "await inner.setItem(key, { state: { session: from('refresh-b') }, version: 0 })",
          "await inner.setItem(key + ':signed-out:logout', 'logout')",
          'let retain',
          'const retained = new Promise((resolve) => {',
          '  retain = resolve',
          '})',
          'const store = {',
          '  ...inner,',
          '  async setItem(name, value, options) {',
          '    await inner.setItem(name, value, options)',
          "    if (name === key + ':unanswered') retain(value)",
          '  },',
          '}',
          'const fetch = async (input, init) => {',
          '  const { pathname } = new URL(String(input))',
          "  if (pathname === '/oauth2/revoke') revoked.push(new URLSearchParams(String(init.body)).get('token'))",
          "  if (pathname === '/v1/auth/logout') return Response.json({})",
          '  return new Response(null, { status: 200 })',
          '}',
          'const b = Accounts.create({',
          '  chain: 1337,',
          "  clientId: 'tempo-wallet',",
          '  fetch,',
          "  plugins: [Plugin.from({ actions: (context) => ({ discard: (session) => context.session.discard(session) }), id: 'tab' })],",
          '  store,',
          "  url: 'http://127.0.0.1:9',",
          '})',
          'await b.session.get()',
          "const channel = new BroadcastChannel(key + ':session')",
          "b.tab.discard(from('refresh-x'))",
          'const unanswered = await retained',
          // Another tab's logout starts after the token entered, and Tempo ID refuses it.
          'const refused = until(b, (snapshot) => snapshot.context.logouts.refused > 0)',
          "channel.postMessage({ at: Date.now(), everywhere: true, id: 'other', signOut: true })",
          "channel.postMessage({ at: Date.now(), id: 'other', refused: true, signOut: false })",
          'await refused',
          'channel.close()',
          'await b.signOut()',
          "const after = (await inner.getItem(key + ':unanswered')) ?? []",
          'console.log(JSON.stringify({ after, revoked, unanswered }))',
          'process.exit(0)',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })

    const result = ChildProcess.spawnSync(
      process.execPath,
      ['--input-type=module'],
      { encoding: 'utf8', input: output.outputFiles[0]!.text, timeout: 15_000 },
    )

    expect(JSON.parse(result.stdout)).toMatchInlineSnapshot(`
      {
        "after": [],
        "revoked": [
          "refresh-b",
          "refresh-x",
        ],
        "unanswered": [
          "refresh-x",
        ],
      }
    `)
  }, 20_000)

  test('sends no revocation at a later sign-out of a token that a logout outlived, after a sign-out that could not read the unanswered entry', async () => {
    // The entry that the first sign-out could not read keeps the token, so the instance keeps its
    // mark, and its next sign-out drops the token instead of sending a second revocation.
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import * as Accounts from './Accounts.ts'",
          "import * as Plugin from './Plugin.ts'",
          "import * as Session from './Session.ts'",
          "import * as Store from './Store.ts'",
          "globalThis.document = { cookie: '' }",
          // Resolves once the instance's machine reaches a snapshot that `done` accepts.
          'const until = (accounts, done) => new Promise((resolve) => {',
          '  const subscription = accounts.session.actor.subscribe((snapshot) => {',
          '    if (!done(snapshot)) return',
          '    subscription.unsubscribe()',
          '    resolve()',
          '  })',
          '  if (done(accounts.session.actor.getSnapshot())) resolve()',
          '})',
          'const revoked = []',
          'const key = \'tempo-id:session:["http://127.0.0.1:9","tempo-wallet",1337]\'',
          "const from = (refreshToken) => Session.from({ accessToken: 'access-token', expiresAt: Date.now() + 3600000, refreshToken, user: { email: 'user@example.com', id: 'user_1' } })",
          'const inner = Store.memory()',
          "await inner.setItem(key, { state: { session: from('refresh-b') }, version: 0 })",
          "await inner.setItem(key + ':signed-out:logout', 'logout')",
          'let retain',
          'const retained = new Promise((resolve) => {',
          '  retain = resolve',
          '})',
          'let unreadable = false',
          'const store = {',
          '  ...inner,',
          '  async getItem(name) {',
          "    if (unreadable && name === key + ':unanswered') {",
          '      unreadable = false',
          "      throw new Error('unreadable')",
          '    }',
          '    return inner.getItem(name)',
          '  },',
          '  async setItem(name, value, options) {',
          '    await inner.setItem(name, value, options)',
          "    if (name === key + ':unanswered') retain(value)",
          '  },',
          '}',
          'const fetch = async (input, init) => {',
          '  const { pathname } = new URL(String(input))',
          "  if (pathname === '/oauth2/revoke') revoked.push(new URLSearchParams(String(init.body)).get('token'))",
          "  if (pathname === '/v1/auth/logout') return Response.json({})",
          '  return new Response(null, { status: 200 })',
          '}',
          'const b = Accounts.create({',
          '  chain: 1337,',
          "  clientId: 'tempo-wallet',",
          '  fetch,',
          "  plugins: [Plugin.from({ actions: (context) => ({ discard: (session) => context.session.discard(session) }), id: 'tab' })],",
          '  store,',
          "  url: 'http://127.0.0.1:9',",
          '})',
          'await b.session.get()',
          "const channel = new BroadcastChannel(key + ':session')",
          // Another tab's logout starts, and its tab saves the mark.
          'const started = until(b, (snapshot) => snapshot.context.logouts.remote > 0)',
          "channel.postMessage({ at: Date.now(), everywhere: true, id: 'logout', signOut: true })",
          'await started',
          "b.tab.discard(from('refresh-x'))",
          'const unanswered = await retained',
          // The logout ends, which revokes the token.
          'const ended = until(b, (snapshot) => snapshot.context.logouts.ended > 0)',
          "channel.postMessage({ at: Date.now(), id: 'logout', logout: true, signOut: false })",
          'await ended',
          'channel.close()',
          'unreadable = true',
          "const first = await b.signOut().then(() => 'resolved', () => 'rejected')",
          "const kept = (await inner.getItem(key + ':unanswered')) ?? []",
          'await b.signOut()',
          "const after = (await inner.getItem(key + ':unanswered')) ?? []",
          'console.log(JSON.stringify({ after, first, kept, revoked, unanswered }))',
          'process.exit(0)',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })

    const result = ChildProcess.spawnSync(
      process.execPath,
      ['--input-type=module'],
      { encoding: 'utf8', input: output.outputFiles[0]!.text, timeout: 15_000 },
    )

    expect(JSON.parse(result.stdout)).toMatchInlineSnapshot(`
      {
        "after": [],
        "first": "resolved",
        "kept": [
          "refresh-x",
        ],
        "revoked": [],
        "unanswered": [
          "refresh-x",
        ],
      }
    `)
  }, 20_000)

  test('keeps the signed-out mark in another tab after a logout with `everywhere` that received no answer, and drops it after one that Tempo ID answered', async () => {
    // A logout without an answer can leave the Tempo ID session, so the other tab, whose local store
    // the sign-out cannot mark, holds the mark itself, as after a sign-out without `everywhere`.
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import * as Accounts from './Accounts.ts'",
          "import * as Session from './Session.ts'",
          "import * as Store from './Store.ts'",
          "globalThis.document = { cookie: '' }",
          // Resolves once the instance's machine reaches a snapshot that `done` accepts.
          'const until = (accounts, done) => new Promise((resolve) => {',
          '  const subscription = accounts.session.actor.subscribe((snapshot) => {',
          '    if (!done(snapshot)) return',
          '    subscription.unsubscribe()',
          '    resolve()',
          '  })',
          '  if (done(accounts.session.actor.getSnapshot())) resolve()',
          '})',
          'const run = async (clientId, logout) => {',
          '  const fetch = async (input) => {',
          '    const { pathname } = new URL(String(input))',
          "    if (pathname === '/v1/auth/logout') return logout()",
          '    return new Response(null, { status: 200 })',
          '  }',
          '  const create = async (refreshToken) => {',
          '    const store = Store.memory()',
          '    await store.setItem(`tempo-id:session:["http://127.0.0.1:9","${clientId}",1337]`, {',
          "      state: { session: Session.from({ accessToken: 'access-token', expiresAt: Date.now() + 3600000, refreshToken, user: { email: 'user@example.com', id: 'user_1' } }) },",
          '      version: 0,',
          '    })',
          "    const accounts = Accounts.create({ chain: 1337, clientId, fetch, store, url: 'http://127.0.0.1:9' })",
          '    await accounts.session.get()',
          '    return accounts',
          '  }',
          "  const a = await create('refresh-a')",
          "  const b = await create('refresh-b')",
          "  const received = until(b, (snapshot) => snapshot.matches('signedOut'))",
          '  await a.signOut({ everywhere: true }).catch(() => undefined)',
          '  await received',
          '  return { marked: b.session.actor.getSnapshot().context.marked }',
          '}',
          "const answered = await run('tempo-wallet', () => Response.json({}))",
          "const unanswered = await run('tempo-cash', () => Promise.reject(new TypeError('offline')))",
          'console.log(JSON.stringify({ answered, unanswered }))',
          'process.exit(0)',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })

    const result = ChildProcess.spawnSync(
      process.execPath,
      ['--input-type=module'],
      { encoding: 'utf8', input: output.outputFiles[0]!.text, timeout: 15_000 },
    )

    expect(JSON.parse(result.stdout)).toMatchInlineSnapshot(`
      {
        "answered": {
          "marked": false,
        },
        "unanswered": {
          "marked": true,
        },
      }
    `)
  }, 20_000)

  test('drops the signed-out mark after a logout with `everywhere` that Tempo ID answered in a browser worker, as on a page', async () => {
    // The instance stands for a browser worker. It has no `document`, but its requests send the
    // browser's cookies, so its logout ends the browser's Tempo ID session, as a page's does. A
    // browser worker has `WorkerGlobalScope` and the `location` of its script.
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import * as Accounts from './Accounts.ts'",
          "import * as Session from './Session.ts'",
          "import * as Store from './Store.ts'",
          'globalThis.WorkerGlobalScope = class {}',
          "globalThis.location = new URL('https://app.example/worker.js')",
          'const name = \'tempo-id:session:["http://127.0.0.1:9","tempo-wallet",1337]\'',
          'const store = Store.memory()',
          'await store.setItem(name, {',
          "  state: { session: Session.from({ accessToken: 'access-token', expiresAt: Date.now() + 3600000, refreshToken: 'refresh-token', user: { email: 'user@example.com', id: 'user_1' } }) },",
          '  version: 0,',
          '})',
          'const requests = []',
          '// Tempo ID answers the revocation and the logout.',
          'const fetch = async (input, init) => {',
          '  requests.push(new URL(new Request(input, init).url).pathname)',
          '  return Response.json({})',
          '}',
          "const accounts = Accounts.create({ chain: 1337, clientId: 'tempo-wallet', fetch, store, url: 'http://127.0.0.1:9' })",
          'await accounts.session.get()',
          'await accounts.signOut({ everywhere: true })',
          'const [logout, marked] = await Promise.all([store.getItem(`${name}:signed-out:logout`), store.getItem(`${name}:signed-out`)])',
          'console.log(JSON.stringify({ logout: logout ?? null, marked: marked ?? null, requests }))',
          'process.exit(0)',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })

    const result = ChildProcess.spawnSync(
      process.execPath,
      ['--input-type=module'],
      { encoding: 'utf8', input: output.outputFiles[0]!.text, timeout: 15_000 },
    )

    expect(JSON.parse(result.stdout)).toMatchInlineSnapshot(`
      {
        "logout": null,
        "marked": null,
        "requests": [
          "/oauth2/revoke",
          "/v1/auth/logout",
        ],
      }
    `)
  }, 20_000)

  /**
   * Runs a sign-out with `everywhere` outside a browser, during which another process on the shared
   * store signs in, and returns the store's marks and the other process's session after it. Each
   * process stands for one on a shared store without `connect`, such as a CLI's.
   */
  async function signOutDuringSignIn(options: {
    /**
     * Runs after the sign-out reads the store's session after its logout, and before it clears the
     * signed-out mark, with the other process's instance.
     */
    afterRead?:
      | ((other: { signOut: () => Promise<unknown> }) => Promise<unknown>)
      | undefined
    /** The session that the other process commits. Defaults to a session of Tempo ID. */
    commit?: Session.Any | undefined
    /** The keys of the sign-out's marks whose writes land after the other process's sign-in. */
    held: readonly string[]
    /** Whether the store has `update`. */
    update: boolean
  }) {
    const key = 'tempo-id:session:["http://127.0.0.1:9","tempo-wallet",42431]'
    const memory = Store.memory()
    const waiting = new Set(options.held.map((suffix) => key + suffix))
    const held: (() => void)[] = []
    // Once the sign-out's marks land, its read of the store's session after the logout waits for
    // `afterRead`.
    let gate: 'armed' | 'off' | 'reading' = 'off'
    const reads: (() => void)[] = []
    const store = Store.from({
      async getItem(name) {
        if (gate === 'armed' && name === key + ':signed-out:logout')
          gate = 'reading'
        if (gate !== 'reading' || name !== key) return memory.getItem(name)
        gate = 'off'
        const value = await memory.getItem(name)
        await new Promise<void>((resolve) => reads.push(resolve))
        return value
      },
      removeItem: (name) => memory.removeItem(name),
      async setItem(name, value, options) {
        if (waiting.delete(name))
          await new Promise<void>((resolve) => held.push(resolve))
        return memory.setItem(name, value, options)
      },
      ...(options.update
        ? { update: (name, fn) => memory.update!(name, fn) }
        : {}),
    })
    await memory.setItem(key, {
      state: {
        session: Session.from({ ...session(), refreshToken: 'refresh-token' }),
      },
      version: 0,
    })
    const requests: string[] = []
    /** Returns an instance whose `test.commit` commits a session. */
    const instance = (store: Store.Store) =>
      Accounts.create({
        chain: 42431,
        clientId: 'tempo-wallet',
        // Tempo ID answers the revocations and the logout.
        fetch: (input, init) => {
          requests.push(new URL(new Request(input, init).url).pathname)
          return Promise.resolve(Response.json({}))
        },
        guest: true,
        plugins: [
          Plugin.from({
            actions: (context) => ({
              async commit(session: Session.Any) {
                await context.session.change().commit(session)
              },
            }),
            id: 'test',
          }),
        ],
        store,
        url: 'http://127.0.0.1:9',
      })
    const accounts = instance(store)
    const other = instance(
      Store.from({
        getItem: (name) => memory.getItem(name),
        removeItem: (name) => memory.removeItem(name),
        setItem: (name, value, options) => memory.setItem(name, value, options),
      }),
    )
    await Promise.all([accounts.session.get(), other.session.get()])

    const signedOut = accounts.signOut({ everywhere: true })
    await expect
      .poll(() => [held.length, requests.length])
      .toEqual([options.held.length, 2])
    await other.test.commit(options.commit ?? session())
    if (options.afterRead) gate = 'armed'
    for (const release of held) release()
    if (options.afterRead) {
      await expect.poll(() => reads.length).toBe(1)
      await options.afterRead(other)
      reads[0]!()
    }
    await signedOut

    const [logout, marked, stored] = await Promise.all([
      memory.getItem(key + ':signed-out:logout'),
      memory.getItem(key + ':signed-out'),
      other.session.get(),
    ])
    return {
      logout: logout ?? null,
      // A logout outside a browser writes its ID as the mark.
      marked: typeof marked === 'string' ? 'logout' : (marked ?? null),
      requests,
      signedIn: !!stored,
    }
  }

  test('clears the signed-out mark of a logout with `everywhere` outside a browser after a sign-in of another process during it, whose commit lands first, only on a store with `update`', async () => {
    // The runs share the lock of the session's key, so they run in turn.
    const update = await signOutDuringSignIn({
      held: [':signed-out'],
      update: true,
    })
    const plain = await signOutDuringSignIn({
      held: [':signed-out'],
      update: false,
    })

    // Without `update`, a read and a removal of the mark can drop a newer sign-out's mark, so the
    // mark stays until the next sign-in.
    expect({ plain, update }).toMatchInlineSnapshot(`
      {
        "plain": {
          "logout": null,
          "marked": "logout",
          "requests": [
            "/oauth2/revoke",
            "/v1/auth/logout",
          ],
          "signedIn": true,
        },
        "update": {
          "logout": null,
          "marked": null,
          "requests": [
            "/oauth2/revoke",
            "/v1/auth/logout",
          ],
          "signedIn": true,
        },
      }
    `)
  })

  test('clears the signed-out mark of a logout with `everywhere` outside a browser after a sign-in of another process during it, whose commit lands before both marks', async () => {
    const result = await signOutDuringSignIn({
      held: [':signed-out', ':signed-out:logout'],
      update: true,
    })

    expect(result).toMatchInlineSnapshot(`
      {
        "logout": null,
        "marked": null,
        "requests": [
          "/oauth2/revoke",
          "/v1/auth/logout",
        ],
        "signedIn": true,
      }
    `)
  })

  test('keeps the signed-out mark of a logout with `everywhere` outside a browser after a guest session of another process during it', async () => {
    const result = await signOutDuringSignIn({
      commit: Session.from({
        address: '0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326',
        kind: 'guest',
        publicKey: '0x04',
        revision: 1,
      }),
      // The signed-out mark lands before the guest session, and the logout reads the guest session.
      held: [':signed-out:logout'],
      update: true,
    })

    expect(result).toMatchInlineSnapshot(`
      {
        "logout": null,
        "marked": "logout",
        "requests": [
          "/oauth2/revoke",
          "/v1/auth/logout",
        ],
        "signedIn": true,
      }
    `)
  })

  test('keeps the signed-out mark of a sign-out without `everywhere` that lands while a logout with `everywhere` outside a browser clears its own mark after a sign-in', async () => {
    const result = await signOutDuringSignIn({
      // The other process signs out after the logout read its session.
      afterRead: (other) => other.signOut(),
      held: [':signed-out'],
      update: true,
    })

    expect(result).toMatchInlineSnapshot(`
      {
        "logout": null,
        "marked": true,
        "requests": [
          "/oauth2/revoke",
          "/v1/auth/logout",
        ],
        "signedIn": false,
      }
    `)
  })

  test("revokes a token that a caller discards while another tab's logout, which Tempo ID refused, holds the lock", async () => {
    // A refused logout revoked no token, so the discard revokes the token once the lock frees.
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import * as Accounts from './Accounts.ts'",
          "import * as Plugin from './Plugin.ts'",
          "import * as Session from './Session.ts'",
          "import * as Store from './Store.ts'",
          "globalThis.document = { cookie: '' }",
          // Resolves once the instance's machine reaches a snapshot that `done` accepts.
          'const until = (accounts, done) => new Promise((resolve) => {',
          '  const subscription = accounts.session.actor.subscribe((snapshot) => {',
          '    if (!done(snapshot)) return',
          '    subscription.unsubscribe()',
          '    resolve()',
          '  })',
          '  if (done(accounts.session.actor.getSnapshot())) resolve()',
          '})',
          'const revoked = []',
          'const key = \'tempo-id:session:["http://127.0.0.1:9","tempo-wallet",1337]\'',
          "const from = (refreshToken) => Session.from({ accessToken: 'access-token', expiresAt: Date.now() + 3600000, refreshToken, user: { email: 'user@example.com', id: 'user_1' } })",
          'const store = Store.memory()',
          "await store.setItem(key, { state: { session: from('refresh-b') }, version: 0 })",
          'const fetch = async (input, init) => {',
          '  const { pathname } = new URL(String(input))',
          "  if (pathname === '/oauth2/revoke') revoked.push(new URLSearchParams(String(init.body)).get('token'))",
          "  if (pathname === '/v1/auth/logout') return Response.json({})",
          '  return new Response(null, { status: 200 })',
          '}',
          'const b = Accounts.create({',
          '  chain: 1337,',
          "  clientId: 'tempo-wallet',",
          '  fetch,',
          "  plugins: [Plugin.from({ actions: (context) => ({ discard: (session) => context.session.discard(session) }), id: 'tab' })],",
          '  store,',
          "  url: 'http://127.0.0.1:9',",
          '})',
          'await b.session.get()',
          // The other tab holds the lock through its logout.
          'let release',
          'const held = new Promise((resolve) => {',
          '  release = resolve',
          '})',
          'let locked',
          'const taken = new Promise((resolve) => {',
          '  locked = resolve',
          '})',
          "void navigator.locks.request(key + ':exclusive', () => {",
          '  locked()',
          '  return held',
          '})',
          'await taken',
          "b.tab.discard(from('refresh-x'))",
          "const channel = new BroadcastChannel(key + ':session')",
          'const refused = until(b, (snapshot) => snapshot.context.logouts.refused > 0)',
          "channel.postMessage({ at: Date.now(), everywhere: true, id: 'other', signOut: true })",
          "channel.postMessage({ at: Date.now(), id: 'other', refused: true, signOut: false })",
          'await refused',
          'channel.close()',
          'release()',
          // The sign-out takes the lock after the discard, so the discard's revocation ended.
          'await b.signOut()',
          'console.log(JSON.stringify({ revoked }))',
          'process.exit(0)',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })

    const result = ChildProcess.spawnSync(
      process.execPath,
      ['--input-type=module'],
      { encoding: 'utf8', input: output.outputFiles[0]!.text, timeout: 15_000 },
    )

    expect(JSON.parse(result.stdout)).toMatchInlineSnapshot(`
      {
        "revoked": [
          "refresh-x",
          "refresh-b",
        ],
      }
    `)
  }, 20_000)
})

describe('switchChain', () => {
  const owner = Account.fromSecp256k1(
    '0x0123456789012345678901234567890123456789012345678901234567890123',
  )
  const accessKey = Account.fromSecp256k1(
    '0x0123456789012345678901234567890123456789012345678901234567890124',
  )
  const name =
    'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]'
  const options = {
    chain: 4217,
    clientId: 'https://app.example.com',
    url: 'http://127.0.0.1:9',
  }

  /** Returns an access key of `owner` on `chainId`. */
  async function createAccessKey(chainId: number, expiry?: number) {
    return {
      account: owner.address,
      chainId,
      keyAuthorization: KeyAuthorization.toRpc(
        await owner.signKeyAuthorization(
          { address: accessKey.address, type: 'secp256k1' },
          { chainId: BigInt(chainId), ...(expiry ? { expiry } : {}) },
        ),
      ),
    }
  }

  /** Saves a session with `fields` to `store`. */
  async function save(
    store: Store.Store,
    fields: Pick<Session.Any, 'accessKey' | 'accessKeys' | 'account'>,
  ) {
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
          ...fields,
        }),
      },
      version: 0,
    })
  }

  /** Returns the chains of the access keys of `session`. */
  function chains(session: Session.Any | undefined) {
    return {
      accessKey: session?.accessKey?.chainId,
      accessKeys: session?.accessKeys?.map((entry) => entry.chainId),
    }
  }

  test("sets the session's access key on the chain, saves the selection, and a new instance restores both", async () => {
    const store = Store.memory()
    const accounts = Accounts.create({ ...options, store })
    await save(store, {
      accessKey: await createAccessKey(4217),
      accessKeys: [await createAccessKey(42431)],
    })
    const changes: number[] = []
    accounts.chain.subscribe((chainId) => changes.push(chainId))

    await accounts.switchChain({ chainId: 42431 })
    const session = await accounts.session.get()
    const restored = Accounts.create({ ...options, store })
    const restoredSession = await restored.session.get()

    expect(accounts.config.chainId).toMatchInlineSnapshot(`42431`)
    expect(changes).toMatchInlineSnapshot(`
      [
        42431,
      ]
    `)
    expect(chains(session)).toMatchInlineSnapshot(`
      {
        "accessKey": 42431,
        "accessKeys": [
          4217,
        ],
      }
    `)
    expect(restored.config.chainId).toMatchInlineSnapshot(`42431`)
    expect(chains(restoredSession)).toMatchInlineSnapshot(`
      {
        "accessKey": 42431,
        "accessKeys": [
          4217,
        ],
      }
    `)
  })

  test('rolls back the chain and rejects when the session write fails after access keys expire mid-switch', async () => {
    const memory = Store.memory()
    let initial: Session.Any | undefined
    const expiry = Math.floor(Date.now() / 1_000) + 2
    const expiryMs = expiry * 1_000
    const store: Store.Store = {
      async getItem(key) {
        // Cross the access-key expiry boundary during reload, before the expiry timer fires, so
        // switchChain enters commit(next) with expired access keys.
        if (initial && key === name) while (Date.now() < expiryMs) {}
        return await memory.getItem(key)
      },
      removeItem: (key) => memory.removeItem(key),
      setItem: (key, value) => {
        if (key === name) return Promise.reject(new Error('disk full'))
        return memory.setItem(key, value)
      },
    }
    const accounts = Accounts.create({ ...options, store })
    await save(memory, {
      accessKey: await createAccessKey(4217, expiry),
      accessKeys: [await createAccessKey(42431, expiry)],
    })
    initial = await accounts.session.get()
    expect(initial).toBeDefined()
    await expect
      .poll(() => expiryMs - Date.now() <= 100, {
        interval: 10,
        timeout: 5_000,
      })
      .toBe(true)

    await expect(
      accounts.switchChain({ chainId: 42431 }),
    ).rejects.toThrowErrorMatchingInlineSnapshot(`[Error: disk full]`)
    expect(accounts.config.chainId).toMatchInlineSnapshot(`4217`)
  })

  test("keeps the session's access key on the selected chain after another context on the earlier chain saves a refresh", async () => {
    const store = Store.memory()
    const local = { ...options, chain: 1337 }
    const localName =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]'
    const reloads: (() => Promise<unknown>)[] = []
    const accounts = Accounts.create({
      ...local,
      plugins: [
        Plugin.from({
          extend(_, context) {
            reloads.push(context.session.reload)
            return {}
          },
          id: 'tab',
        }),
      ],
      store,
    })
    const signedIn = async (
      fields: Pick<Session.TempoIdSession, 'expiresAt'>,
    ) =>
      Session.from({
        accessKey: await createAccessKey(1337),
        accessKeys: [await createAccessKey(42431)],
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        user: { email: 'user@example.com', id: 'user_1' },
        ...fields,
      })
    const expiresAt = Date.now() + 60 * 60 * 1000
    await store.setItem(localName, {
      state: { session: await signedIn({ expiresAt }) },
      version: 0,
    })

    await accounts.switchChain({ chainId: 42431 })
    // Another tab, still on chain 1337, saves the tokens of its refresh with its own copy.
    await store.setItem(localName, {
      state: { session: await signedIn({ expiresAt: expiresAt + 60_000 }) },
      version: 0,
    })
    await Promise.all(reloads.map((reload) => reload()))
    const status = accounts.session.status.get()
    const restored = Accounts.create({ ...local, store })
    const restoredSession = await restored.session.get()

    expect({ chainId: accounts.chain.get(), ...chains(status.session) })
      .toMatchInlineSnapshot(`
        {
          "accessKey": 42431,
          "accessKeys": [
            1337,
          ],
          "chainId": 42431,
        }
      `)
    expect({ chainId: restored.chain.get(), ...chains(restoredSession) })
      .toMatchInlineSnapshot(`
        {
          "accessKey": 42431,
          "accessKeys": [
            1337,
          ],
          "chainId": 42431,
        }
      `)
  })

  test("restores the access key of the stored selection at a first read that loads no chain, such as a plugin's reload outside a browser", async () => {
    const store = Store.memory()
    const localName =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]'
    await store.setItem(`${localName}:chain`, 42431)
    await store.setItem(localName, {
      state: {
        session: Session.from({
          accessKey: await createAccessKey(42431),
          accessKeys: [await createAccessKey(1337)],
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const reloads: (() => Promise<unknown>)[] = []
    const accounts = Accounts.create({
      ...options,
      chain: 1337,
      plugins: [
        Plugin.from({
          extend(_, context) {
            reloads.push(context.session.reload)
            return {}
          },
          id: 'tab',
        }),
      ],
      store,
    })

    await Promise.all(reloads.map((reload) => reload()))
    const session = await accounts.session.get()

    expect({ chainId: accounts.chain.get(), ...chains(session) })
      .toMatchInlineSnapshot(`
        {
          "accessKey": 42431,
          "accessKeys": [
            1337,
          ],
          "chainId": 42431,
        }
      `)
  })

  test("selects the access key of the instance's chain from a stored session without an `accessKey`, such as after another context switched to a chain without one", async () => {
    const store = Store.memory()
    const localName =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]'
    const reloads: (() => Promise<unknown>)[] = []
    const accounts = Accounts.create({
      ...options,
      chain: 1337,
      plugins: [
        Plugin.from({
          extend(_, context) {
            reloads.push(context.session.reload)
            return {}
          },
          id: 'tab',
        }),
      ],
      store,
    })
    const signedIn = (
      fields: Pick<
        Session.TempoIdSession,
        'accessKey' | 'accessKeys' | 'expiresAt'
      >,
    ) =>
      Session.from({
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        user: { email: 'user@example.com', id: 'user_1' },
        ...fields,
      })
    const expiresAt = Date.now() + 60 * 60 * 1000
    await store.setItem(localName, {
      state: {
        session: signedIn({
          accessKey: await createAccessKey(1337),
          expiresAt,
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    // Another tab switches to chain 42431, where the session holds no access key, and saves a refresh.
    await store.setItem(localName, {
      state: {
        session: signedIn({
          accessKeys: [await createAccessKey(1337)],
          expiresAt: expiresAt + 60_000,
        }),
      },
      version: 0,
    })
    await Promise.all(reloads.map((reload) => reload()))
    const session = await accounts.session.get()

    expect({ chainId: accounts.chain.get(), ...chains(session) })
      .toMatchInlineSnapshot(`
        {
          "accessKey": 1337,
          "accessKeys": undefined,
          "chainId": 1337,
        }
      `)
  })

  test('keeps the stored access key when the first read of the chain selection fails, and selects nothing until the selection loads', async () => {
    const memory = Store.memory()
    const localName =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]'
    // The first read of the selection fails, as a transient store error does.
    let failures = 1
    const store = Store.from({
      async getItem(key) {
        if (key === `${localName}:chain` && failures-- > 0)
          throw new Error('The store is unavailable.')
        return memory.getItem(key)
      },
      removeItem: (key) => memory.removeItem(key),
      setItem: (key, value) => memory.setItem(key, value),
    })
    await memory.setItem(`${localName}:chain`, 42431)
    await memory.setItem(localName, {
      state: {
        session: Session.from({
          accessKey: await createAccessKey(42431),
          accessKeys: [await createAccessKey(1337)],
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const reloads: (() => Promise<unknown>)[] = []
    const accounts = Accounts.create({
      ...options,
      chain: 1337,
      plugins: [
        Plugin.from({
          extend(_, context) {
            reloads.push(context.session.reload)
            return {}
          },
          id: 'tab',
        }),
      ],
      store,
    })

    await Promise.all(reloads.map((reload) => reload()))
    const session = await accounts.session.get()

    expect({ chainId: accounts.chain.get(), ...chains(session) })
      .toMatchInlineSnapshot(`
        {
          "accessKey": 42431,
          "accessKeys": [
            1337,
          ],
          "chainId": 42431,
        }
      `)
  })

  test("keeps the instance's own access key layout when another context on another chain saves a refresh of the same access keys", async () => {
    const store = Store.memory()
    const localName =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]'
    const reloads: (() => Promise<unknown>)[] = []
    const accounts = Accounts.create({
      ...options,
      chain: 1337,
      plugins: [
        Plugin.from({
          extend(_, context) {
            reloads.push(context.session.reload)
            return {}
          },
          id: 'tab',
        }),
      ],
      store,
    })
    const signedIn = (
      fields: Pick<
        Session.TempoIdSession,
        'accessKey' | 'accessKeys' | 'expiresAt'
      >,
    ) =>
      Session.from({
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        user: { email: 'user@example.com', id: 'user_1' },
        ...fields,
      })
    const expiresAt = Date.now() + 60 * 60 * 1000
    // This instance switched to chain 42431, where the session holds no access key.
    await store.setItem(`${localName}:chain`, 42431)
    await store.setItem(localName, {
      state: {
        session: signedIn({
          accessKeys: [await createAccessKey(1337)],
          expiresAt,
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    // Another tab, still on chain 1337, saves a refresh with the access key as its `accessKey`.
    await store.setItem(localName, {
      state: {
        session: signedIn({
          accessKey: { ...(await createAccessKey(1337)), lifetime: 3600 },
          expiresAt: expiresAt + 60_000,
        }),
      },
      version: 0,
    })
    await Promise.all(reloads.map((reload) => reload()))
    const session = await accounts.session.get()

    expect({
      chainId: accounts.chain.get(),
      expiresAt: session!.expiresAt! - expiresAt,
      lifetime: session!.accessKeys?.[0]?.lifetime,
      ...chains(session),
    }).toMatchInlineSnapshot(`
      {
        "accessKey": undefined,
        "accessKeys": [
          1337,
        ],
        "chainId": 42431,
        "expiresAt": 60000,
        "lifetime": 3600,
      }
    `)
  })

  test("takes the account of another context's sign-in of the same user without access keys", async () => {
    const store = Store.memory()
    const reloads: (() => Promise<unknown>)[] = []
    const accounts = Accounts.create({
      ...options,
      plugins: [
        Plugin.from({
          extend(_, context) {
            reloads.push(context.session.reload)
            return {}
          },
          id: 'tab',
        }),
      ],
      store,
    })
    const signedIn = (address: `0x${string}`, expiresAt: number) => ({
      state: {
        session: {
          accessToken: 'access-token',
          account: {
            address,
            keys: [],
            owner: 'webAuthn',
            realm: { id: 'default', name: 'Tempo' },
          },
          expiresAt,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        },
      },
      version: 0,
    })
    const expiresAt = Date.now() + 60 * 60 * 1000
    await store.setItem(name, signedIn(owner.address, expiresAt))
    await accounts.session.get()

    // Another tab signs the same user in again, with another account and no access key.
    await store.setItem(name, signedIn(accessKey.address, expiresAt + 60_000))
    await Promise.all(reloads.map((reload) => reload()))
    const session = await accounts.session.get()

    expect(
      session?.account?.address === accessKey.address,
    ).toMatchInlineSnapshot(`true`)
  })

  test('selects `chainId` with `from` only from that chain, after the earlier switches', async () => {
    const store = Store.memory()
    const accounts = Accounts.create({ ...options, store })

    await Promise.all([
      accounts.switchChain({ chainId: 42431 }),
      accounts.switchChain({ chainId: 4217, from: 4217 }),
    ])
    const kept = accounts.chain.get()
    await accounts.switchChain({ chainId: 4217, from: 42431 })

    expect({
      kept,
      selected: accounts.chain.get(),
    }).toMatchInlineSnapshot(`
      {
        "kept": 42431,
        "selected": 4217,
      }
    `)
  })

  test('selects the last call when two switches overlap', async () => {
    const store = Store.memory()
    const accounts = Accounts.create({ ...options, store })
    await save(store, {
      accessKey: await createAccessKey(4217),
      accessKeys: [await createAccessKey(42431)],
    })

    await Promise.all([
      accounts.switchChain({ chainId: 42431 }),
      accounts.switchChain({ chainId: 4217 }),
    ])
    const session = await accounts.session.get()

    expect(accounts.chain.get()).toMatchInlineSnapshot(`4217`)
    expect(chains(session)).toMatchInlineSnapshot(`
      {
        "accessKey": 4217,
        "accessKeys": [
          42431,
        ],
      }
    `)
  })

  test('keeps the account of a session without access keys at a switch to its own chain, and rejects a switch whose account read fails', async () => {
    const store = Store.memory()
    // A registered client ID, since a third-party client ID, such as an origin, sends no read.
    const accounts = Accounts.create({
      ...options,
      clientId: 'client_0123456789abcdef',
      store,
    })
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","client_0123456789abcdef",4217]',
      {
        state: {
          session: {
            accessToken: 'access-token',
            account: {
              address: owner.address,
              keys: [],
              owner: 'webAuthn',
              realm: { id: 'default', name: 'Tempo' },
            },
            expiresAt: Date.now() + 60 * 60 * 1000,
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          },
        },
        version: 0,
      },
    )

    await accounts.switchChain({ chainId: 4217 })
    const same = await accounts.session.get()
    // Tempo ID is unreachable, so the account read on the other chain fails.
    const error = await accounts
      .switchChain({ chainId: 42431 })
      .catch((error: Error) => error.name)
    const other = await accounts.session.get()

    expect(same?.account?.address).toBe(owner.address)
    expect(error).toMatchInlineSnapshot(`"Accounts.RequestError"`)
    expect(accounts.chain.get()).toMatchInlineSnapshot(`4217`)
    expect(other?.account?.address).toBe(owner.address)
  })

  test("runs the restore hooks, such as a redirect's callback, on the stored selection", async () => {
    const store = Store.memory()
    await store.setItem(`${name}:chain`, 42431)
    const seen: number[] = []
    const accounts = Accounts.create({
      ...options,
      plugins: [
        Plugin.from({
          hooks: {
            restore(context) {
              seen.push(context.config.chainId)
              return Promise.resolve()
            },
          },
          id: 'test',
        }),
      ],
      store,
    })

    await accounts.session.get()

    expect(seen).toMatchInlineSnapshot(`
      [
        42431,
      ]
    `)
  })

  test('parks the access key of a sign-in that a switch overtook, and keeps one that names another chain on purpose', async () => {
    const store = Store.memory()
    const accounts = Accounts.create({
      ...options,
      plugins: [
        Plugin.from({
          actions: (context) => ({
            start: () => context.session.change(),
          }),
          id: 'test',
        }),
      ],
      store,
    })
    const signedIn = async () =>
      Session.from({
        accessKey: await createAccessKey(4217),
        accessToken: 'access-token',
        expiresAt: Date.now() + 60 * 60 * 1000,
        refreshToken: 'refresh-token',
        user: { email: 'user@example.com', id: 'user_1' },
      })

    const overtaken = accounts.test.start()
    await accounts.switchChain({ chainId: 42431 })
    await overtaken.commit(await signedIn())
    const parked = await accounts.session.get()
    await accounts.test.start().commit(await signedIn())
    const named = await accounts.session.get()

    expect(chains(parked)).toMatchInlineSnapshot(`
      {
        "accessKey": undefined,
        "accessKeys": [
          4217,
        ],
      }
    `)
    expect(chains(named)).toMatchInlineSnapshot(`
      {
        "accessKey": 4217,
        "accessKeys": undefined,
      }
    `)
  })

  test('rejects, and selects nothing, when the save of the selection fails', async () => {
    const memory = Store.memory()
    const store = Store.from({
      ...memory,
      async setItem(key, value) {
        if (key.endsWith(':chain')) throw new Error('Write failed.')
        return memory.setItem(key, value)
      },
    })
    const accounts = Accounts.create({ ...options, store })
    await save(store, {
      accessKey: await createAccessKey(4217),
      accessKeys: [await createAccessKey(42431)],
    })

    const error = await accounts
      .switchChain({ chainId: 42431 })
      .catch((error: Error) => error)
    const session = await accounts.session.get()

    expect(error).toMatchInlineSnapshot(`[Error: Write failed.]`)
    expect(accounts.chain.get()).toMatchInlineSnapshot(`4217`)
    expect(chains(session)).toMatchInlineSnapshot(`
      {
        "accessKey": 4217,
        "accessKeys": [
          42431,
        ],
      }
    `)
  })

  test('restores the earlier selection when the save of the moved session fails', async () => {
    const memory = Store.memory()
    const store = Store.from({
      ...memory,
      async setItem(key, value) {
        if (key === name) throw new Error('Write failed.')
        return memory.setItem(key, value)
      },
    })
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessKey: await createAccessKey(4217),
          accessKeys: [await createAccessKey(42431)],
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const accounts = Accounts.create({ ...options, store })

    const error = await accounts
      .switchChain({ chainId: 42431 })
      .catch((error: Error) => error.message)
    const stored = await memory.getItem(`${name}:chain`)
    const held = await accounts.session.get()

    expect(error).toMatchInlineSnapshot(`"Write failed."`)
    expect(accounts.chain.get()).toMatchInlineSnapshot(`4217`)
    expect(stored).toMatchInlineSnapshot(`4217`)
    expect(chains(held)).toMatchInlineSnapshot(`
      {
        "accessKey": 4217,
        "accessKeys": [
          42431,
        ],
      }
    `)
  })

  test('keeps a sign-in that commits during a failed save of the moved session, and the selection', async () => {
    const memory = Store.memory()
    const gate = Promise.withResolvers<void>()
    const writes = { session: 0 }
    const store = Store.from({
      ...memory,
      async setItem(key, value) {
        // The switch's save of the moved session waits, then fails. Later saves succeed.
        if (key === name && ++writes.session === 1) {
          await gate.promise
          throw new Error('Write failed.')
        }
        return memory.setItem(key, value)
      },
    })
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessKey: await createAccessKey(4217),
          accessKeys: [await createAccessKey(42431)],
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const accounts = Accounts.create({
      ...options,
      plugins: [
        Plugin.from({
          actions: (context) => ({
            start: () => context.session.change(),
          }),
          id: 'test',
        }),
      ],
      store,
    })

    const switching = accounts
      .switchChain({ chainId: 42431 })
      .catch((error: Error) => error.message)
    await expect.poll(() => writes.session).toBe(1)
    const signingIn = accounts.test
      .start()
      .commit(
        Session.from({
          accessKey: await createAccessKey(42431),
          accessToken: 'access-token-2',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token-2',
          user: { email: 'other@example.com', id: 'user_2' },
        }),
      )
      .catch(() => undefined)
    await expect
      .poll(async () => (await accounts.session.get())?.user?.id)
      .toBe('user_2')
    gate.resolve()
    const [error] = await Promise.all([switching, signingIn])
    const held = await accounts.session.get()

    expect(error).toBeUndefined()
    expect(accounts.chain.get()).toMatchInlineSnapshot(`42431`)
    expect(await memory.getItem(`${name}:chain`)).toMatchInlineSnapshot(`42431`)
    expect(held?.user?.id).toMatchInlineSnapshot(`"user_2"`)
  })

  test('throws ChainInvalidError for a chain outside `chains`, and restores no stored selection outside them', async () => {
    const store = Store.memory()
    await store.setItem(`${name}:chain`, 31318)
    const accounts = Accounts.create({
      ...options,
      chains: [4217, 42431],
      store,
    })

    await accounts.session.get()
    const error = await accounts
      .switchChain({ chainId: 31318 })
      .catch((error: Error) => error)

    expect(error).toMatchInlineSnapshot(
      `[Accounts.ChainInvalidError: Invalid chain ID: 31318 is not a chain that the instance serves. Pass the ID of a chain in \`chains\`, such as \`tempo.id\`, or add it to \`chains\`.]`,
    )
    expect(accounts.chain.get()).toMatchInlineSnapshot(`4217`)
  })

  test('throws for a plugin whose ID is `switchChain`, a member of every instance', () => {
    const error = (() => {
      try {
        Accounts.create({
          ...options,
          plugins: [Plugin.from({ id: 'switchChain' })],
        })
      } catch (error) {
        return error
      }
    })()

    expect(error).toMatchInlineSnapshot(
      `[Error: Invalid plugin ID: switchChain is a member of every instance. Give the plugin another \`id\`.]`,
    )
  })

  test('refreshes once and retries with a fresh DPoP proof when Tempo ID refuses the access token during switchChain, and signs out when the refresh token is also refused', async () => {
    const dpop = await Dpop.create()
    const jkt = Dpop.thumbprint(dpop)
    const makeToken = (id: string, aud: string) =>
      [
        Base64.fromString(JSON.stringify({ alg: 'RS256', typ: 'at+jwt' }), {
          pad: false,
          url: true,
        }),
        Base64.fromString(
          JSON.stringify({
            aud,
            client_id: 'client_1',
            cnf: { jkt },
            exp: Math.floor(Date.now() / 1000) + 300,
            iat: Math.floor(Date.now() / 1000),
            jti: id,
            sub: 'user_1',
          }),
          { pad: false, url: true },
        ),
        'sig',
      ].join('.')

    const requests: string[] = []
    let origin = ''
    let first = ''
    let second = ''
    let mode: 'refresh' | 'revoke' = 'refresh'
    const server = Http.createServer((request, response) => {
      const parsed = new URL(
        request.url ?? '/',
        `http://${request.headers.host}`,
      )
      const url = `${parsed.origin}${parsed.pathname}`
      const auth = String(request.headers.authorization ?? '')
      const proof = String(request.headers.dpop ?? '')
      const token = auth.startsWith('DPoP ') ? auth.slice(5) : undefined
      jwtVerify(proof, EmbeddedJWK, { typ: 'dpop+jwt' })
        .then(async ({ payload, protectedHeader }) => {
          const expectedAth = token
            ? Base64.fromBytes(Hash.sha256(Bytes.fromString(token)), {
                pad: false,
                url: true,
              })
            : undefined
          const bound =
            (await calculateJwkThumbprint(protectedHeader.jwk!)) === jkt &&
            payload.htm === request.method &&
            payload.htu === url &&
            payload.ath === expectedAth
          const label =
            token === second ? 'v2' : token === first ? 'v1' : 'none'
          requests.push(
            `${request.method} ${parsed.pathname}${parsed.search} scheme=${auth.split(' ')[0] || 'none'} token=${label} bound=${bound}`,
          )
          response.setHeader('content-type', 'application/json')
          if (parsed.pathname === '/oauth2/token') {
            if (mode === 'revoke') {
              response.writeHead(400)
              return response.end(JSON.stringify({ error: 'invalid_grant' }))
            }
            response.writeHead(200)
            return response.end(
              JSON.stringify({
                access_token: second,
                expires_in: 300,
                refresh_token: 'refresh-token-2',
                token_type: 'DPoP',
              }),
            )
          }
          if (parsed.pathname === '/v1/account' && token !== second) {
            response.writeHead(401, {
              'www-authenticate': 'DPoP error="invalid_token"',
            })
            return response.end(
              JSON.stringify({
                error: 'invalid_token',
                reason: 'invalid_token',
              }),
            )
          }
          response.writeHead(200)
          response.end(
            JSON.stringify({
              id: 'user_1',
              tempo: [
                {
                  address: owner.address,
                  config: {
                    chainId: 1337,
                    owners: [
                      { owner: owner.address, type: 'webAuthn', weight: 1 },
                    ],
                    salt: `0x${'00'.repeat(32)}`,
                    threshold: 1,
                    version: '0x1',
                  },
                  realm: { id: 'default', name: 'Default' },
                },
              ],
            }),
          )
        })
        .catch((error: unknown) => {
          response.writeHead(500)
          response.end(String(error))
        })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    origin = `http://127.0.0.1:${port}`
    first = makeToken('v1', origin)
    second = makeToken('v2', origin)
    const key = `tempo-id:session:${JSON.stringify([origin, 'client_1', 42431])}`

    try {
      const store = Store.memory()
      await store.setItem(key, {
        state: {
          session: Session.from({
            accessKey: await createAccessKey(42431),
            accessToken: first,
            expiresAt: Date.now() + 60_000,
            refreshToken: 'refresh-token-1',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      })
      const accounts = Accounts.create({
        chain: 42431,
        clientId: 'client_1',
        dpop,
        store,
        url: origin,
      })

      await accounts.switchChain({ chainId: 1337 })
      const switched = await accounts.session.get()

      // When Tempo ID refuses both the access token and the refresh token, the session ends
      // and the chain stays unchanged.
      mode = 'revoke'
      const revokedStore = Store.memory()
      await revokedStore.setItem(key, {
        state: {
          session: Session.from({
            accessKey: await createAccessKey(42431),
            accessToken: first,
            expiresAt: Date.now() + 60_000,
            refreshToken: 'refresh-token-1',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      })
      const revoked = Accounts.create({
        chain: 42431,
        clientId: 'client_1',
        dpop,
        store: revokedStore,
        url: origin,
      })
      await revoked.session.get()
      const error = await revoked
        .switchChain({ chainId: 1337 })
        .catch((error: unknown) => error)

      expect({
        account: switched?.account?.address,
        chainId: accounts.config.chainId,
        refreshed: switched?.accessToken === second,
        requests,
        revokedChainId: revoked.config.chainId,
        revokedError: error instanceof Error ? error.name : undefined,
        revokedStatus: revoked.session.status.get().status,
      }).toMatchInlineSnapshot(`
        {
          "account": "0x14791697260E4c9A71f18484C9f997B308e59325",
          "chainId": 1337,
          "refreshed": true,
          "requests": [
            "GET /v1/account?chain=1337&client_id=client_1 scheme=DPoP token=v1 bound=true",
            "POST /oauth2/token scheme=none token=none bound=true",
            "GET /v1/account?chain=1337&client_id=client_1 scheme=DPoP token=v2 bound=true",
            "GET /v1/account?chain=1337&client_id=client_1 scheme=DPoP token=v1 bound=true",
            "POST /oauth2/token scheme=none token=none bound=true",
          ],
          "revokedChainId": 42431,
          "revokedError": "Accounts.SignedOutError",
          "revokedStatus": "signedOut",
        }
      `)
    } finally {
      server.close()
    }
  })

  test('keeps the switched chain and moved session when an afterSignIn hook throws', async () => {
    const store = Store.memory()
    const [mainnet, moderato] = await Promise.all([
      createAccessKey(4217),
      createAccessKey(42431),
    ])
    await save(store, {
      accessKey: mainnet,
      accessKeys: [mainnet, moderato],
    })
    let hookCalls = 0
    const accounts = Accounts.create({
      ...options,
      chains: [4217, 42431],
      plugins: [
        Plugin.from({
          hooks: {
            afterSignIn: () => {
              hookCalls += 1
              throw new Error('afterSignIn failed')
            },
          },
          id: 'failing',
        }),
      ],
      store,
    })

    await accounts.session.get()
    await accounts.switchChain({ chainId: 42431 })

    expect({
      chain: accounts.chain.get(),
      chains: chains(await accounts.session.get()),
      hookCalls,
    }).toMatchInlineSnapshot(`
      {
        "chain": 42431,
        "chains": {
          "accessKey": 42431,
          "accessKeys": [
            4217,
          ],
        },
        "hookCalls": 1,
      }
    `)
  })
})

describe('Plugin.Context.session.recover', () => {
  test('resolves without a session from a call in the `actions` and the `setup` of a plugin', async () => {
    const calls: Promise<unknown>[] = []
    Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      plugins: [
        Plugin.from({
          actions(context) {
            calls.push(
              context.session.recover({
                refusedToken: 'access-token',
                requestedAt: Date.now(),
              }),
            )
            return {}
          },
          id: 'record',
          setup(context) {
            calls.push(
              context.session.recover({
                refusedToken: 'access-token',
                requestedAt: Date.now(),
              }),
            )
          },
        }),
      ],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    const results = await Promise.all(calls)

    expect(results).toMatchInlineSnapshot(`
      [
        {
          "received": false,
          "session": undefined,
        },
        {
          "received": false,
          "session": undefined,
        },
      ]
    `)
  })
})

describe('Plugin.Context.session.refresh', () => {
  test('sends no request, runs no `before`, and returns the session, when the session holds another refresh token', async () => {
    const store = Store.memory()
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]',
      {
        state: {
          session: Session.from({
            accessToken: 'access-token-b',
            expiresAt: Date.now() + 3_600_000,
            refreshToken: 'refresh-token-b',
            user: { email: 'other@example.com', id: 'user_2' },
          }),
        },
        version: 0,
      },
    )
    const events: string[] = []
    const contexts: Plugin.Context[] = []
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      fetch: ((input: RequestInfo | URL) => {
        events.push(new URL(String(input)).pathname)
        return Promise.resolve(
          Response.json({
            access_token: 'access-token-1',
            expires_in: 3600,
            refresh_token: 'refresh-token-1',
            token_type: 'Bearer',
          }),
        )
      }) as typeof globalThis.fetch,
      plugins: [
        Plugin.from({
          id: 'record',
          setup(context) {
            contexts.push(context)
          },
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()

    // The refresh names the refresh token of an earlier session, which another user's sign-in
    // replaced.
    const session = await contexts[0]!.session.refresh({
      after: () => {
        events.push('after')
      },
      before: () => {
        events.push('before')
        return Promise.resolve()
      },
      refreshToken: 'refresh-token-a',
    })

    expect({ accessToken: session?.accessToken, events })
      .toMatchInlineSnapshot(`
      {
        "accessToken": "access-token-b",
        "events": [],
      }
    `)
  })

  test('runs `before` before the request, and sends no request and keeps the session when it rejects, also with a refusal marked `signedIn`', async () => {
    const store = Store.memory()
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]',
      {
        state: {
          session: Session.from({
            accessToken: 'access-token-0',
            expiresAt: Date.now() + 3_600_000,
            refreshToken: 'refresh-token-0',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const events: string[] = []
    const contexts: Plugin.Context[] = []
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        const body = new URLSearchParams(String(init?.body))
        events.push(
          `${new URL(String(input)).pathname} ${body.get('refresh_token')}`,
        )
        return Promise.resolve(
          Response.json({
            access_token: 'access-token-1',
            expires_in: 3600,
            refresh_token: 'refresh-token-1',
            token_type: 'Bearer',
          }),
        )
      }) as typeof globalThis.fetch,
      plugins: [
        Plugin.from({
          id: 'record',
          setup(context) {
            contexts.push(context)
          },
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()
    const [context] = contexts

    const failed = await context!.session
      .refresh({
        before: () => Promise.reject(new Error('The record failed.')),
        refreshToken: 'refresh-token-0',
      })
      .catch((error: Error) => error.message)
    // Tempo ID refused no token of the session, so a refusal from `before` never ends it.
    const refused = await context!.session
      .refresh({
        before: () =>
          Promise.reject(
            new Accounts.RequestError({
              code: 'invalid_token',
              message: 'The access token is invalid.',
              reason: 'invalid_token',
              signedIn: true,
              status: 401,
            }),
          ),
        refreshToken: 'refresh-token-0',
      })
      .catch((error: Accounts.RequestError) => error.reason)
    const kept = context!.session.get()?.accessToken
    const refreshed = await context!.session.refresh({
      after: (session) => {
        events.push(`after ${session.accessToken}`)
      },
      before: () => {
        events.push('before')
        return Promise.resolve()
      },
      refreshToken: 'refresh-token-0',
    })

    expect({
      events,
      failed,
      kept,
      refreshed: refreshed?.accessToken,
      refused,
    }).toMatchInlineSnapshot(`
      {
        "events": [
          "before",
          "/oauth2/token refresh-token-0",
          "after access-token-1",
        ],
        "failed": "The record failed.",
        "kept": "access-token-0",
        "refreshed": "access-token-1",
        "refused": "invalid_token",
      }
    `)
  })

  test('joins `session.refresh` in progress, which sends one request', async () => {
    const store = Store.memory()
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]',
      {
        state: {
          session: Session.from({
            accessToken: 'access-token-0',
            expiresAt: Date.now() + 3_600_000,
            refreshToken: 'refresh-token-0',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const requests: string[] = []
    const contexts: Plugin.Context[] = []
    // Tempo ID refuses the client at the refresh, which keeps the session and the refresh token.
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      fetch: ((input: RequestInfo | URL) => {
        requests.push(new URL(String(input)).pathname)
        return Promise.resolve(
          Response.json({ error: 'invalid_client' }, { status: 401 }),
        )
      }) as typeof globalThis.fetch,
      plugins: [
        Plugin.from({
          id: 'record',
          setup(context) {
            contexts.push(context)
          },
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()

    const results = await Promise.all([
      accounts.session
        .refresh()
        .catch((error: Accounts.RequestError) => error.code),
      contexts[0]!.session
        .refresh({ refreshToken: 'refresh-token-0' })
        .catch((error: Accounts.RequestError) => error.code),
    ])

    expect({ requests, results }).toMatchInlineSnapshot(`
      {
        "requests": [
          "/oauth2/token",
        ],
        "results": [
          "invalid_client",
          "invalid_client",
        ],
      }
    `)
  })

  test('skips `before` when preparing the pending rotation fails, and withdraws the pending rotation when `before` rejects', async () => {
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]'
    const memory = Store.memory()
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token-0',
          expiresAt: Date.now() + 3_600_000,
          refreshToken: 'refresh-token-0',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    let failRotated = true
    const store = Store.from({
      getItem: (key) => memory.getItem(key),
      local: true,
      removeItem: (key) => memory.removeItem(key),
      async setItem(key, value, options) {
        if (failRotated && key.endsWith(':rotated'))
          throw new Error('The rotation write failed.')
        return memory.setItem(key, value, options)
      },
    })
    const events: string[] = []
    const contexts: Plugin.Context[] = []
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      fetch: ((input: RequestInfo | URL) => {
        events.push(new URL(String(input)).pathname)
        return Promise.resolve(
          Response.json({
            access_token: 'access-token-1',
            expires_in: 3600,
            refresh_token: 'refresh-token-1',
            token_type: 'Bearer',
          }),
        )
      }) as typeof globalThis.fetch,
      plugins: [
        Plugin.from({
          id: 'record',
          setup(context) {
            contexts.push(context)
          },
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()
    const [context] = contexts

    const prepareFailed = await context!.session
      .refresh({
        before: () => {
          events.push('before:prepareFailed')
          return Promise.resolve()
        },
        refreshToken: 'refresh-token-0',
      })
      .catch((error: Error) => error.message)

    failRotated = false
    const beforeFailed = await context!.session
      .refresh({
        before: () => {
          events.push('before:reject')
          return Promise.reject(new Error('The caller record failed.'))
        },
        refreshToken: 'refresh-token-0',
      })
      .catch((error: Error) => error.message)
    const pendingAfterReject = await memory.getItem(`${name}:rotated`)

    expect({
      beforeFailed,
      events,
      pendingAfterReject,
      prepareFailed,
    }).toMatchInlineSnapshot(`
      {
        "beforeFailed": "The caller record failed.",
        "events": [
          "before:reject",
        ],
        "pendingAfterReject": [],
        "prepareFailed": "The rotation write failed.",
      }
    `)
  })

  test('starts a fresh refresh when a joined refresh resolves with the refused refresh token, and lets concurrent `session.accessToken` join it', async () => {
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]'
    const store = Store.memory()
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token-0',
          expiresAt: Date.now() + 3_600_000,
          refreshToken: 'refresh-token-0',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const events: string[] = []
    const contexts: Plugin.Context[] = []
    let releaseHook!: () => void
    let hookEntered!: () => void
    const entered = new Promise<void>((resolve) => {
      hookEntered = resolve
    })
    const gate = new Promise<void>((resolve) => {
      releaseHook = resolve
    })
    let tokenIndex = 0
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        const body = new URLSearchParams(String(init?.body))
        tokenIndex += 1
        events.push(
          `${new URL(String(input)).pathname} ${body.get('refresh_token')}`,
        )
        return Promise.resolve(
          Response.json({
            access_token: `access-token-${tokenIndex}`,
            // Short expiry on the first replacement so a concurrent `session.accessToken()` waits
            // for the follow-up refresh.
            expires_in: tokenIndex === 1 ? 2 : 3600,
            refresh_token: `refresh-token-${tokenIndex}`,
            token_type: 'Bearer',
          }),
        )
      }) as typeof globalThis.fetch,
      plugins: [
        Plugin.from({
          hooks: {
            async afterSignIn(_context, session) {
              if (session.accessToken === 'access-token-1') {
                hookEntered()
                await gate
              }
            },
          },
          id: 'record',
          setup(context) {
            contexts.push(context)
          },
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()
    const [context] = contexts

    // Start an ordinary refresh that commits `access-token-1` / `refresh-token-1` and pauses in
    // its `afterSignIn` hook while `rotating` stays pending.
    const first = accounts.session.refresh()
    await entered
    const recovered = context!.session.refresh({
      after: (session) => {
        events.push(`after ${session.accessToken}`)
      },
      before: () => {
        events.push('before')
        return Promise.resolve()
      },
      refreshToken: 'refresh-token-1',
    })
    const concurrentToken = accounts.session.accessToken()
    releaseHook()
    const [firstSession, recoveredSession, token] = await Promise.all([
      first,
      recovered,
      concurrentToken,
    ])

    expect({
      events,
      first: firstSession?.accessToken,
      recovered: recoveredSession?.accessToken,
      token,
    }).toMatchInlineSnapshot(`
      {
        "events": [
          "/oauth2/token refresh-token-0",
          "before",
          "/oauth2/token refresh-token-1",
          "after access-token-2",
        ],
        "first": "access-token-1",
        "recovered": "access-token-2",
        "token": "access-token-2",
      }
    `)
  })

  test('runs `after` before session subscribers observe the committed session', async () => {
    const store = Store.memory()
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]',
      {
        state: {
          session: Session.from({
            accessToken: 'access-token-0',
            expiresAt: Date.now() + 3_600_000,
            refreshToken: 'refresh-token-0',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const events: string[] = []
    const contexts: Plugin.Context[] = []
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      fetch: (() =>
        Promise.resolve(
          Response.json({
            access_token: 'access-token-1',
            expires_in: 3600,
            refresh_token: 'refresh-token-1',
            token_type: 'Bearer',
          }),
        )) as typeof globalThis.fetch,
      plugins: [
        Plugin.from({
          id: 'record',
          setup(context) {
            contexts.push(context)
          },
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()
    accounts.session.subscribe((session) => {
      if (session) events.push(`subscribe ${session.accessToken}`)
    })

    await contexts[0]!.session.refresh({
      after: (session) => {
        events.push(`after ${session.accessToken}`)
      },
      refreshToken: 'refresh-token-0',
    })

    expect(events).toMatchInlineSnapshot(`
      [
        "after access-token-1",
        "subscribe access-token-1",
      ]
    `)
  })
})

describe('Plugin.Context.session.exclusive', () => {
  test('orders a Web Lock holder with a caller that has only the memory store lock', async () => {
    const store = Store.memory()
    const order: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'client_test',
      plugins: [
        Plugin.from({
          actions: (context) => ({
            run: () =>
              context.session.exclusive(async () => {
                const next = store.lock!(
                  'tempo-id:session:["http://127.0.0.1:9","client_test",42431]:store',
                  () => {
                    order.push('store')
                    return Promise.resolve()
                  },
                )
                // A free lock starts its callback in the next microtask.
                await Promise.resolve()
                order.push('exclusive')
                return { next }
              }),
          }),
          id: 'test',
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })

    const { next } = await accounts.test.run()
    await next

    expect(order).toMatchInlineSnapshot(`
      [
        "exclusive",
        "store",
      ]
    `)
  })
})

describe('Plugin.Context.session.reload', () => {
  test('adopts no session that a refusal ended, while its end waits for the lock, and runs no hook', async () => {
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const store = Store.memory()
    const signIns: string[] = []
    const contexts: Plugin.Context[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      plugins: [
        Plugin.from({
          hooks: {
            afterSignIn: (_context, session) => {
              signIns.push(session.user!.id)
            },
          },
          id: 'record',
          setup(context) {
            contexts.push(context)
          },
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()
    const [context] = contexts

    // The lock holds the refusal's end, so the store keeps the ended session during the reload.
    const reloaded = await context!.session.exclusive(async () => {
      await context!.session
        .change()
        .fail(
          new Accounts.RequestError({
            code: 'access_denied',
            message: 'Refused.',
            signedIn: true,
            status: 400,
          }),
        )
        .catch(() => undefined)
      return context!.session.reload({ hooks: true })
    })
    await expect
      .poll(async () => (await store.getItem(name)) as unknown)
      .toMatchObject({ state: { session: undefined } })

    expect({
      reloaded: reloaded?.user?.id,
      signIns,
    }).toMatchInlineSnapshot(`
      {
        "reloaded": undefined,
        "signIns": [],
      }
    `)
  })

  test("adopts another context's sign-out, and reads none of the revocation entries", async () => {
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const memory = Store.memory()
    const calls: string[] = []
    const store = Store.from({
      ...memory,
      getItem: (key) => {
        calls.push(`getItem ${key.slice(name.length)}`)
        return memory.getItem(key)
      },
      lock: (key, fn) => {
        calls.push(`lock ${key.slice(name.length)}`)
        return memory.lock!(key, fn)
      },
    })
    const contexts: Plugin.Context[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      plugins: [
        Plugin.from({
          id: 'record',
          setup(context) {
            contexts.push(context)
          },
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.session.get()
    const [context] = contexts

    // Another process's sign-out empties the store, and revoked the stored refresh token.
    await memory.setItem(name, { state: {}, version: 0 })
    calls.length = 0
    const reloaded = await context!.session.reload()
    // A later hold of the lock runs after any hold that the reload queued.
    await context!.session.exclusive(() => Promise.resolve())

    expect({ calls, reloaded }).toMatchInlineSnapshot(`
      {
        "calls": [
          "getItem ",
          "lock :store",
        ],
        "reloaded": undefined,
      }
    `)
  })
})
