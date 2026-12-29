/**
 * Tests the instance's session reads and its refresh without a server.
 * @module
 */
import * as Fs from 'node:fs/promises'
import * as Http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as Os from 'node:os'
import * as Path from 'node:path'
import { Base64, Bytes, Hash, WebCryptoP256 } from 'ox'
import { KeyAuthorization, SignatureEnvelope } from 'ox/tempo'
import { Account } from 'viem/tempo'
import { describe, expect, onTestFinished, test, vi } from 'vite-plus/test'
import * as Accounts from '../Accounts.js'
import * as Plugin from '../Plugin.js'
import * as Session from '../Session.js'
import * as Store from '../Store.js'
import * as AccessKey from './AccessKey.js'
import * as Api from './Api.js'
import * as ApiAccount from './ApiAccount.js'

const owner = Account.fromSecp256k1(
  '0x0123456789012345678901234567890123456789012345678901234567890123',
)

describe('authorize', () => {
  test('keeps the tokens of an authorization whose read of the account fails, and revokes them at the sign-out', async () => {
    const idToken = `e30.${Base64.fromString(
      JSON.stringify({
        aud: 'tempo-example-web',
        email: 'user@example.com',
        exp: Math.floor(Date.now() / 1000) + 600,
        iss: 'https://id.invalid',
        sub: 'user_1',
      }),
      { pad: false, url: true },
    )}.sig`
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'tempo-example-web',
      fetch: (input, init) => {
        const { pathname } = new URL(String(input))
        const token = new URLSearchParams(String(init?.body)).get('token')
        requests.push(
          `${init?.method ?? 'GET'} ${pathname}${token ? ` ${token}` : ''}`,
        )
        if (pathname === '/v1/auth/session')
          return Promise.resolve(Response.json({ user: { id: 'user_1' } }))
        if (pathname === '/v1/authorize')
          return Promise.resolve(
            Response.json({
              tokens: {
                access_token: 'access-new',
                expires_in: 3600,
                id_token: idToken,
                refresh_token: 'refresh-new',
              },
              type: 'tokens',
            }),
          )
        if (pathname === '/v1/account')
          return Promise.resolve(
            Response.json(
              { error: 'temporarily_unavailable' },
              { status: 503 },
            ),
          )
        return Promise.resolve(new Response(null, { status: 200 }))
      },
      redirectUri: 'https://app.example/',
      store: Store.memory(),
      url: 'https://id.invalid',
    })

    const session = await accounts.authorize({ accessKey: false })
    await accounts.signOut()
    await expect
      .poll(() => requests.some((entry) => entry.includes('/oauth2/revoke')))
      .toBe(true)

    expect({
      account: session?.account,
      refreshToken: session?.refreshToken,
    }).toMatchInlineSnapshot(`
      {
        "account": undefined,
        "refreshToken": "refresh-new",
      }
    `)
    expect(requests).toMatchInlineSnapshot(`
      [
        "GET /v1/auth/session",
        "POST /v1/authorize",
        "GET /v1/account",
        "POST /oauth2/revoke refresh-new",
      ]
    `)
  })

  test('sends the authorization with no check of the Tempo ID session, for an instance that holds a session', async () => {
    const memory = Store.memory()
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'tempo-example-web',
      fetch: (input, init) => {
        const url = new URL(String(input))
        if (url.pathname.startsWith('/v1/'))
          requests.push(`${init?.method ?? 'GET'} ${url.pathname}`)
        return globalThis.fetch(input, init)
      },
      redirectUri: 'https://app.example/',
      store: memory,
      url: 'https://id.invalid',
    })
    await memory.setItem(
      'tempo-id:session:["https://id.invalid","tempo-example-web",42431]',
      {
        state: {
          session: await expired({
            accessToken: 'a',
            expiresIn: 3_600_000,
            valid: true,
          }),
        },
        version: 0,
      },
    )

    await accounts.authorize({ accessKey: false }).catch(() => undefined)

    expect(requests).toMatchInlineSnapshot(`
      [
        "POST /v1/authorize",
      ]
    `)
  })
})

describe('getSession', () => {
  test('shows no authorization for a call with `reauthorize` after a sign-out without `everywhere`', async () => {
    const accounts = Accounts.create({
      clientId: 'tempo-example-web',
      store: Store.memory(),
      url: 'https://id.invalid',
    })
    await accounts.session.get()
    await accounts.signOut()
    const statuses: string[] = []
    accounts.session.status.subscribe((status) => statuses.push(status.status))

    const session = await accounts.session.get({ reauthorize: true })

    expect(session).toMatchInlineSnapshot(`undefined`)
    expect(statuses).toMatchInlineSnapshot(`[]`)
  })

  test('reads the sign-out mark from the store once for a call with `reauthorize` that authorizes', async () => {
    const store = Store.memory()
    const reads: string[] = []
    const accounts = Accounts.create({
      clientId: 'tempo-example-web',
      store: {
        ...store,
        getItem(key) {
          if (key.endsWith(':signed-out')) reads.push(key)
          return store.getItem(key)
        },
      },
      redirectUri: 'https://app.example/',
      url: 'https://id.invalid',
    })
    await accounts.session.get()

    await accounts.session.get({ reauthorize: true }).catch(() => undefined)

    expect(reads.length).toMatchInlineSnapshot(`1`)
  })

  test('sends one authorization for overlapping calls with `reauthorize`', async () => {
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

    await Promise.all([
      accounts.session.get({ reauthorize: true }).catch(() => undefined),
      accounts.session.get({ reauthorize: true }).catch(() => undefined),
    ])

    expect(requests).toMatchInlineSnapshot(`
      [
        "GET /v1/auth/session",
      ]
    `)
  })

  test('sends the renewal of an expired session with no check of the Tempo ID session', async () => {
    const memory = Store.memory()
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'tempo-example-web',
      fetch: (input, init) => {
        const url = new URL(String(input))
        if (url.pathname.startsWith('/v1/'))
          requests.push(`${init?.method ?? 'GET'} ${url.pathname}`)
        return globalThis.fetch(input, init)
      },
      redirectUri: 'https://app.example/',
      store: memory,
      url: 'https://id.invalid',
    })
    await memory.setItem(
      'tempo-id:session:["https://id.invalid","tempo-example-web",42431]',
      {
        state: {
          session: await expired({ accessToken: 'a', expiresIn: -1000 }),
        },
        version: 0,
      },
    )

    await accounts.session.get({ reauthorize: true }).catch(() => undefined)

    expect(requests).toMatchInlineSnapshot(`
      [
        "POST /v1/authorize",
      ]
    `)
  })

  test('sends no authorization, and returns the stored session, for an instance with `resource`', async () => {
    const memory = Store.memory()
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'tempo-example-web',
      fetch: (input, init) => {
        requests.push(
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        return globalThis.fetch(input, init)
      },
      resource: 'https://api.example/mcp',
      store: memory,
      url: 'https://id.invalid',
    })
    await memory.setItem(
      'tempo-id:session:["https://id.invalid","tempo-example-web",42431,["https://api.example/mcp"]]',
      {
        state: {
          session: await expired({
            accessToken: 'a',
            expiresIn: 3_600_000,
            valid: true,
          }),
        },
        version: 0,
      },
    )

    const authorized = await accounts.authorize()

    expect({
      accessToken: authorized?.accessToken,
      requests,
      status: accounts.session.status.get().status,
    }).toMatchInlineSnapshot(`
      {
        "accessToken": "a",
        "requests": [],
        "status": "signedIn",
      }
    `)
  })

  test("sends no authorization, and returns the stored session, for an instance without `resource` whose session's access token names a resource", async () => {
    const memory = Store.memory()
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'tempo-example-web',
      fetch: (input, init) => {
        requests.push(
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        return globalThis.fetch(input, init)
      },
      redirectUri: 'https://app.example/',
      store: memory,
      url: 'https://id.invalid',
    })
    // A sign-in that named `resource` in its own call holds tokens for that resource.
    const accessToken = token({
      aud: ['https://api.example/mcp', 'https://id.invalid/oauth2/userinfo'],
      iss: 'https://id.invalid',
    })
    await memory.setItem(
      'tempo-id:session:["https://id.invalid","tempo-example-web",42431]',
      {
        state: {
          session: await expired({
            accessToken,
            expiresIn: 3_600_000,
            valid: true,
          }),
        },
        version: 0,
      },
    )

    const authorized = await accounts.authorize()

    expect({
      kept: authorized?.accessToken === accessToken,
      requests,
      status: accounts.session.status.get().status,
    }).toMatchInlineSnapshot(`
      {
        "kept": true,
        "requests": [],
        "status": "signedIn",
      }
    `)
  })

  test("sends no renewal, and leaves the visitor signed out, for `session.get` with `reauthorize` on an instance without `resource` whose expired session's access token names a resource", async () => {
    const memory = Store.memory()
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'tempo-example-web',
      fetch: (input, init) => {
        const url = new URL(String(input))
        if (url.pathname.startsWith('/v1/'))
          requests.push(`${init?.method ?? 'GET'} ${url.pathname}`)
        return globalThis.fetch(input, init)
      },
      redirectUri: 'https://app.example/',
      store: memory,
      url: 'https://id.invalid',
    })
    // A sign-in that named `resource` in its own call holds tokens for that resource.
    const accessToken = token({
      aud: ['https://api.example/mcp', 'https://id.invalid/oauth2/userinfo'],
      iss: 'https://id.invalid',
    })
    await memory.setItem(
      'tempo-id:session:["https://id.invalid","tempo-example-web",42431]',
      {
        state: { session: await expired({ accessToken, expiresIn: -1000 }) },
        version: 0,
      },
    )

    const session = await accounts.session.get({ reauthorize: true })

    expect({
      requests,
      session,
      status: accounts.session.status.get().status,
    }).toMatchInlineSnapshot(`
      {
        "requests": [],
        "session": undefined,
        "status": "signedOut",
      }
    `)
  })

  test("sends the renewal of an expired session whose access token names only Tempo ID's origin", async () => {
    const memory = Store.memory()
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'tempo-example-web',
      fetch: (input, init) => {
        const url = new URL(String(input))
        if (url.pathname.startsWith('/v1/'))
          requests.push(`${init?.method ?? 'GET'} ${url.pathname}`)
        return globalThis.fetch(input, init)
      },
      redirectUri: 'https://app.example/',
      store: memory,
      url: 'https://id.invalid',
    })
    // Tempo ID's public origin, `iss`, can differ from the instance's `url`.
    const accessToken = token({
      aud: ['https://id.example', 'https://id.example/oauth2/userinfo'],
      iss: 'https://id.example',
    })
    await memory.setItem(
      'tempo-id:session:["https://id.invalid","tempo-example-web",42431]',
      {
        state: { session: await expired({ accessToken, expiresIn: -1000 }) },
        version: 0,
      },
    )

    await accounts.session.get({ reauthorize: true }).catch(() => undefined)

    expect(requests).toMatchInlineSnapshot(`
      [
        "POST /v1/authorize",
      ]
    `)
  })

  test('refuses, sends no authorization, and settles the status, for an instance with `resource` and no stored session', async () => {
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'tempo-example-web',
      fetch: (input, init) => {
        requests.push(
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        return globalThis.fetch(input, init)
      },
      resource: ['https://api.example/mcp'],
      store: Store.memory(),
      url: 'https://id.invalid',
    })

    const error = await accounts.authorize().catch((error: unknown) => error)

    expect({
      code: (error as Accounts.RequestError).code,
      field: (error as Accounts.RequestError).field,
      requests,
      status: accounts.session.status.get().status,
    }).toMatchInlineSnapshot(`
      {
        "code": "interaction_required",
        "field": "resource",
        "requests": [],
        "status": "signedOut",
      }
    `)
  })

  test('returns no session, and sends no authorization, for `session.get` with `reauthorize` on an instance with `resource` and no stored session', async () => {
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'tempo-example-web',
      fetch: (input, init) => {
        requests.push(
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        return globalThis.fetch(input, init)
      },
      resource: ['https://api.example/mcp'],
      store: Store.memory(),
      url: 'https://id.invalid',
    })

    const session = await accounts.session.get({ reauthorize: true })

    expect({
      requests,
      session,
      status: accounts.session.status.get().status,
    }).toMatchInlineSnapshot(`
      {
        "requests": [],
        "session": undefined,
        "status": "signedOut",
      }
    `)
  })

  test.each([
    { challenge: 'nonce-b' },
    { accessKey: false as const },
    { account: '0x000000000000000000000000000000000000dEaD' as const },
    { passkey: true },
  ])(
    'refuses %o, sends no authorization, and keeps the stored session, for an instance with `resource`',
    async (parameters) => {
      const memory = Store.memory()
      const requests: string[] = []
      const accounts = Accounts.create({
        chain: 42431,
        clientId: 'tempo-example-web',
        fetch: (input, init) => {
          requests.push(
            `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
          )
          return globalThis.fetch(input, init)
        },
        resource: 'https://api.example/mcp',
        store: memory,
        url: 'https://id.invalid',
      })
      await memory.setItem(
        'tempo-id:session:["https://id.invalid","tempo-example-web",42431,["https://api.example/mcp"]]',
        {
          state: {
            session: {
              ...(await expired({
                accessToken: 'a',
                expiresIn: 3_600_000,
                valid: true,
              })),
              challengeSignature: '0x01',
            },
          },
          version: 0,
        },
      )

      const error = await accounts
        .authorize(parameters)
        .catch((error: unknown) => error)
      const session = await accounts.session.get()

      expect({
        accessToken: session?.accessToken,
        challengeSignature: session?.challengeSignature,
        code: (error as Accounts.RequestError).code,
        message: (error as Accounts.RequestError).message,
        requests,
        status: accounts.session.status.get().status,
      }).toMatchInlineSnapshot(`
        {
          "accessToken": "a",
          "challengeSignature": "0x01",
          "code": "interaction_required",
          "message": "Authorization refused: a session or an instance with \`resource\` authorizes only through a sign-in on a page. Sign in with a redirect or the dialog.",
          "requests": [],
          "status": "signedIn",
        }
      `)
    },
  )

  test("returns the stored session for an instance with `resource` and a call that names the session's own account", async () => {
    const memory = Store.memory()
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'tempo-example-web',
      resource: 'https://api.example/mcp',
      store: memory,
      url: 'https://id.invalid',
    })
    await memory.setItem(
      'tempo-id:session:["https://id.invalid","tempo-example-web",42431,["https://api.example/mcp"]]',
      {
        state: {
          session: await expired({
            accessToken: 'a',
            expiresIn: 3_600_000,
            valid: true,
          }),
        },
        version: 0,
      },
    )

    const authorized = await accounts.authorize({ account: owner.address })

    expect(authorized?.accessToken).toMatchInlineSnapshot(`"a"`)
  })

  test("sends the authorization for an instance with an empty `resource`, which names Tempo ID's origin", async () => {
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'tempo-example-web',
      fetch: (input, init) => {
        requests.push(
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        return globalThis.fetch(input, init)
      },
      resource: [],
      store: Store.memory(),
      url: 'https://id.invalid',
    })

    await accounts.authorize().catch(() => undefined)

    expect(requests.length > 0).toMatchInlineSnapshot(`true`)
  })

  test("refuses the renewal of the app's own expired access key with no request, in place of a new access key", async () => {
    const memory = Store.memory()
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'tempo-example-web',
      fetch: (input, init) => {
        requests.push(
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        return globalThis.fetch(input, init)
      },
      store: memory,
      url: 'https://id.invalid',
    })
    // The sign-in named the app's own access key by its public key, so the session holds no material.
    const saved = await expired({ accessToken: 'a', expiresIn: -1000 })
    const { privateKey: _, ...accessKey } =
      saved.accessKey as AccessKey.AccessKey
    await memory.setItem(
      'tempo-id:session:["https://id.invalid","tempo-example-web",42431]',
      {
        state: {
          session: Session.from({
            ...saved,
            accessKey: { ...accessKey, lifetime: 3600 },
          }),
        },
        version: 0,
      },
    )

    const session = await accounts.session
      .get({ reauthorize: true })
      .catch((error: Error) => error.message)

    expect({ requests, session }).toMatchInlineSnapshot(`
      {
        "requests": [
          "POST /oauth2/revoke",
        ],
        "session": undefined,
      }
    `)
  })

  test('ends the restore of an expired access key that only a passkey signed with no authorization request, also through `authorize` with `skip` as in React, and requests the renewal of one that another owner signed for its lifetime', async () => {
    const saved = await expired({ accessToken: 'a', expiresIn: -1000 })
    const accessKey = saved.accessKey as AccessKey.AccessKey
    /**
     * Restores a session whose expired access key holds `signature`, with `restores`. Returns the
     * lifetime that each authorization requested, in minutes.
     */
    async function restore(options: {
      restores?:
        | ((
            accounts: Pick<Accounts.Accounts<[]>, 'authorize' | 'session'>,
          ) => Promise<unknown>)
        | undefined
      signature: AccessKey.AccessKey['keyAuthorization']['signature']
    }) {
      const {
        restores = (accounts) => accounts.session.get({ reauthorize: true }),
        signature,
      } = options
      const lifetimes: number[] = []
      const store = Store.memory()
      await store.setItem(
        'tempo-id:session:["https://id.invalid","tempo-example-web",42431]',
        {
          state: {
            session: Session.from({
              ...saved,
              accessKey: {
                ...accessKey,
                keyAuthorization: { ...accessKey.keyAuthorization, signature },
                lifetime: 3600,
              },
            }),
          },
          version: 0,
        },
      )
      const accounts = Accounts.create({
        chain: 42431,
        clientId: 'tempo-example-web',
        fetch: (input, init) => {
          const { pathname } = new URL(String(input))
          if (pathname === '/v1/authorize') {
            const body = JSON.parse(String(init?.body)) as {
              key_authorization: { expiry: number }
            }
            lifetimes.push(
              // The clock can tick between the request and this read.
              Math.round(
                (body.key_authorization.expiry - Date.now() / 1000) / 60,
              ),
            )
          }
          return Promise.resolve(
            Response.json(
              {
                error: 'interaction_required',
                error_description: 'Sign in again.',
                reason: 'webauthn_required',
              },
              { status: 403 },
            ),
          )
        },
        redirectUri: 'https://app.example/',
        store,
        url: 'https://id.invalid',
      })
      const result = await restores(accounts).catch(
        (error: Accounts.RequestError) => error.reason,
      )
      const { status } = accounts.session.status.get()
      return { lifetimes, result, status }
    }

    const signature = SignatureEnvelope.toRpc({
      metadata: {
        // The relying party's hash, the flags, and the counter.
        authenticatorData: `0x${'00'.repeat(32)}0500000000`,
        clientDataJSON: '{"type":"webauthn.get"}',
      },
      publicKey: { prefix: 4, x: 1n, y: 1n },
      signature: { r: 1n, s: 1n },
      type: 'webAuthn',
    })
    expect({
      another: await restore({
        signature: accessKey.keyAuthorization.signature,
      }),
      passkey: await restore({ signature }),
      react: await restore({
        restores: (accounts) => accounts.authorize({ passkey: 'skip' }),
        signature,
      }),
    }).toMatchInlineSnapshot(`
      {
        "another": {
          "lifetimes": [
            60,
          ],
          "result": undefined,
          "status": "signedOut",
        },
        "passkey": {
          "lifetimes": [],
          "result": undefined,
          "status": "signedOut",
        },
        "react": {
          "lifetimes": [],
          "result": "webauthn_required",
          "status": "signedOut",
        },
      }
    `)
  })

  test('sends its own authorization for an overlapping call with `reauthorize` parameters', async () => {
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

    await Promise.all([
      accounts.session.get({ reauthorize: true }).catch(() => undefined),
      accounts.session.get({ reauthorize: {} }).catch(() => undefined),
    ])

    expect(requests).toMatchInlineSnapshot(`
      [
        "GET /v1/auth/session",
        "GET /v1/auth/session",
      ]
    `)
  })

  test('waits for renewal in a fetch that starts at `reauthorizing` unless the callback awaits the fetch first', async () => {
    const requests: string[] = []
    const server = Http.createServer((request, response) => {
      const { pathname } = new URL(request.url ?? '/', 'http://127.0.0.1')
      if (pathname === '/me' || pathname === '/v1/authorize')
        requests.push(
          `${request.method} ${pathname} ${request.headers.authorization}`,
        )
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify(
          pathname === '/v1/authorize'
            ? {
                tokens: {
                  access_token: 'access-new',
                  expires_in: 3600,
                  id_token: `e30.${Base64.fromString(
                    JSON.stringify({
                      aud: 'tempo-example-web',
                      email: 'user@example.com',
                      exp: Math.floor(Date.now() / 1000) + 600,
                      iss: url,
                      sub: 'user_1',
                    }),
                    { pad: false, url: true },
                  )}.sig`,
                  refresh_token: 'refresh-new',
                },
                type: 'tokens',
              }
            : {},
        ),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(() => {
      server.closeAllConnections()
      return new Promise<void>((resolve) => server.close(() => resolve()))
    })
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    /** Fetches at `reauthorizing`, as a component that renders the expired session does. */
    async function restore(reauthorize: 'awaitFetch' | 'function' | true) {
      const store = Store.memory()
      await store.setItem(
        `tempo-id:session:${JSON.stringify([url, 'tempo-example-web', 42431])}`,
        {
          state: {
            session: await expired({ accessToken: 'old', expiresIn: 60_000 }),
          },
          version: 0,
        },
      )
      const accounts = Accounts.create({
        chain: 42431,
        clientId: 'tempo-example-web',
        redirectUri: 'https://app.example/',
        store,
        url,
      })
      const fetched = new Promise<number | string>((resolve) => {
        accounts.session.status.subscribe((status) => {
          if (status.status !== 'reauthorizing') return
          accounts.session.fetch({ url: `${url}/me` }).then(
            (response) => resolve(response.status),
            (error: Error) => resolve(error.name),
          )
        })
      })
      await accounts.session.get({
        reauthorize:
          reauthorize === true
            ? true
            : async () => {
                // The callback can depend on the same read that began before it ran.
                if (reauthorize === 'awaitFetch') await fetched
                const { upgradeAvailable: _, ...session } =
                  (await accounts.authorize({ passkey: 'skip' }))!
                return session
              },
      })
      return await fetched
    }

    expect({
      awaitFetch: await restore('awaitFetch'),
      function: await restore('function'),
      true: await restore(true),
    }).toMatchInlineSnapshot(`
      {
        "awaitFetch": "Accounts.SignedOutError",
        "function": 200,
        "true": 200,
      }
    `)
    expect(requests).toMatchInlineSnapshot(`
      [
        "POST /v1/authorize undefined",
        "POST /v1/authorize undefined",
        "GET /me Bearer access-new",
        "POST /v1/authorize undefined",
        "GET /me Bearer access-new",
      ]
    `)
  })

  test('reads the stored session once for a call with `reauthorize` after a read emptied an expired session', async () => {
    const memory = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    let reads = 0
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      store: Store.from({
        getItem(key) {
          if (key === name) reads++
          return memory.getItem(key)
        },
        removeItem: (key) => memory.removeItem(key),
        setItem: (key, value) => memory.setItem(key, value),
      }),
      plugins: [lock()],
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: { session: await expired({ accessToken: 'a', expiresIn: -1000 }) },
      version: 0,
    })
    await accounts.session.get()
    // The revocation of the emptied session's refresh token runs in the background, under the lock.
    await settled(accounts)
    reads = 0

    await accounts.session.get({ reauthorize: true }).catch(() => undefined)

    expect(reads).toMatchInlineSnapshot(`1`)
  })

  test("renews another context's later expired session in two overlapping authorizations, which share one read of the store", async () => {
    const memory = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    let reads = 0
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      store: Store.from({
        getItem(key) {
          if (key === name) reads++
          return memory.getItem(key)
        },
        removeItem: (key) => memory.removeItem(key),
        setItem: (key, value) => memory.setItem(key, value),
      }),
      plugins: [lock()],
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: {
        session: await expired({ accessToken: 'first', expiresIn: -2000 }),
      },
      version: 0,
    })
    await accounts.session.get()
    await settled(accounts)
    // Another context signs the same user in again, and that session expires too.
    await memory.setItem(name, {
      state: {
        session: await expired({ accessToken: 'second', expiresIn: -1000 }),
      },
      version: 0,
    })
    reads = 0

    const renewed = await Promise.all(
      [0, 1].map(() =>
        accounts.session_.authorize(async () => {
          await accounts.session_.load()
          return accounts.session_.renewing()?.accessToken
        }),
      ),
    )
    await settled(accounts)

    // One read for both authorizations, and one by the revocation of the replaced session's token.
    expect({ reads, renewed }).toMatchInlineSnapshot(`
      {
        "reads": 2,
        "renewed": [
          "second",
          "second",
        ],
      }
    `)
  })
  test('reads the stored session in the authorization of a call with `reauthorize` no more after its own load found the expired session', async () => {
    const memory = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    await memory.setItem(name, {
      state: { session: await expired({ accessToken: 'a', expiresIn: -1000 }) },
      version: 0,
    })
    const reads: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      store: Store.from({
        getItem(key) {
          if (key === name)
            reads.push(
              new Error().stack?.includes('revokeExpired')
                ? 'revocation'
                : 'load',
            )
          return memory.getItem(key)
        },
        removeItem: (key) => memory.removeItem(key),
        setItem: (key, value) => memory.setItem(key, value),
      }),
      plugins: [lock()],
      url: 'http://127.0.0.1:9',
    })

    await accounts.session.get({ reauthorize: true }).catch(() => undefined)
    await settled(accounts)

    // The load's first read and its read before the empty write, then the revocation's.
    expect(reads).toMatchInlineSnapshot(`
      [
        "load",
        "load",
        "revocation",
      ]
    `)
  })
  test('reads the store no more in a reload with `since` after the first load since, and again in one with a later `since`', async () => {
    const memory = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    await memory.setItem(name, {
      state: {
        session: await expired({
          accessToken: 'a',
          expiresIn: 60_000,
          valid: true,
        }),
      },
      version: 0,
    })
    let reads = 0
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      plugins: [lock()],
      store: Store.from({
        getItem(key) {
          if (key === name) reads += 1
          return memory.getItem(key)
        },
        removeItem: (key) => memory.removeItem(key),
        setItem: (key, value) => memory.setItem(key, value),
      }),
      url: 'http://127.0.0.1:9',
    })

    const since = performance.now()
    await accounts.session_.load()
    await accounts.session_.reload({ since })
    const covered = reads
    await accounts.session_.reload({ since: performance.now() })

    expect(covered).toMatchInlineSnapshot(`1`)
    expect(reads).toMatchInlineSnapshot(`2`)
  })

  test('reads the store in a reload with `since` after only a revocation read it since, and takes in the sign-in of another context', async () => {
    const memory = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    await memory.setItem(name, {
      state: { session: await expired({ accessToken: 'a', expiresIn: -1000 }) },
      version: 0,
    })
    let since: number | undefined
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      plugins: [lock()],
      store: Store.from({
        getItem(key) {
          // The revocation of the emptied session only compares the stored session.
          if (key === name && new Error().stack?.includes('revokeExpired'))
            since = performance.now()
          return memory.getItem(key)
        },
        removeItem: (key) => memory.removeItem(key),
        setItem: (key, value) => memory.setItem(key, value),
      }),
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()
    await settled(accounts)
    await memory.setItem(name, {
      state: {
        session: await expired({
          accessToken: 'b',
          expiresIn: 60_000,
          valid: true,
        }),
      },
      version: 0,
    })

    const session = await accounts.session_.reload({ since })

    expect(since === undefined).toMatchInlineSnapshot(`false`)
    expect(session?.accessToken).toMatchInlineSnapshot(`"b"`)
  })

  test("renews another context's later expired session in an authorization that starts after an earlier one read the store", async () => {
    const memory = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      plugins: [lock()],
      store: memory,
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: {
        session: await expired({ accessToken: 'first', expiresIn: -2000 }),
      },
      version: 0,
    })
    await accounts.session.get()
    await settled(accounts)
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const earlier = accounts.session_.authorize(async () => {
      await accounts.session_.load()
      await held
    })
    await accounts.session_.load()
    // Another context signs the same user in again after the earlier authorization read the store,
    // and that session expires too.
    await memory.setItem(name, {
      state: {
        session: await expired({ accessToken: 'second', expiresIn: -1000 }),
      },
      version: 0,
    })

    const renewed = await accounts.session_.authorize(async () => {
      await accounts.session_.load()
      return accounts.session_.renewing()?.accessToken
    })
    release()
    await earlier
    await settled(accounts)

    expect(renewed).toBe('second')
  })
  test("keeps another context's sign-in that the store saves during a restore whose empty result commits in an instance without a session", async () => {
    const memory = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      plugins: [lock()],
      store: memory,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()
    await settled(accounts)
    const restore = accounts.session_.change({ restore: true })
    // Another context, such as another tab, signs a user in after the instance read the store.
    await memory.setItem(name, {
      state: {
        session: await expired({
          accessToken: 'other',
          expiresIn: 60_000,
          valid: true,
        }),
      },
      version: 0,
    })

    await restore.commit(undefined)
    const stored = (await memory.getItem(name)) as {
      state: { session?: Session.Any | undefined }
    }

    expect(stored.state.session?.accessToken).toMatchInlineSnapshot(`"other"`)
  })
  test("keeps another context's sign-in that the store saves during a sign-in whose refusal marks the user signed in, in an instance without a session", async () => {
    const memory = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      plugins: [lock()],
      store: memory,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()
    await settled(accounts)
    const signIn = accounts.session_.change()
    // Another context, such as another tab, signs a user in after the instance read the store.
    await memory.setItem(name, {
      state: {
        session: await expired({
          accessToken: 'other',
          expiresIn: 60_000,
          valid: true,
        }),
      },
      version: 0,
    })

    await signIn
      .fail(
        new Accounts.RequestError({
          code: 'invalid_request',
          message: 'Refused.',
          signedIn: true,
          status: 400,
        }),
      )
      .catch(() => undefined)
    const stored = (await memory.getItem(name)) as {
      state: { session?: Session.Any | undefined }
    }

    expect(stored.state.session?.accessToken).toMatchInlineSnapshot(`"other"`)
  })
  test("overtakes a restore in progress when an authorization adopts another user's expired session", async () => {
    const memory = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      plugins: [lock()],
      store: memory,
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: { session: await expired({ accessToken: 'a', expiresIn: -2000 }) },
      version: 0,
    })
    await accounts.session.get()
    await settled(accounts)
    const restore = accounts.session_.change({ restore: true })
    // Another context signs another user in, and that session expires too.
    await memory.setItem(name, {
      state: {
        session: await expired({
          accessToken: 'b',
          expiresIn: -1000,
          user: { email: 'other@example.com', id: 'user_2' },
        }),
      },
      version: 0,
    })

    await accounts.session_.authorize(() => accounts.session_.load())
    await settled(accounts)

    expect(restore.overtaken()).toMatchInlineSnapshot(`true`)
  })
  test("runs the plugins' afterSignIn hooks for another context's valid session that a load adopts after an expired one", async () => {
    const memory = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const signedIn: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      plugins: [
        lock(),
        Plugin.from({
          hooks: {
            afterSignIn: (_, session) => {
              signedIn.push(session.accessToken!)
            },
          },
          id: 'hooks',
        }),
      ],
      store: memory,
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: { session: await expired({ accessToken: 'a', expiresIn: -1000 }) },
      version: 0,
    })
    await accounts.session.get()
    await settled(accounts)
    // Another context signs another user in.
    await memory.setItem(name, {
      state: {
        session: await expired({
          accessToken: 'b',
          expiresIn: 3_600_000,
          user: { email: 'other@example.com', id: 'user_2' },
          valid: true,
        }),
      },
      version: 0,
    })

    await accounts.session.get()

    await expect.poll(() => signedIn).toEqual(['b'])
  })
  test("keeps another context's sign-in with an access key that the store saves during a restore whose result holds none, in an instance without a session, and runs the plugins' afterSignIn hooks for it", async () => {
    const memory = Store.memory()
    const name =
      'tempo-id:session:["https://id.invalid","tempo-example-web",42431]'
    const options = {
      chain: 42431,
      clientId: 'tempo-example-web',
      plugins: [lock()],
      redirectUri: 'https://app.example/',
      store: memory,
      url: 'https://id.invalid',
    } as const
    const other = Accounts.create(options)
    const signedIn = await expired({
      accessToken: 'other',
      expiresIn: 3_600_000,
      valid: true,
    })
    const idToken = `e30.${Base64.fromString(
      JSON.stringify({
        aud: 'tempo-example-web',
        email: 'user@example.com',
        exp: Math.floor(Date.now() / 1000) + 600,
        iss: 'https://id.invalid',
        sub: 'user_1',
      }),
      { pad: false, url: true },
    )}.sig`
    const hooked: string[] = []
    const accounts = Accounts.create({
      ...options,
      plugins: [
        lock(),
        Plugin.from({
          hooks: {
            afterSignIn: (_, session) => {
              hooked.push(session.accessToken!)
            },
          },
          id: 'hooks',
        }),
      ],
      fetch: async (input) => {
        const { pathname } = new URL(String(input))
        if (pathname === '/v1/auth/session')
          return Response.json({ user: { id: 'user_1' } })
        if (pathname === '/v1/authorize') {
          // Another context, such as another tab, signs the same user in with an access key while
          // the restore's request runs. Tempo ID answers `skip_passkey` without an access key.
          await other.session_.change().commit(signedIn)
          return Response.json({
            tokens: {
              access_token: 'restored',
              expires_in: 3600,
              id_token: idToken,
              refresh_token: 'refresh-restored',
            },
            type: 'tokens',
          })
        }
        return Response.json(
          { error: 'temporarily_unavailable' },
          { status: 503 },
        )
      },
    })

    const session = await accounts.session.get({ reauthorize: true })
    const stored = (await memory.getItem(name)) as {
      state: { session?: Session.Any | undefined }
    }

    await expect.poll(() => hooked).toEqual(['other'])
    expect({
      accessKey: session?.accessKey?.account,
      accessToken: session?.accessToken,
      hooked,
      stored: stored.state.session?.accessToken,
    }).toMatchInlineSnapshot(`
      {
        "accessKey": "0x14791697260E4c9A71f18484C9f997B308e59325",
        "accessToken": "other",
        "hooked": [
          "other",
        ],
        "stored": "other",
      }
    `)
  })
  test("commits its result in place of another context's sign-in with an access key for another account than the one that the authorization names", async () => {
    const memory = Store.memory()
    const name =
      'tempo-id:session:["https://id.invalid","tempo-example-web",42431]'
    const options = {
      chain: 42431,
      clientId: 'tempo-example-web',
      plugins: [lock()],
      redirectUri: 'https://app.example/',
      store: memory,
      url: 'https://id.invalid',
    } as const
    const other = Accounts.create(options)
    const signedIn = await expired({
      accessToken: 'other',
      expiresIn: 3_600_000,
      valid: true,
    })
    const idToken = `e30.${Base64.fromString(
      JSON.stringify({
        aud: 'tempo-example-web',
        email: 'user@example.com',
        exp: Math.floor(Date.now() / 1000) + 600,
        iss: 'https://id.invalid',
        sub: 'user_1',
      }),
      { pad: false, url: true },
    )}.sig`
    const hooked: string[] = []
    const accounts = Accounts.create({
      ...options,
      plugins: [
        lock(),
        Plugin.from({
          hooks: {
            afterSignIn: (_, session) => {
              hooked.push(session.accessToken!)
            },
          },
          id: 'hooks',
        }),
      ],
      fetch: async (input) => {
        const { pathname } = new URL(String(input))
        if (pathname === '/v1/auth/session')
          return Response.json({ user: { id: 'user_1' } })
        if (pathname === '/v1/authorize') {
          // Another context, such as another tab, signs the same user in with an access key while
          // the restore's request runs. Tempo ID answers `skip_passkey` without an access key.
          await other.session_.change().commit(signedIn)
          return Response.json({
            tokens: {
              access_token: 'restored',
              expires_in: 3600,
              id_token: idToken,
              refresh_token: 'refresh-restored',
            },
            type: 'tokens',
          })
        }
        return Response.json(
          { error: 'temporarily_unavailable' },
          { status: 503 },
        )
      },
    })

    const session = await accounts.authorize({
      account: '0x0000000000000000000000000000000000000001',
      passkey: 'skip',
    })
    const stored = (await memory.getItem(name)) as {
      state: { session?: Session.Any | undefined }
    }

    expect({
      accessKey: session?.accessKey?.account,
      accessToken: session?.accessToken,
      stored: stored.state.session?.accessToken,
    }).toMatchInlineSnapshot(`
      {
        "accessKey": undefined,
        "accessToken": "restored",
        "stored": "restored",
      }
    `)
  })
  test("commits its result without an access key in place of another context's sign-in with an access key, for an authorization with `accessKey: false`", async () => {
    const memory = Store.memory()
    const name =
      'tempo-id:session:["https://id.invalid","tempo-example-web",42431]'
    const options = {
      chain: 42431,
      clientId: 'tempo-example-web',
      plugins: [lock()],
      redirectUri: 'https://app.example/',
      store: memory,
      url: 'https://id.invalid',
    } as const
    const other = Accounts.create(options)
    const signedIn = await expired({
      accessToken: 'other',
      expiresIn: 3_600_000,
      valid: true,
    })
    const idToken = `e30.${Base64.fromString(
      JSON.stringify({
        aud: 'tempo-example-web',
        email: 'user@example.com',
        exp: Math.floor(Date.now() / 1000) + 600,
        iss: 'https://id.invalid',
        sub: 'user_1',
      }),
      { pad: false, url: true },
    )}.sig`
    const hooked: string[] = []
    const accounts = Accounts.create({
      ...options,
      plugins: [
        lock(),
        Plugin.from({
          hooks: {
            afterSignIn: (_, session) => {
              hooked.push(session.accessToken!)
            },
          },
          id: 'hooks',
        }),
      ],
      fetch: async (input) => {
        const { pathname } = new URL(String(input))
        if (pathname === '/v1/auth/session')
          return Response.json({ user: { id: 'user_1' } })
        if (pathname === '/v1/authorize') {
          // Another context, such as another tab, signs the same user in with an access key while
          // the restore's request runs. Tempo ID answers `skip_passkey` without an access key.
          await other.session_.change().commit(signedIn)
          return Response.json({
            tokens: {
              access_token: 'restored',
              expires_in: 3600,
              id_token: idToken,
              refresh_token: 'refresh-restored',
            },
            type: 'tokens',
          })
        }
        return Response.json(
          { error: 'temporarily_unavailable' },
          { status: 503 },
        )
      },
    })

    const session = await accounts.authorize({ accessKey: false })
    const stored = (await memory.getItem(name)) as {
      state: { session?: Session.Any | undefined }
    }

    expect({
      accessKey: session?.accessKey?.account,
      accessToken: session?.accessToken,
      hooked,
      stored: stored.state.session?.accessToken,
    }).toMatchInlineSnapshot(`
      {
        "accessKey": undefined,
        "accessToken": "restored",
        "hooked": [
          "other",
          "restored",
        ],
        "stored": "restored",
      }
    `)
  })
  test("keeps another context's sign-in of the same user with an access key, for a restore with `accessKey: false`", async () => {
    const memory = Store.memory()
    const name =
      'tempo-id:session:["https://id.invalid","tempo-example-web",42431]'
    const options = {
      chain: 42431,
      clientId: 'tempo-example-web',
      plugins: [lock()],
      redirectUri: 'https://app.example/',
      store: memory,
      url: 'https://id.invalid',
    } as const
    const other = Accounts.create(options)
    const signedIn = await expired({
      accessToken: 'other',
      expiresIn: 3_600_000,
      valid: true,
    })
    const idToken = `e30.${Base64.fromString(
      JSON.stringify({
        aud: 'tempo-example-web',
        email: 'user@example.com',
        exp: Math.floor(Date.now() / 1000) + 600,
        iss: 'https://id.invalid',
        sub: 'user_1',
      }),
      { pad: false, url: true },
    )}.sig`
    const hooked: string[] = []
    const accounts = Accounts.create({
      ...options,
      plugins: [
        lock(),
        Plugin.from({
          hooks: {
            afterSignIn: (_, session) => {
              hooked.push(session.accessToken!)
            },
          },
          id: 'hooks',
        }),
      ],
      fetch: async (input) => {
        const { pathname } = new URL(String(input))
        if (pathname === '/v1/auth/session')
          return Response.json({ user: { id: 'user_1' } })
        if (pathname === '/v1/authorize') {
          // Another context, such as another tab, signs the same user in with an access key while
          // the restore's request runs. Tempo ID answers without an access key.
          await other.session_.change().commit(signedIn)
          return Response.json({
            tokens: {
              access_token: 'restored',
              expires_in: 3600,
              id_token: idToken,
              refresh_token: 'refresh-restored',
            },
            type: 'tokens',
          })
        }
        return Response.json(
          { error: 'temporarily_unavailable' },
          { status: 503 },
        )
      },
    })

    const session = await accounts.session.get({
      reauthorize: { accessKey: false },
    })
    const stored = (await memory.getItem(name)) as {
      state: { session?: Session.Any | undefined }
    }

    expect({
      accessKey: session?.accessKey?.account,
      accessToken: session?.accessToken,
      hooked,
      stored: stored.state.session?.accessToken,
    }).toMatchInlineSnapshot(`
      {
        "accessKey": "0x14791697260E4c9A71f18484C9f997B308e59325",
        "accessToken": "other",
        "hooked": [
          "other",
        ],
        "stored": "other",
      }
    `)
  })
  test("runs the plugins' `afterSignIn` hooks for another user's session that overtakes an authorization with `accessKey: false`", async () => {
    // Another context's messages reach this instance only through the store, as from a runtime
    // whose message arrives after the reload.
    const memory = { ...Store.memory(), connect: undefined }
    const options = {
      chain: 42431,
      clientId: 'tempo-example-web',
      plugins: [lock()],
      redirectUri: 'https://app.example/',
      store: memory,
      url: 'https://id.invalid',
    } as const
    const other = Accounts.create(options)
    const signedIn = await expired({
      accessToken: 'other',
      expiresIn: 3_600_000,
      user: { email: 'other@example.com', id: 'user_2' },
      valid: true,
    })
    const idToken = `e30.${Base64.fromString(
      JSON.stringify({
        aud: 'tempo-example-web',
        email: 'user@example.com',
        exp: Math.floor(Date.now() / 1000) + 600,
        iss: 'https://id.invalid',
        sub: 'user_1',
      }),
      { pad: false, url: true },
    )}.sig`
    const hooked: string[] = []
    const accounts = Accounts.create({
      ...options,
      plugins: [
        lock(),
        Plugin.from({
          hooks: {
            afterSignIn: (_, session) => {
              hooked.push(session.accessToken!)
            },
          },
          id: 'hooks',
        }),
      ],
      fetch: async (input) => {
        const { pathname } = new URL(String(input))
        if (pathname === '/v1/auth/session')
          return Response.json({ user: { id: 'user_1' } })
        if (pathname === '/v1/authorize') {
          // Another context, such as another tab, signs another user in while the request runs.
          await other.session_.change().commit(signedIn)
          return Response.json({
            tokens: {
              access_token: 'restored',
              expires_in: 3600,
              id_token: idToken,
              refresh_token: 'refresh-restored',
            },
            type: 'tokens',
          })
        }
        return Response.json(
          { error: 'temporarily_unavailable' },
          { status: 503 },
        )
      },
    })

    const error = await accounts
      .authorize({ accessKey: false })
      .catch((error: Error) => error.name)
    await vi.waitFor(() => expect(hooked).toEqual(['other']))

    expect({
      error,
      hooked,
      session: (await accounts.session_.load())?.accessToken,
    }).toMatchInlineSnapshot(`
      {
        "error": "Accounts.SupersededError",
        "hooked": [
          "other",
        ],
        "session": "other",
      }
    `)
  })
})

describe('refresh', () => {
  test('keeps the ID token of the session across a refresh whose answer has none', async () => {
    const memory = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (() =>
        Promise.resolve(
          Response.json({
            access_token: 'new',
            expires_in: 300,
            refresh_token: 'refresh-new',
            token_type: 'Bearer',
          }),
        )) as typeof globalThis.fetch,
      store: memory,
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: {
        session: {
          ...(await expired({
            accessToken: 'old',
            expiresIn: 60_000,
            valid: true,
          })),
          idToken: 'id-token',
        },
      },
      version: 0,
    })
    await accounts.session.get()

    const refreshed = await accounts.session.refresh()

    expect({
      accessToken: refreshed?.accessToken,
      idToken: refreshed?.idToken,
    }).toMatchInlineSnapshot(`
      {
        "accessToken": "new",
        "idToken": "id-token",
      }
    `)
  })

  test('keeps the new tokens, and revokes them at the sign-out, when the read of the store after the answer fails', async () => {
    const memory = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    // The reads of the session fail once the issuer answered, until the test ends the failure.
    let fails = false
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        const body = new URLSearchParams(await request.text())
        requests.push(
          `${request.method} ${pathname} ${body.get('refresh_token') ?? body.get('token')}`,
        )
        if (pathname !== '/oauth2/token')
          return new Response(null, { status: 200 })
        fails = true
        return Response.json({
          access_token: 'new',
          expires_in: 300,
          refresh_token: 'refresh-new',
          token_type: 'Bearer',
        })
      }) as typeof globalThis.fetch,
      store: Store.from({
        async getItem(key) {
          if (fails && key === name) throw new Error('The read failed.')
          return memory.getItem(key)
        },
        removeItem: (key) => memory.removeItem(key),
        setItem: (key, value) => memory.setItem(key, value),
      }),
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: {
        session: await expired({
          accessToken: 'old',
          expiresIn: 60_000,
          valid: true,
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const refreshed = await accounts.session.refresh()
    fails = false
    const held = await accounts.session.get()
    const stored = (await memory.getItem(name)) as {
      state: { session?: Session.Any | undefined }
    }
    await accounts.signOut()

    expect({
      held: held?.refreshToken,
      refreshed: refreshed?.refreshToken,
      stored: stored.state.session?.refreshToken,
    }).toMatchInlineSnapshot(`
      {
        "held": "refresh-new",
        "refreshed": "refresh-new",
        "stored": "refresh-new",
      }
    `)
    expect(requests).toMatchInlineSnapshot(`
      [
        "POST /oauth2/token refresh-old",
        "POST /oauth2/revoke refresh-new",
      ]
    `)
  })

  test('revokes the new refresh token, and never the rotated one, in a sign-out that empties the session while the refresh reads the store after its answer', async () => {
    const memory = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    // The reads of the session that the store holds, in the order of their calls. Each one returns
    // at its release.
    const reads: (() => void)[] = []
    let holds = false
    let answer = () => {}
    const answered = new Promise<void>((resolve) => {
      answer = resolve
    })
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        const body = new URLSearchParams(await request.text())
        requests.push(
          `${request.method} ${pathname} ${body.get('refresh_token') ?? body.get('token')}`,
        )
        if (pathname !== '/oauth2/token')
          return new Response(null, { status: 200 })
        await answered
        return Response.json({
          access_token: 'new',
          expires_in: 300,
          refresh_token: 'refresh-new',
          token_type: 'Bearer',
        })
      }) as typeof globalThis.fetch,
      store: Store.from({
        async getItem(key) {
          if (holds && key === name)
            await new Promise<void>((resolve) => reads.push(resolve))
          return memory.getItem(key)
        },
        removeItem: (key) => memory.removeItem(key),
        setItem: (key, value) => memory.setItem(key, value),
      }),
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: {
        session: await expired({
          accessToken: 'old',
          expiresIn: 60_000,
          valid: true,
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const refresh = accounts.session.refresh()
    await expect.poll(() => requests.length).toBe(1)
    // The sign-out reads the store before it empties the session.
    holds = true
    const signOut = accounts.signOut()
    await expect.poll(() => reads.length).toBe(1)
    // The answer arrives during that read, so the refresh still holds the session, and reads the
    // store again.
    answer()
    await expect.poll(() => reads.length).toBe(2)
    // The sign-out's read returns first, so the session empties during the refresh's read.
    reads[0]!()
    await expect
      .poll(() => accounts.session.status.get().status)
      .toBe('signedOut')
    holds = false
    reads[1]!()
    const refreshed = await refresh
    await signOut

    // A refresh that set the session again here would end with no revocation of the new token.
    expect(requests).toMatchInlineSnapshot(`
      [
        "POST /oauth2/token refresh-old",
        "POST /oauth2/revoke refresh-new",
      ]
    `)
    expect({
      refreshed,
      status: accounts.session.status.get().status,
      stored: await memory.getItem(name),
    }).toMatchInlineSnapshot(`
      {
        "refreshed": undefined,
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

  // The refresh starts its change one microtask after its first read of the store returns. Each
  // row moves the sign-out by one microtask, so one row empties the session in between, also after
  // a change in the depth of either read.
  test.each([-2, -1, 0, 1, 2, 3])(
    'sets no session, and leaves no live refresh token, in a sign-out whose read of the store returns %i microtasks before the first read of the refresh',
    async (lead) => {
      const memory = Store.memory()
      const name =
        'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
      // The reads of the session that the store holds, in the order of their calls. Each one
      // returns the value at its call, at its release.
      const reads: (() => void)[] = []
      let holds = false
      const requests: string[] = []
      const accounts = Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init)
          const { pathname } = new URL(request.url)
          const body = new URLSearchParams(await request.text())
          requests.push(
            `${request.method} ${pathname} ${body.get('refresh_token') ?? body.get('token')}`,
          )
          if (pathname !== '/oauth2/token')
            return new Response(null, { status: 200 })
          return Response.json({
            access_token: 'new',
            expires_in: 300,
            refresh_token: 'refresh-new',
            token_type: 'Bearer',
          })
        }) as typeof globalThis.fetch,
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
      await memory.setItem(name, {
        state: {
          session: await expired({
            accessToken: 'old',
            expiresIn: 60_000,
            valid: true,
          }),
        },
        version: 0,
      })
      await accounts.session.get()

      // The refresh reads the store before it starts its change, and the sign-out reads it before
      // it empties the session.
      holds = true
      const refresh = accounts.session.refresh()
      await expect.poll(() => reads.length).toBe(1)
      const signOut = accounts.signOut()
      await expect.poll(() => reads.length).toBe(2)
      holds = false
      const [first, second] = lead < 0 ? [0, 1] : [1, 0]
      reads[first]!()
      for (let tick = 0; tick < Math.abs(lead); tick++) await Promise.resolve()
      reads[second]!()
      const refreshed = await refresh
      await signOut

      // A refresh that sent the token rotated it, so the token that Tempo ID still accepts is the
      // new one. A refresh that set the session again here would end with no revocation of it.
      const live = requests.includes('POST /oauth2/token refresh-old')
        ? 'refresh-new'
        : 'refresh-old'
      expect(requests.at(-1)).toBe(`POST /oauth2/revoke ${live}`)
      expect({
        refreshed,
        status: accounts.session.status.get().status,
        stored: await memory.getItem(name),
      }).toMatchInlineSnapshot(`
        {
          "refreshed": undefined,
          "status": "signedOut",
          "stored": {
            "state": {
              "session": undefined,
            },
            "version": 0,
          },
        }
      `)
    },
  )

  test('revokes the new refresh token, and never the rotated one, in a sign-out whose read of the store returns after a refresh committed during it', async () => {
    const memory = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    // The reads of the session that the store holds, in the order of their calls. Each one returns
    // the value at its call, at its release.
    const reads: (() => void)[] = []
    let holds = false
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        const body = new URLSearchParams(await request.text())
        requests.push(
          `${request.method} ${pathname} ${body.get('refresh_token') ?? body.get('token')}`,
        )
        if (pathname !== '/oauth2/token')
          return new Response(null, { status: 200 })
        return Response.json({
          access_token: 'new',
          expires_in: 300,
          refresh_token: 'refresh-new',
          token_type: 'Bearer',
        })
      }) as typeof globalThis.fetch,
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
    await memory.setItem(name, {
      state: {
        session: await expired({
          accessToken: 'old',
          expiresIn: 60_000,
          valid: true,
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    // The sign-out reads the store before it empties the session.
    holds = true
    const signOut = accounts.signOut()
    await expect.poll(() => reads.length).toBe(1)
    holds = false
    // The refresh rotates the token, and saves the new session, during that read.
    const refreshed = await accounts.session.refresh()
    reads[0]!()
    await signOut

    // The sign-out empties the refreshed session, so it revokes that session's token. Tempo ID
    // counts a revocation of the rotated token as a reuse.
    expect(requests).toMatchInlineSnapshot(`
      [
        "POST /oauth2/token refresh-old",
        "POST /oauth2/revoke refresh-new",
      ]
    `)
    expect({
      refreshed: refreshed?.refreshToken,
      status: accounts.session.status.get().status,
      stored: await memory.getItem(name),
    }).toMatchInlineSnapshot(`
      {
        "refreshed": "refresh-new",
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

  test('keeps the new refresh token for the next sign-out, when its revocation receives no response in a refresh that a sign-out overtook', async () => {
    const memory = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    let answer = () => {}
    const answered = new Promise<void>((resolve) => {
      answer = resolve
    })
    // Nothing listens at the URL, so a revocation that goes there receives no answer.
    let listens = false
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        const body = new URLSearchParams(await request.text())
        requests.push(
          `${request.method} ${pathname} ${body.get('refresh_token') ?? body.get('token')}`,
        )
        if (pathname !== '/oauth2/token')
          return listens
            ? new Response(null, { status: 200 })
            : globalThis.fetch(input, init)
        await answered
        return Response.json({
          access_token: 'new',
          expires_in: 300,
          refresh_token: 'refresh-new',
          token_type: 'Bearer',
        })
      }) as typeof globalThis.fetch,
      store: memory,
      url: 'http://127.0.0.1:9',
    })
    await memory.setItem(name, {
      state: {
        session: await expired({
          accessToken: 'old',
          expiresIn: 60_000,
          valid: true,
        }),
      },
      version: 0,
    })
    await accounts.session.get()

    const refresh = accounts.session.refresh().then(
      () => undefined,
      (error: unknown) => error,
    )
    await expect.poll(() => requests.length).toBe(1)
    const signOut = accounts.signOut()
    await expect
      .poll(() => accounts.session.status.get().status)
      .toBe('signedOut')
    answer()
    const error = await refresh
    const signOutError = await signOut.then(
      () => undefined,
      (error: unknown) => error,
    )
    const unanswered = await memory.getItem(`${name}:unanswered`)
    listens = true
    await accounts.signOut()

    // Only the refresh holds the new token. Without the entry, no later sign-out sends its
    // revocation again, and Tempo ID accepts it until it expires. The overtaking sign-out sends no
    // revocation of its own, so its resend of the new token without an answer rejects too.
    expect(error).toMatchInlineSnapshot(
      `[Accounts.RequestError: The revocation received no response. Check the connection, and sign out again.]`,
    )
    expect(signOutError).toMatchInlineSnapshot(
      `[Accounts.RequestError: The revocation received no response. Check the connection, and sign out again.]`,
    )
    expect(unanswered).toMatchInlineSnapshot(`
      [
        "refresh-new",
      ]
    `)
    expect(requests).toMatchInlineSnapshot(`
      [
        "POST /oauth2/token refresh-old",
        "POST /oauth2/revoke refresh-new",
        "POST /oauth2/revoke refresh-new",
        "POST /oauth2/revoke refresh-new",
      ]
    `)
    expect(await memory.getItem(`${name}:unanswered`)).toMatchInlineSnapshot(
      `undefined`,
    )
  })

  // Two instances on one store stand for two tabs. The second one's sign-out empties the store
  // during the refresh, and waits for the lock with the token that the refresh sent.
  test.each(['before the answer', 'in the read after the answer'] as const)(
    "sends no revocation of the rotated refresh token in another instance's sign-out on the same store, after a sign-out of the refresh's instance %s",
    async (ordering) => {
      const memory = Store.memory()
      const name =
        'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
      // The reads of the session by the refresh's instance, in the order of their calls. Each one
      // returns the value at its call, at its release.
      const reads: (() => void)[] = []
      let holds = false
      let answer = () => {}
      const answered = new Promise<void>((resolve) => {
        answer = resolve
      })
      const requests: string[] = []
      const create = (tab: 'first' | 'second') =>
        Accounts.create({
          chain: 42431,
          clientId: 'https://app.example.com',
          fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
            const request = new Request(input, init)
            const { pathname } = new URL(request.url)
            const body = new URLSearchParams(await request.text())
            requests.push(
              `${tab} ${pathname} ${body.get('refresh_token') ?? body.get('token')}`,
            )
            if (pathname !== '/oauth2/token')
              return new Response(null, { status: 200 })
            await answered
            return Response.json({
              access_token: 'new',
              expires_in: 300,
              refresh_token: 'refresh-new',
              token_type: 'Bearer',
            })
          }) as typeof globalThis.fetch,
          store: Store.from({
            async getItem(key) {
              const value = await memory.getItem(key)
              if (tab === 'first' && holds && key === name)
                await new Promise<void>((resolve) => reads.push(resolve))
              return value
            },
            removeItem: (key) => memory.removeItem(key),
            setItem: (key, value) => memory.setItem(key, value),
          }),
          url: 'http://127.0.0.1:9',
        })
      await memory.setItem(name, {
        state: {
          session: await expired({
            accessToken: 'old',
            expiresIn: 60_000,
            valid: true,
          }),
        },
        version: 0,
      })
      const first = create('first')
      const second = create('second')
      await Promise.all([first.session.get(), second.session.get()])

      const refresh = first.session.refresh()
      await expect.poll(() => requests.length).toBe(1)
      const other = second.signOut()
      await expect
        .poll(() => memory.getItem(name))
        .toMatchObject({ state: { session: undefined } })
      if (ordering === 'before the answer') {
        const own = first.signOut()
        await expect
          .poll(() => first.session.status.get().status)
          .toBe('signedOut')
        answer()
        await own
      } else {
        // The sign-out reads the store before it empties the session. The answer arrives during
        // that read, and the refresh reads the store again. The sign-out's read returns first.
        holds = true
        const own = first.signOut()
        await expect.poll(() => reads.length).toBe(1)
        answer()
        await expect.poll(() => reads.length).toBe(2)
        reads[0]!()
        await expect
          .poll(() => first.session.status.get().status)
          .toBe('signedOut')
        holds = false
        reads[1]!()
        await own
      }
      await Promise.all([refresh, other])

      // Tempo ID counts a revocation of the rotated token as a reuse, which revokes the app's
      // tokens on the user's other devices.
      expect(requests).toMatchInlineSnapshot(`
        [
          "first /oauth2/token refresh-old",
          "first /oauth2/revoke refresh-new",
        ]
      `)
      expect({
        first: first.session.status.get().status,
        second: second.session.status.get().status,
      }).toMatchInlineSnapshot(`
        {
          "first": "signedOut",
          "second": "signedOut",
        }
      `)
    },
  )
  async function listen(handler: Http.RequestListener) {
    const server = Http.createServer(handler)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(() => {
      server.closeAllConnections()
      return new Promise<void>((resolve) => server.close(() => resolve()))
    })
    const { port } = server.address() as AddressInfo
    return `http://127.0.0.1:${port}`
  }

  test(
    'ends the retries of an instance that waited for the lock 15 seconds after its call started, and keeps the session after server errors with `invalid_grant`',
    { timeout: 30_000 },
    async () => {
      const memory = Store.memory()
      const requests: string[] = []
      // The first four attempts receive no answer, and the later ones receive a server error with
      // `invalid_grant`.
      const url = await listen((request, response) => {
        const attempt = requests.length
        requests.push(request.url ?? '')
        if (attempt < 4) {
          request.socket.destroy()
          return
        }
        response.writeHead(503, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: 'invalid_grant' }))
      })
      const name = `tempo-id:session:${JSON.stringify([url, 'https://app.example.com', 42431])}`
      await memory.setItem(name, {
        state: {
          session: await expired({
            accessToken: 'old',
            expiresIn: 60_000,
            valid: true,
          }),
        },
        version: 0,
      })
      const first = Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        store: memory,
        url,
      })
      const second = Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        store: memory,
        url,
      })
      await Promise.all([first.session.get(), second.session.get()])

      const errors = await Promise.all(
        [first, second].map((accounts) =>
          accounts.session.refresh().then(
            () => undefined,
            (error: Accounts.RequestError) => `${error.code} ${error.status}`,
          ),
        ),
      )
      const stored = (await memory.getItem(name)) as {
        state: { session?: { refreshToken?: string | undefined } | undefined }
      }

      expect({
        errors,
        requests,
        status: second.session.status.get().status,
        stored: stored.state.session?.refreshToken,
      }).toMatchInlineSnapshot(`
        {
          "errors": [
            "server_error 0",
            "invalid_grant 503",
          ],
          "requests": [
            "/oauth2/token",
            "/oauth2/token",
            "/oauth2/token",
            "/oauth2/token",
            "/oauth2/token",
            "/oauth2/token",
            "/oauth2/token",
          ],
          "status": "signedIn",
          "stored": "refresh-old",
        }
      `)
    },
  )
  test(
    'keeps the retry schedule of an instance that waited for the lock, after a refusal and an attempt without an answer',
    { timeout: 30_000 },
    async () => {
      const memory = Store.memory()
      const requests: string[] = []
      // The first instance's four attempts receive no answer. The second instance's first attempt
      // is refused while the token rotates, the next receives no answer, and the third receives
      // the rotated tokens.
      const url = await listen((request, response) => {
        const attempt = requests.length
        requests.push(request.url ?? '')
        if (attempt < 4 || attempt === 5) {
          request.socket.destroy()
          return
        }
        if (attempt === 4) {
          response.writeHead(400, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ error: 'invalid_grant' }))
          return
        }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({
            access_token: 'new',
            expires_in: 300,
            refresh_token: 'refresh-new',
            token_type: 'Bearer',
          }),
        )
      })
      const name = `tempo-id:session:${JSON.stringify([url, 'https://app.example.com', 42431])}`
      await memory.setItem(name, {
        state: {
          session: await expired({
            accessToken: 'old',
            expiresIn: 60_000,
            valid: true,
          }),
        },
        version: 0,
      })
      const first = Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        store: memory,
        url,
      })
      const second = Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        store: memory,
        url,
      })
      await Promise.all([first.session.get(), second.session.get()])

      const results = await Promise.all(
        [first, second].map((accounts) =>
          accounts.session.refresh().then(
            () => 'refreshed',
            (error: Accounts.RequestError) => `${error.code} ${error.status}`,
          ),
        ),
      )

      expect({
        requests,
        results,
        status: second.session.status.get().status,
      }).toMatchInlineSnapshot(`
        {
          "requests": [
            "/oauth2/token",
            "/oauth2/token",
            "/oauth2/token",
            "/oauth2/token",
            "/oauth2/token",
            "/oauth2/token",
            "/oauth2/token",
          ],
          "results": [
            "server_error 0",
            "refreshed",
          ],
          "status": "signedIn",
        }
      `)
    },
  )
  test(
    'retries an unanswered attempt of an instance that waited for the lock, while another instance retried the same token without an answer',
    { timeout: 30_000 },
    async () => {
      const memory = Store.memory()
      const requests: string[] = []
      // The first instance's four attempts and the second instance's first attempt receive no
      // answer, and the retry receives the rotated tokens.
      const url = await listen((request, response) => {
        const attempt = requests.length
        requests.push(request.url ?? '')
        if (attempt < 5) {
          request.socket.destroy()
          return
        }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({
            access_token: 'new',
            expires_in: 300,
            refresh_token: 'refresh-new',
            token_type: 'Bearer',
          }),
        )
      })
      const name = `tempo-id:session:${JSON.stringify([url, 'https://app.example.com', 42431])}`
      await memory.setItem(name, {
        state: {
          session: await expired({
            accessToken: 'old',
            expiresIn: 60_000,
            valid: true,
          }),
        },
        version: 0,
      })
      const first = Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        store: memory,
        url,
      })
      const second = Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        store: memory,
        url,
      })
      await Promise.all([first.session.get(), second.session.get()])

      const results = await Promise.all(
        [first, second].map((accounts) =>
          accounts.session.refresh().then(
            () => 'refreshed',
            (error: Accounts.RequestError) => `${error.code} ${error.status}`,
          ),
        ),
      )

      expect({
        requests,
        results,
        status: second.session.status.get().status,
      }).toMatchInlineSnapshot(`
        {
          "requests": [
            "/oauth2/token",
            "/oauth2/token",
            "/oauth2/token",
            "/oauth2/token",
            "/oauth2/token",
            "/oauth2/token",
          ],
          "results": [
            "server_error 0",
            "refreshed",
          ],
          "status": "signedIn",
        }
      `)
    },
  )
  test(
    'retries an unanswered attempt of an instance that waited for the lock, after Tempo ID answered the attempt of another instance without tokens',
    { timeout: 30_000 },
    async () => {
      const memory = Store.memory()
      const requests: string[] = []
      // The first instance receives a rate-limit response, the second instance's first attempt
      // receives no answer, and the retry receives the tokens.
      const url = await listen((request, response) => {
        const attempt = requests.length
        requests.push(request.url ?? '')
        if (attempt === 0) {
          response.writeHead(429, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ error: 'temporarily_unavailable' }))
          return
        }
        if (attempt === 1) {
          request.socket.destroy()
          return
        }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({
            access_token: 'new',
            expires_in: 300,
            refresh_token: 'refresh-new',
            token_type: 'Bearer',
          }),
        )
      })
      const name = `tempo-id:session:${JSON.stringify([url, 'https://app.example.com', 42431])}`
      await memory.setItem(name, {
        state: {
          session: await expired({
            accessToken: 'old',
            expiresIn: 60_000,
            valid: true,
          }),
        },
        version: 0,
      })
      const first = Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        store: memory,
        url,
      })
      const second = Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        store: memory,
        url,
      })
      await Promise.all([first.session.get(), second.session.get()])

      const results = await Promise.all(
        [first, second].map((accounts) =>
          accounts.session.refresh().then(
            () => 'refreshed',
            (error: Accounts.RequestError) => `${error.code} ${error.status}`,
          ),
        ),
      )

      expect({
        requests,
        results,
        status: second.session.status.get().status,
      }).toMatchInlineSnapshot(`
        {
          "requests": [
            "/oauth2/token",
            "/oauth2/token",
            "/oauth2/token",
          ],
          "results": [
            "temporarily_unavailable 429",
            "refreshed",
          ],
          "status": "signedIn",
        }
      `)
    },
  )
  test(
    'keeps the retry schedule of a call that did not wait for the lock, while the store holds a pending rotation of the same token from a clock ahead of its own',
    { timeout: 30_000 },
    async () => {
      const memory = Store.memory()
      const requests: string[] = []
      // The first three attempts receive no answer, and the last one receives the tokens.
      const url = await listen((request, response) => {
        const attempt = requests.length
        requests.push(request.url ?? '')
        if (attempt < 3) {
          request.socket.destroy()
          return
        }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({
            access_token: 'new',
            expires_in: 300,
            refresh_token: 'refresh-new',
            token_type: 'Bearer',
          }),
        )
      })
      const name = `tempo-id:session:${JSON.stringify([url, 'https://app.example.com', 42431])}`
      await memory.setItem(name, {
        state: {
          session: await expired({
            accessToken: 'old',
            expiresIn: 60_000,
            valid: true,
          }),
        },
        version: 0,
      })
      // Another process records its rotation by a clock that runs a minute ahead, and still waits
      // for its answer.
      await memory.setItem(`${name}:rotated`, [
        {
          at: Date.now() + 60_000,
          from: Hash.sha256(Bytes.fromString('refresh-old'), { as: 'Hex' }),
        },
      ])
      const accounts = Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        store: memory,
        url,
      })
      await accounts.session.get()

      const result = await accounts.session.refresh().then(
        (session) => session?.refreshToken,
        (error: Accounts.RequestError) => `${error.code} ${error.status}`,
      )

      expect({
        requests,
        result,
        status: accounts.session.status.get().status,
      }).toMatchInlineSnapshot(`
        {
          "requests": [
            "/oauth2/token",
            "/oauth2/token",
            "/oauth2/token",
            "/oauth2/token",
          ],
          "result": "refresh-new",
          "status": "signedIn",
        }
      `)
    },
  )
  test(
    'retries an unanswered attempt of an instance that waited for the lock past the shared retry window',
    { timeout: 30_000 },
    async () => {
      const memory = Store.memory()
      const requests: string[] = []
      // The first instance holds the lock past the 15-second shared retry window before failing.
      // The second instance's first attempt receives no answer, and the retry receives the tokens.
      const url = await listen((request, response) => {
        const attempt = requests.length
        requests.push(request.url ?? '')
        if (attempt === 3) {
          const timer = setTimeout(() => request.socket.destroy(), 5_500)
          request.on('close', () => clearTimeout(timer))
          return
        }
        if (attempt < 5) {
          request.socket.destroy()
          return
        }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({
            access_token: 'new',
            expires_in: 300,
            refresh_token: 'refresh-new',
            token_type: 'Bearer',
          }),
        )
      })
      const name = `tempo-id:session:${JSON.stringify([url, 'https://app.example.com', 42431])}`
      await memory.setItem(name, {
        state: {
          session: await expired({
            accessToken: 'old',
            expiresIn: 60_000,
            valid: true,
          }),
        },
        version: 0,
      })
      const first = Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        store: memory,
        url,
      })
      const second = Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        store: memory,
        url,
      })
      await Promise.all([first.session.get(), second.session.get()])

      const results = await Promise.all(
        [first, second].map((accounts) =>
          accounts.session.refresh().then(
            () => 'refreshed',
            (error: Accounts.RequestError) => `${error.code} ${error.status}`,
          ),
        ),
      )

      expect({
        requests,
        results,
        status: second.session.status.get().status,
      }).toMatchInlineSnapshot(`
        {
          "requests": [
            "/oauth2/token",
            "/oauth2/token",
            "/oauth2/token",
            "/oauth2/token",
            "/oauth2/token",
            "/oauth2/token",
          ],
          "results": [
            "server_error 0",
            "refreshed",
          ],
          "status": "signedIn",
        }
      `)
    },
  )
  test(
    'keeps the retry schedule of a call that got the lock at once, after an earlier failed refresh left a pending rotation of the same token',
    { timeout: 30_000 },
    async () => {
      const memory = Store.memory()
      const requests: string[] = []
      // The first attempt fails slowly with a server error past 15 seconds, and the retry succeeds.
      const url = await listen((request, response) => {
        const attempt = requests.length
        requests.push(request.url ?? '')
        if (attempt === 0) {
          const timer = setTimeout(() => {
            response.writeHead(503, { 'content-type': 'application/json' })
            response.end(JSON.stringify({ error: 'server_error' }))
          }, 15_500)
          request.on('close', () => clearTimeout(timer))
          return
        }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({
            access_token: 'new',
            expires_in: 300,
            refresh_token: 'refresh-new',
            token_type: 'Bearer',
          }),
        )
      })
      const name = `tempo-id:session:${JSON.stringify([url, 'https://app.example.com', 42431])}`
      await memory.setItem(name, {
        state: {
          session: await expired({
            accessToken: 'old',
            expiresIn: 60_000,
            valid: true,
          }),
        },
        version: 0,
      })
      // An earlier failed refresh left a pending rotation entry for the same token.
      await memory.setItem(`${name}:rotated`, [
        {
          at: Date.now() - 60_000,
          from: Hash.sha256(Bytes.fromString('refresh-old'), { as: 'Hex' }),
        },
      ])
      const accounts = Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        store: memory,
        url,
      })
      await accounts.session.get()

      const result = await accounts.session.refresh().then(
        (session) => session?.refreshToken,
        (error: Accounts.RequestError) => `${error.code} ${error.status}`,
      )

      expect({
        requests,
        result,
        status: accounts.session.status.get().status,
      }).toMatchInlineSnapshot(`
        {
          "requests": [
            "/oauth2/token",
            "/oauth2/token",
          ],
          "result": "refresh-new",
          "status": "signedIn",
        }
      `)
    },
  )
})

describe('signIn', () => {
  test('reads the stored session no more after a sign-in before any read, at `session.get` and at `signOut`', async () => {
    const memory = Store.memory()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'
    const reads: string[] = []
    let phase = 'signIn'
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      plugins: [lock()],
      store: Store.from({
        getItem(key) {
          if (key === name) reads.push(phase)
          return memory.getItem(key)
        },
        removeItem: (key) => memory.removeItem(key),
        setItem: (key, value) => memory.setItem(key, value),
      }),
      url: 'http://127.0.0.1:9',
    })
    const session = await expired({
      accessToken: 'access-token',
      expiresIn: 60_000,
      valid: true,
    })

    await accounts.session_.change().commit(session)
    phase = 'session.get'
    const held = await accounts.session.get()
    phase = 'signOut'
    // Nothing listens at the URL, so the revocation receives no answer, and the sign-out rejects.
    await accounts.signOut().catch(() => undefined)

    expect(held?.accessToken).toBe('access-token')
    // The sign-out reads the store once before the lock, and once under it.
    expect(reads).toMatchInlineSnapshot(`
      [
        "signIn",
        "signOut",
        "signOut",
      ]
    `)
  })

  test('holds no session, and revokes its refresh token, when the store refuses the save of a sign-in', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    const revocations: (string | null)[] = []
    // A file holds values as JSON, so it refuses a non-extractable access key, as `Store.redis` does
    // in a browser.
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        if (new URL(String(input)).pathname === '/oauth2/revoke')
          revocations.push(new URLSearchParams(String(init?.body)).get('token'))
        return globalThis.fetch(input, init)
      },
      plugins: [lock()],
      store: Store.file(Path.join(directory, 'store.json')),
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()
    const session = await expired({
      accessToken: 'access-token',
      expiresIn: 60_000,
      valid: true,
    })
    const keyPair = await WebCryptoP256.createKeyPair()
    // The access key of a browser's sign-in holds a key pair in place of a private key.
    const { privateKey: _, ...accessKey } = session.accessKey!

    const error = await accounts.session_
      .change()
      .commit({ ...session, accessKey: { ...accessKey, keyPair } })
      .catch((error: unknown) => error)
    // Nothing listens at the URL, so the revocation leaves and receives no answer.
    await settled(accounts)
    const status = accounts.session.status.get().status
    // The instance keeps the unanswered token, so the next sign-out sends it again.
    await accounts.signOut().catch(() => undefined)

    expect(error).toMatchInlineSnapshot(
      `[TypeError: Unserializable value: a non-extractable access key has no JSON form. In a browser, keep the session in the default store.]`,
    )
    expect(status).toMatchInlineSnapshot(`"signedOut"`)
    expect(revocations).toMatchInlineSnapshot(`
      [
        "refresh-access-token",
        "refresh-access-token",
      ]
    `)

    await Fs.rm(directory, { force: true, recursive: true })
  })

  test('sends no revocation of the refused sign-in after a logout that started before the revocation', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'tempo-example-web',
      fetch: (input, init) => {
        requests.push(new URL(String(input)).pathname)
        return globalThis.fetch(input, init)
      },
      plugins: [lock()],
      store: Store.file(Path.join(directory, 'store.json')),
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()
    const session = await expired({
      accessToken: 'access-token',
      expiresIn: 60_000,
      valid: true,
    })
    const keyPair = await WebCryptoP256.createKeyPair()
    const { privateKey: _, ...accessKey } = session.accessKey!
    // Another run holds the lock, so the revocation of the refused sign-in waits for it. The file's
    // lock is taken after a write of its lock file, so the run waits until it holds the lock.
    let release = () => {}
    let holding = () => {}
    const holds = new Promise<void>((resolve) => (holding = resolve))
    const held = accounts.lock(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
          holding()
        }),
    )
    await holds

    await accounts.session_
      .change()
      .commit({ ...session, accessKey: { ...accessKey, keyPair } })
      .catch(() => undefined)
    // The logout of a sign-out with `everywhere` starts before the revocation takes the lock.
    const signOut = accounts
      .signOut({ everywhere: true })
      .catch(() => undefined)
    release()
    await Promise.all([held, signOut])
    await settled(accounts)

    expect(requests).toMatchInlineSnapshot(`
      [
        "/v1/auth/logout",
      ]
    `)

    await Fs.rm(directory, { force: true, recursive: true })
  })
})

describe('upgradeAccount', () => {
  /** Returns Tempo ID's answer for the account of `address`. */
  const response = (address: `0x${string}`): Api.TempoAccountResponse => ({
    address,
    config: {
      owners: [{ owner: address, type: 'webAuthn', weight: 1 }],
      salt: `0x${'00'.repeat(32)}`,
      threshold: 1,
      version: '0x0',
    },
    realm: { id: 'default', name: 'Tempo' },
  })

  /** Returns the fields of the session after an upgrade, with `during` inside its request. */
  async function upgrade(
    during: (accounts: {
      session_: Plugin.Context['session']
    }) => Promise<void>,
  ) {
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: async (input) => {
        const { pathname } = new URL(String(input))
        if (pathname !== '/v1/account/upgrade') return Response.json({})
        await during(accounts)
        return Response.json({ account: response(owner.address) })
      },
      plugins: [lock()],
      store: Store.memory(),
      url: 'https://id.invalid',
    })
    await accounts.session_
      .change()
      .commit(
        await expired({ accessToken: 'a', expiresIn: 60_000, valid: true }),
      )

    await accounts.account.upgrade()
    const held = await accounts.session.get()

    return {
      accessKey: held?.accessKey?.account,
      accessToken: held?.accessToken,
      account: held?.account?.address,
      address: held?.address,
    }
  }

  test('sets the upgraded account in the session of its access key', async () => {
    const result = await upgrade(() => Promise.resolve())

    expect(result).toMatchInlineSnapshot(`
      {
        "accessKey": "0x14791697260E4c9A71f18484C9f997B308e59325",
        "accessToken": "a",
        "account": "0x14791697260E4c9A71f18484C9f997B308e59325",
        "address": undefined,
      }
    `)
  })

  test('keeps the account of a sign-in of the same user for another account during the upgrade', async () => {
    const other = Account.fromSecp256k1(
      '0x0123456789012345678901234567890123456789012345678901234567890125',
    )
    const privateKey =
      '0x0123456789012345678901234567890123456789012345678901234567890126'
    const authorization = await other.signKeyAuthorization(
      { address: Account.fromSecp256k1(privateKey).address, type: 'secp256k1' },
      { chainId: 42431n, expiry: Math.floor(Date.now() / 1000) + 3600 },
    )
    const signedIn = Session.from({
      accessKey: AccessKey.from({
        account: other.address,
        chainId: 42431,
        keyAuthorization: KeyAuthorization.toRpc(authorization),
        privateKey,
      }),
      accessToken: 'b',
      account: ApiAccount.tempoAccount(response(other.address)),
      address: other.address,
      expiresAt: Date.now() + 120_000,
      refreshToken: 'refresh-b',
      user: { email: 'user@example.com', id: 'user_1' },
    })

    const result = await upgrade((accounts) =>
      accounts.session_.change({ restore: true }).commit(signedIn),
    )

    expect(result).toMatchInlineSnapshot(`
      {
        "accessKey": "0xD588307388250D0aC7aB33E0eEDbd31891F3062d",
        "accessToken": "b",
        "account": "0xD588307388250D0aC7aB33E0eEDbd31891F3062d",
        "address": "0xD588307388250D0aC7aB33E0eEDbd31891F3062d",
      }
    `)
  })
})

/**
 * Returns a plugin that exposes the session's lock, which a background revocation holds until it
 * ends, and the session that plugins see.
 */
function lock() {
  return Plugin.from({
    extend: (_, context) => ({
      lock: context.session.exclusive,
      session_: context.session,
    }),
    id: 'lock',
  })
}

/** Resolves once every run that holds the session's lock, such as a background revocation, ended. */
function settled(accounts: { lock: Plugin.Context['session']['exclusive'] }) {
  return accounts.lock(() => Promise.resolve())
}

/** Returns an unsigned access token with `claims`, which only its decode reads. */
function token(claims: Record<string, unknown>) {
  const encode = (value: unknown) =>
    Base64.fromString(JSON.stringify(value), { pad: false, url: true })
  return `${encode({ alg: 'none' })}.${encode(claims)}.signature`
}

async function expired(options: {
  accessToken: string
  chainId?: number | undefined
  expiresIn: number
  user?: { email: string; id: string } | undefined
  valid?: boolean | undefined
}) {
  const privateKey =
    '0x0123456789012345678901234567890123456789012345678901234567890124'
  const authorization = await owner.signKeyAuthorization(
    { address: Account.fromSecp256k1(privateKey).address, type: 'secp256k1' },
    {
      chainId: BigInt(options.chainId ?? 42431),
      expiry: options.valid ? Math.floor(Date.now() / 1000) + 3600 : 1,
    },
  )
  return Session.from({
    accessKey: AccessKey.from({
      account: owner.address,
      chainId: options.chainId ?? 42431,
      keyAuthorization: KeyAuthorization.toRpc(authorization),
      privateKey,
    }),
    accessToken: options.accessToken,
    expiresAt: Date.now() + options.expiresIn,
    refreshToken: `refresh-${options.accessToken}`,
    user: options.user ?? { email: 'user@example.com', id: 'user_1' },
  })
}
