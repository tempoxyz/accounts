/**
 * Runs the `passkey` plugin without a server: what `passkey.signIn`, `passkey.prepare`, and
 * `passkey.register` throw for a request without a response, and for an invalid
 * `accessKey.publicKey` before any request.
 * @module
 */
import * as Fs from 'node:fs'
import * as Http from 'node:http'
import * as Os from 'node:os'
import * as Path from 'node:path'
import { Address, Base64, P256, PublicKey, Secp256k1 } from 'ox'
import { Authentication, Registration } from 'ox/webauthn'
import { Account } from 'viem/tempo'
import { describe, expect, onTestFinished, test } from 'vite-plus/test'
import * as Accounts from '../Accounts.js'
import * as Dpop from '../internal/Dpop.js'
import * as Plugin from '../Plugin.js'
import * as Session from '../Session.js'
import * as Store from '../Store.js'
import { passkey } from './index.js'

describe('passkey', () => {
  test('signInNative requires a native client and an explicit transport before any proof or prompt', async () => {
    for (const redirectUri of ['https://app.example.com', 'example:/login']) {
      const accounts = Accounts.create({
        clientId: 'example',
        plugins: [passkey()],
        redirectUri,
        ...(redirectUri.startsWith('https') ? { fetch } : {}),
      })
      await expect(
        accounts.passkey.signInNative({
          attest: () => Promise.reject(new Error('Unexpected attestation')),
          getFn: () => Promise.reject(new Error('Unexpected prompt')),
        }),
      ).rejects.toThrowErrorMatchingInlineSnapshot(
        `[Error: Native sign-in requires a custom redirect URI, an HTTPS issuer and a transport that refuses redirects.]`,
      )
    }
  })

  test.each([
    { attestation: '', proof: '' },
    { attestation: ' \t', proof: 'proof' },
    { attestation: 'attestation', proof: '\t ' },
  ])(
    'signInNative rejects a blank attestation or proof before the options request (%#)',
    async (credentials) => {
      const accounts = Accounts.create({
        clientId: 'example',
        fetch,
        plugins: [passkey()],
        redirectUri: 'example:/login',
        url: 'https://127.0.0.1:9',
      })

      const result = accounts.passkey.signInNative({
        attest: () => Promise.resolve(credentials),
        getFn: () => Promise.reject(new Error('Unexpected prompt')),
      })

      await expect(result).rejects.toThrowErrorMatchingInlineSnapshot(
        `[Error: Supply the client attestation and a fresh proof.]`,
      )
    },
  )

  test('signInNative checks the ceremony before it requests a proof', async () => {
    const accounts = Accounts.create({
      clientId: 'example',
      fetch,
      plugins: [passkey()],
      redirectUri: 'example:/login',
    })
    await expect(
      accounts.passkey.signInNative({
        attest: () => Promise.reject(new Error('Unexpected proof')),
        getFn: undefined as never,
      }),
    ).rejects.toThrowErrorMatchingInlineSnapshot(
      `[Error: Supply the native passkey ceremony.]`,
    )
  })

  test('signInNative tolerates a corrupt chain selection and preserves other storage errors', async () => {
    for (const error of [
      new Store.InvalidValueError(),
      new Error('Unavailable'),
    ]) {
      const memory = Store.memory()
      const accounts = Accounts.create({
        clientId: 'example',
        fetch,
        plugins: [passkey()],
        redirectUri: 'example:/login',
        store: Store.from({
          ...memory,
          getItem: (name) =>
            name.endsWith(':chain')
              ? Promise.reject(error)
              : memory.getItem(name),
        }),
      })
      await expect(
        accounts.passkey.signInNative({
          attest: () => Promise.reject(new Error('Proof requested')),
          getFn: () => Promise.reject(new Error('Unexpected prompt')),
        }),
      ).rejects.toThrow(
        error instanceof Store.InvalidValueError
          ? 'Proof requested'
          : 'Unavailable',
      )
    }
  })

  // Nothing listens at the URL, so each request rejects with a network error.
  function create() {
    return Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      plugins: [passkey()],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
  }

  // Commits a session, as a sign-in does.
  function committer() {
    return Plugin.from({
      actions: (context) => ({
        commit: () =>
          context.session.change().commit(
            Session.from({
              accessToken: 'access-token',
              expiresAt: Date.now() + 60 * 60 * 1000,
              refreshToken: 'refresh-token',
              user: { email: 'user@example.com', id: 'user_1' },
            }),
          ),
      }),
      id: 'test',
    })
  }

  test('signIn throws RequestError with status 0, and keeps the user signed out, when the request receives no response', async () => {
    const accounts = create()

    const error = await accounts.passkey
      .signIn({ accessKey: false })
      .catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(
      `[Accounts.RequestError: The sign-in received no response, such as offline or on a page of no first-party app, which receives no CORS grant. Check the connection, or sign in through a redirect.]`,
    )
    expect({
      session: await accounts.session.get(),
      signedIn: (error as Accounts.RequestError).signedIn,
      status: (error as Accounts.RequestError).status,
    }).toMatchInlineSnapshot(`
      {
        "session": undefined,
        "signedIn": false,
        "status": 0,
      }
    `)
  })

  test('signIn cancels the options request and rejects with the abort reason', async () => {
    const controller = new AbortController()
    const reason = new Error('The page closed.')
    const requests: Request[] = []
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        const request = new Request(input, init)
        requests.push(request)
        const response = fetch(request)
        controller.abort(reason)
        return response
      },
      plugins: [passkey()],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    const error = await accounts.passkey
      .signIn({ accessKey: false, signal: controller.signal })
      .catch((error: unknown) => error)

    expect({
      aborted: requests.map((request) => request.signal.aborted),
      reason: error === reason,
      session: await accounts.session.get(),
    }).toMatchInlineSnapshot(`
      {
        "aborted": [
          true,
        ],
        "reason": true,
        "session": undefined,
      }
    `)
  })

  test('signIn rejects with the abort reason when the fetch rejects the abort of the options request with its own error', async () => {
    const controller = new AbortController()
    const reason = new Error('The page closed.')
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      // An app's fetch can reject an abort with its own error, as a polyfill such as whatwg-fetch does.
      fetch: (input, init) => {
        const response = fetch(input, init).catch(() => {
          throw new DOMException('Aborted', 'AbortError')
        })
        controller.abort(reason)
        return response
      },
      plugins: [passkey()],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    const error = await accounts.passkey
      .signIn({ accessKey: false, signal: controller.signal })
      .catch((error: unknown) => error)

    expect(error === reason).toMatchInlineSnapshot(`true`)
  })

  test('signIn rejects with the abort reason when the app aborts while the options response body reads', async () => {
    const controller = new AbortController()
    const reason = new Error('The page closed.')
    let release = () => {}
    const released = new Promise<void>((resolve) => (release = resolve))
    // Sends the headers of the options response at once, and its body after the abort.
    const server = Http.createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.flushHeaders()
      void released.then(() =>
        response.end(
          JSON.stringify({
            options: { challenge: `0x${'00'.repeat(16)}` },
          }),
        ),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    )
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('No port.')
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      // Aborts after the response returns to the sign-in, while its body reads.
      fetch: async (input, init) => {
        const response = await fetch(input, init)
        setImmediate(() => {
          controller.abort(reason)
          release()
        })
        return response
      },
      plugins: [passkey()],
      store: Store.memory(),
      url: `http://127.0.0.1:${address.port}`,
    })

    const error = await accounts.passkey
      .signIn({ accessKey: false, signal: controller.signal })
      .catch((error: unknown) => error)

    expect(error === reason).toMatchInlineSnapshot(`true`)
  })

  test('signIn rejects with the reason of a signal that aborted, before any request or prompt, and keeps the user signed out', async () => {
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        requests.push(
          new URL(input instanceof Request ? input.url : input).pathname,
        )
        return fetch(input, init)
      },
      plugins: [passkey()],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    const controller = new AbortController()
    const reason = new Error('The user left the sign-in form.')
    controller.abort(reason)

    // The ceremony follows the options request, so no request means no prompt.
    const error = await accounts.passkey
      .signIn({
        accessKey: false,
        mediation: 'conditional',
        signal: controller.signal,
      })
      .catch((error: unknown) => error)

    expect(error === reason).toMatchInlineSnapshot(`true`)
    expect({
      requests,
      session: await accounts.session.get(),
    }).toMatchInlineSnapshot(`
      {
        "requests": [],
        "session": undefined,
      }
    `)
  })

  test('signIn rejects with the reason of a signal that aborts after the chain read while the sign-out mark and passkey module load, and sends no options request', async () => {
    const requests: string[] = []
    const memory = Store.memory()
    const controller = new AbortController()
    const reason = new Error('The user left the sign-in form.')
    let releaseMark: (() => void) | undefined
    const readingMark = new Promise<void>((resolve) => {
      releaseMark = resolve
    })
    let holdMark = false
    let markReached: (() => void) | undefined
    const reachedMark = new Promise<void>((resolve) => {
      markReached = resolve
    })
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        requests.push(
          new URL(input instanceof Request ? input.url : input).pathname,
        )
        return fetch(input, init)
      },
      plugins: [passkey()],
      store: Store.from({
        getItem: async (key) => {
          if (holdMark && key.endsWith(':signed-out')) {
            markReached!()
            await readingMark
          }
          return memory.getItem(key)
        },
        removeItem: (key) => memory.removeItem(key),
        setItem: (key, value, options) => memory.setItem(key, value, options),
      }),
      url: 'http://127.0.0.1:9',
    })
    // Load the stored chain first so `await loading` finishes before the sign-out mark read settles.
    await accounts.session.get()
    holdMark = true

    const pending = accounts.passkey
      .signIn({ accessKey: { expiry: '1h' }, signal: controller.signal })
      .catch((error: unknown) => error)
    await reachedMark
    // Let `await loading` resume past its pre-import abort check while the mark read is still open.
    await Promise.resolve()
    await Promise.resolve()
    controller.abort(reason)
    releaseMark!()
    const error = await pending

    expect({
      aborted: error === reason,
      requests,
    }).toMatchInlineSnapshot(`
      {
        "aborted": true,
        "requests": [],
      }
    `)
  })

  test('signIn rejects with the reason of a signal that aborts during the read of the chain, and sends no options request', async () => {
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        requests.push(
          new URL(input instanceof Request ? input.url : input).pathname,
        )
        return fetch(input, init)
      },
      plugins: [passkey()],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    const controller = new AbortController()
    const reason = new Error('The user left the sign-in form.')

    // The call runs up to its read of the chain, so the abort follows the first check.
    const pending = accounts.passkey
      .signIn({ accessKey: false, signal: controller.signal })
      .catch((error: unknown) => error)
    controller.abort(reason)
    const error = await pending

    expect(error === reason).toMatchInlineSnapshot(`true`)
    expect({
      requests,
      session: await accounts.session.get(),
    }).toMatchInlineSnapshot(`
      {
        "requests": [],
        "session": undefined,
      }
    `)
  })

  test('signIn rejects with the reason of a signal that aborts during the read of the chain while the sign-out mark read stays open', async () => {
    const requests: string[] = []
    const memory = Store.memory()
    const controller = new AbortController()
    const reason = new Error('The user left the sign-in form.')
    let releaseMark: (() => void) | undefined
    const readingMark = new Promise<void>((resolve) => {
      releaseMark = resolve
    })
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        requests.push(
          new URL(input instanceof Request ? input.url : input).pathname,
        )
        return fetch(input, init)
      },
      plugins: [passkey()],
      store: Store.from({
        getItem: async (key) => {
          if (key.endsWith(':signed-out')) await readingMark
          return memory.getItem(key)
        },
        removeItem: (key) => memory.removeItem(key),
        setItem: (key, value, options) => memory.setItem(key, value, options),
      }),
      url: 'http://127.0.0.1:9',
    })

    // The call runs up to its read of the chain, so the abort follows the first check.
    const pending = accounts.passkey
      .signIn({ accessKey: { expiry: '1h' }, signal: controller.signal })
      .catch((error: unknown) => error)
    controller.abort(reason)
    const error = await pending
    releaseMark!()

    expect({
      aborted: error === reason,
      requests,
    }).toMatchInlineSnapshot(`
      {
        "aborted": true,
        "requests": [],
      }
    `)
  })

  test('signIn rejects with a `null` reason of a signal that aborted, as the app gave it', async () => {
    const accounts = create()
    const controller = new AbortController()
    controller.abort(null)

    const error = await accounts.passkey
      .signIn({ accessKey: false, signal: controller.signal })
      .catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(`null`)
  })

  test('prepare refuses `accessKey` beside `account: false` in its types, and takes no `signal`', async () => {
    const accounts = create()

    const prepared = accounts.passkey.prepare({
      // @ts-expect-error The parameters refuse `accessKey` beside `account: false`.
      accessKey: { expiry: '1h' },
      account: false,
    })
    // @ts-expect-error A prepared sign-in takes no `signal`.
    accounts.passkey.prepare({ signal: new AbortController().signal })
    const error = await prepared.signIn().catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(
      `[TypeError: Conflicting options: \`accessKey\` describes an access key for a Tempo Account, which \`account: false\` creates none of. Remove \`accessKey\`, or remove \`account\`.]`,
    )
  })

  test('prepare returns a handle whose signIn throws RequestError with status 0 when the request receives no response', async () => {
    const accounts = create()

    const prepared = accounts.passkey.prepare({ accessKey: false })
    const available = await prepared.available
    const error = await prepared.signIn().catch((error: unknown) => error)

    expect(available).toMatchInlineSnapshot(`false`)
    expect(error).toMatchInlineSnapshot(
      `[Accounts.RequestError: The sign-in received no response, such as offline or on a page of no first-party app, which receives no CORS grant. Check the connection, or sign in through a redirect.]`,
    )
    expect((error as Accounts.RequestError).status).toMatchInlineSnapshot(`0`)
  })

  test('available sends one GET /v1/realms for concurrent calls, such as the two effects of a React StrictMode mount, and a new one after it settles', async () => {
    const paths: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        paths.push(
          new URL(input instanceof Request ? input.url : input).pathname,
        )
        return fetch(input, init)
      },
      plugins: [passkey()],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    const concurrent = await Promise.all([
      accounts.passkey.available(),
      accounts.passkey.available(),
    ])
    const later = await accounts.passkey.available()

    expect({ concurrent, later }).toMatchInlineSnapshot(`
      {
        "concurrent": [
          false,
          false,
        ],
        "later": false,
      }
    `)
    expect(paths).toMatchInlineSnapshot(`
      [
        "/v1/realms",
        "/v1/realms",
      ]
    `)
  })

  test('returns false for availability and reports unanswered passkey requests when fetch throws at once', async () => {
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      // An app's fetch wrapper that allows only HTTPS checks its input before it returns a promise, so it throws at once for this http URL.
      fetch: (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input)
        if (url.protocol !== 'https:')
          throw new TypeError(`Refusing to fetch ${url.protocol} URL`)
        return fetch(input, init)
      },
      plugins: [passkey()],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    const available = await Promise.all([
      accounts.passkey.available().catch((error: unknown) => error),
      accounts.passkey.prepare({ accessKey: false }).available,
    ])

    expect(available).toMatchInlineSnapshot(`
      [
        false,
        false,
      ]
    `)

    const errors = await Promise.all(
      [
        accounts.passkey.signIn({ accessKey: false }),
        accounts.passkey.prepare({ accessKey: false }).signIn(),
        accounts.passkey.register(),
      ].map((call) =>
        call.catch((error: unknown) =>
          error instanceof Accounts.RequestError
            ? [error.code, error.status, error.cause instanceof TypeError]
            : error,
        ),
      ),
    )

    expect(errors).toMatchInlineSnapshot(`
      [
        [
          "server_error",
          0,
          true,
        ],
        [
          "server_error",
          0,
          true,
        ],
        [
          "server_error",
          0,
          true,
        ],
      ]
    `)
  })

  test('available and prepare share one GET /v1/realms for concurrent calls, such as the button and the prepared sign-in of one sign-in form', async () => {
    const paths: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        paths.push(
          new URL(input instanceof Request ? input.url : input).pathname,
        )
        return fetch(input, init)
      },
      plugins: [passkey()],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    const prepared = accounts.passkey.prepare({ accessKey: false })
    const available = await Promise.all([
      accounts.passkey.available(),
      prepared.available,
    ])

    expect(available).toMatchInlineSnapshot(`
      [
        false,
        false,
      ]
    `)
    expect(paths).toMatchInlineSnapshot(`
      [
        "/v1/realms",
      ]
    `)
  })

  test('available and prepare send no second GET /v1/realms once a read answered true, such as for the sign-in form that shows after a signOut', async () => {
    const paths: string[] = []
    const server = Http.createServer((request, response) => {
      paths.push(new URL(request.url!, 'http://localhost').pathname)
      response.writeHead(request.url!.startsWith('/v1/realms') ? 200 : 503, {
        'content-type': 'application/json',
      })
      response.end(JSON.stringify({ passkeys: true }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as { port: number }
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch,
      plugins: [passkey()],
      store: Store.memory(),
      url: `http://127.0.0.1:${port}`,
    })

    const result = await (async () => {
      try {
        const first = await accounts.passkey.available()
        const later = await accounts.passkey.available()
        const prepared = accounts.passkey.prepare({ accessKey: false })
        const available = await prepared.available
        await expect.poll(() => paths.at(-1)).toBe('/v1/auth/passkey/options')
        // Another Tempo ID has realms of its own, so its first call reads them. The closed port
        // answers nothing, so the read returns `false`.
        accounts.config.url = 'http://127.0.0.1:9'
        const moved = await accounts.passkey.available()
        return { available, first, later, moved }
      } finally {
        server.close()
      }
    })()

    expect(result).toMatchInlineSnapshot(`
      {
        "available": true,
        "first": true,
        "later": true,
        "moved": false,
      }
    `)
    expect(paths).toMatchInlineSnapshot(`
      [
        "/v1/realms",
        "/v1/auth/passkey/options",
      ]
    `)
  })

  test('available reads the realms of the url and clientId at its call, also after a change during its read', async () => {
    const clientIds: (string | null)[] = []
    const server = Http.createServer((request, response) => {
      const clientId = new URL(
        request.url!,
        'http://localhost',
      ).searchParams.get('client_id')
      clientIds.push(clientId)
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({ passkeys: clientId === 'https://b.example' }),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as { port: number }
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://a.example',
      fetch,
      plugins: [passkey()],
      store: Store.memory(),
      url: `http://127.0.0.1:${port}`,
    })

    const result = await (async () => {
      try {
        // The app of the read offers no passkey, though the app of the change does.
        const pending = accounts.passkey.available()
        accounts.config.clientId = 'https://b.example'
        return await pending
      } finally {
        server.close()
      }
    })()

    expect({ clientIds, result }).toMatchInlineSnapshot(`
      {
        "clientIds": [
          "https://a.example",
        ],
        "result": false,
      }
    `)
  })

  test('available sends a read of its own for another url or clientId while a read of the first runs, and returns its answer', async () => {
    const clientIds: (string | null)[] = []
    const server = Http.createServer((request, response) => {
      const clientId = new URL(
        request.url!,
        'http://localhost',
      ).searchParams.get('client_id')
      clientIds.push(clientId)
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({ passkeys: clientId === 'https://b.example' }),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(() => {
      server.close()
    })
    const { port } = server.address() as { port: number }
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://a.example',
      fetch,
      plugins: [passkey()],
      store: Store.memory(),
      url: `http://127.0.0.1:${port}`,
    })

    // The app of the first read offers no passkey. The app of the switch offers them.
    const first = accounts.passkey.available()
    accounts.config.clientId = 'https://b.example'
    const second = accounts.passkey.available()
    const results = await Promise.all([first, second])

    // The two reads run at once, so their requests can arrive in either order.
    const sorted = clientIds.toSorted((a, b) =>
      String(a).localeCompare(String(b)),
    )

    expect({ clientIds: sorted, results }).toMatchInlineSnapshot(`
      {
        "clientIds": [
          "https://a.example",
          "https://b.example",
        ],
        "results": [
          false,
          true,
        ],
      }
    `)
  })

  test('available shares the read of a url and clientId that runs, also after a call for another clientId between them', async () => {
    const clientIds: (string | null)[] = []
    const server = Http.createServer((request, response) => {
      const clientId = new URL(
        request.url!,
        'http://localhost',
      ).searchParams.get('client_id')
      clientIds.push(clientId)
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({ passkeys: clientId === 'https://b.example' }),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(() => {
      server.close()
    })
    const { port } = server.address() as { port: number }
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://a.example',
      fetch,
      plugins: [passkey()],
      store: Store.memory(),
      url: `http://127.0.0.1:${port}`,
    })

    // The third call is for the app of the first, whose read still runs.
    const first = accounts.passkey.available()
    accounts.config.clientId = 'https://b.example'
    const second = accounts.passkey.available()
    accounts.config.clientId = 'https://a.example'
    const third = accounts.passkey.available()
    const results = await Promise.all([first, second, third])

    // The two reads run at once, so their requests can arrive in either order.
    const sorted = clientIds.toSorted((a, b) =>
      String(a).localeCompare(String(b)),
    )

    expect({ clientIds: sorted, results }).toMatchInlineSnapshot(`
      {
        "clientIds": [
          "https://a.example",
          "https://b.example",
        ],
        "results": [
          false,
          true,
          false,
        ],
      }
    `)
  })

  test('prepare requests the options from the url of its call, whose realms read decides them, also after a change during the read', async () => {
    const paths: string[] = []
    const server = Http.createServer((request, response) => {
      paths.push(new URL(request.url!, 'http://localhost').pathname)
      response.writeHead(request.url!.startsWith('/v1/realms') ? 200 : 503, {
        'content-type': 'application/json',
      })
      response.end(JSON.stringify({ passkeys: true }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as { port: number }
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch,
      plugins: [passkey()],
      store: Store.memory(),
      url: `http://127.0.0.1:${port}`,
    })

    try {
      const prepared = accounts.passkey.prepare({ accessKey: false })
      // The closed port answers nothing, so an options request there never reaches the server.
      accounts.config.url = 'http://127.0.0.1:9'
      expect(await prepared.available).toBe(true)
      await expect
        .poll(() => paths)
        .toEqual(['/v1/realms', '/v1/auth/passkey/options'])
    } finally {
      server.close()
    }
  })

  test('prepare with available sends no GET /v1/realms, and with true requests the options at once', async () => {
    const paths: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        paths.push(
          new URL(input instanceof Request ? input.url : input).pathname,
        )
        return fetch(input, init)
      },
      plugins: [passkey()],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    const known = accounts.passkey.prepare({
      accessKey: false,
      available: true,
    })
    const unknown = accounts.passkey.prepare({
      accessKey: false,
      available: false,
    })
    const available = await Promise.all([known.available, unknown.available])
    await expect.poll(() => paths.length).toBe(1)

    expect(available).toMatchInlineSnapshot(`
      [
        true,
        false,
      ]
    `)
    expect(paths).toMatchInlineSnapshot(`
      [
        "/v1/auth/passkey/options",
      ]
    `)
  })

  test('prepare returns a handle whose signIn calls during a request each send their own, so a stalled request holds no retry', async () => {
    const paths: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        paths.push(
          new URL(input instanceof Request ? input.url : input).pathname,
        )
        return fetch(input, init)
      },
      plugins: [passkey()],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    const prepared = accounts.passkey.prepare({
      accessKey: false,
      available: false,
    })
    const [first, second] = await Promise.allSettled([
      prepared.signIn(),
      prepared.signIn(),
    ])

    // Nothing answers, so no ceremony starts, and each call rejects with its own request's error.
    expect({
      paths,
      shared:
        first.status === 'rejected' &&
        second.status === 'rejected' &&
        first.reason === second.reason,
    }).toMatchInlineSnapshot(`
      {
        "paths": [
          "/v1/auth/passkey/options",
          "/v1/auth/passkey/options",
        ],
        "shared": false,
      }
    `)
  })

  test('signIn that starts while a signOut without `everywhere` runs sends its options request once the sign-out empties the session', async () => {
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        requests.push(
          new URL(input instanceof Request ? input.url : input).pathname,
        )
        return fetch(input, init)
      },
      plugins: [passkey()],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    // The sign-out started first and keeps the Tempo ID session, so the sign-in follows it. Tempo
    // ID is unreachable, so the options request fails.
    const signingOut = accounts.signOut()
    const error = await accounts.passkey
      .signIn({ accessKey: false })
      .catch((error: Error) => error.name)
    await signingOut

    expect({
      error,
      requests,
      session: await accounts.session.get(),
    }).toMatchInlineSnapshot(`
      {
        "error": "Accounts.RequestError",
        "requests": [
          "/v1/auth/passkey/options",
        ],
        "session": undefined,
      }
    `)
  })

  test('signIn that starts once a signOut emptied the session sends its options request at once, while the revocation runs', async () => {
    const paths: string[] = []
    let release: (() => void) | undefined
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: async (input, init) => {
        const path = new URL(input instanceof Request ? input.url : input)
          .pathname
        paths.push(path)
        // The revocation stalls, as on a slow network.
        if (path === '/oauth2/revoke') await held
        return fetch(input, init)
      },
      plugins: [passkey(), committer()],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    await accounts.test.commit()

    const signingOut = accounts.signOut().catch(() => undefined)
    await expect.poll(() => paths.includes('/oauth2/revoke')).toBe(true)
    const signingIn = accounts.passkey
      .signIn({ accessKey: false })
      .catch(() => undefined)
    await expect
      .poll(() => paths.includes('/v1/auth/passkey/options'))
      .toBe(true)
    const sent = [...paths]
    release!()
    await Promise.all([signingOut, signingIn])

    expect(sent).toMatchInlineSnapshot(`
      [
        "/oauth2/revoke",
        "/v1/auth/passkey/options",
      ]
    `)
  })

  test('signIn that starts while a signOut writes its mark rejects with the reason of a signal that aborts, before the sign-out settles', async () => {
    const memory = Store.memory()
    let hold = false
    let release: (() => void) | undefined
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      plugins: [passkey(), committer()],
      store: Store.from({
        getItem: (key) => memory.getItem(key),
        removeItem: (key) => memory.removeItem(key),
        setItem: async (key, value, options) => {
          if (hold && key.endsWith(':signed-out')) await held
          return memory.setItem(key, value, options)
        },
      }),
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()
    await accounts.test.commit()
    hold = true

    // The write of the sign-out's mark stalls, so the session stays until the write settles.
    const signingOut = accounts.signOut().catch(() => undefined)
    const controller = new AbortController()
    const reason = new Error('The user left the sign-in form.')
    const signingIn = accounts.passkey
      .signIn({ accessKey: false, signal: controller.signal })
      .catch((error: unknown) => error)
    controller.abort(reason)
    const error = await signingIn
    const session = accounts.session.get() !== undefined
    hold = false
    release!()
    await signingOut

    expect({ aborted: error === reason, session }).toMatchInlineSnapshot(`
      {
        "aborted": true,
        "session": true,
      }
    `)
  })

  test('signIn that starts while a signOut with everywhere runs sends no request of its own, also no second logout', async () => {
    const paths: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'first-party-app',
      fetch: (input, init) => {
        paths.push(
          new URL(input instanceof Request ? input.url : input).pathname,
        )
        return fetch(input, init)
      },
      plugins: [passkey(), committer()],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    await accounts.test.commit()

    const signingOut = accounts
      .signOut({ everywhere: true })
      .catch(() => undefined)
    const error = await accounts.passkey
      .signIn({ accessKey: false })
      .catch((error: unknown) => error)
    await signingOut

    expect({ error, paths }).toMatchInlineSnapshot(`
      {
        "error": [Accounts.SupersededError: Another sign-in or a sign-out completed while this sign-in was pending. Sign in again.],
        "paths": [
          "/oauth2/revoke",
          "/v1/auth/logout",
        ],
      }
    `)
  })

  test("signIn and prepare's signIn send the assertion once the logout of a signOut with everywhere settles, so its response ends no new Tempo ID session", async () => {
    /** Signs in once the sign-out empties the session, as a form does, and returns the requests. */
    async function run(options: {
      logout: () => Response
      start: (
        accounts: Accounts.Accounts<readonly [ReturnType<typeof passkey>]>,
      ) => Promise<unknown>
    }) {
      const log: string[] = []
      const answer = Promise.withResolvers<void>()
      const prompted = Promise.withResolvers<void>()
      const accounts = Accounts.create({
        chain: 1337,
        clientId: 'first-party-app',
        fetch: async (input) => {
          const { pathname } = new URL(
            input instanceof Request ? input.url : input,
          )
          log.push(pathname)
          if (pathname === '/v1/auth/passkey/options')
            return Response.json({ options: serialized })
          if (pathname === '/v1/auth/logout') {
            await answer.promise
            log.push('logout answered')
            return options.logout()
          }
          if (pathname === '/v1/auth/passkey/verify')
            return Response.json({
              result: {
                authorization: {
                  tokens: {
                    access_token: 'access-token-2',
                    expires_in: 3600,
                    id_token: idToken,
                    refresh_token: 'refresh-token-2',
                  },
                  type: 'tokens',
                },
                type: 'authorization',
              },
              user: { id: 'user_2' },
            })
          return Response.json({})
        },
        plugins: [
          passkey({
            getFn: () => {
              prompted.resolve()
              return Promise.resolve(assertion)
            },
          }),
          committer(),
        ],
        store: Store.memory(),
        url: 'https://id.example.com',
      })
      await accounts.test.commit()

      const signingOut = accounts
        .signOut({ everywhere: true })
        .catch(() => undefined)
      await expect
        .poll(() => accounts.session.status.get().status)
        .toBe('signedOut')
      const signingIn = options.start(accounts).catch((error: Error) => error)
      // The prompt shows during the logout, which answers a round trip later.
      await prompted.promise
      await expect.poll(() => log.includes('/v1/auth/logout')).toBe(true)
      answer.resolve()
      await Promise.all([signingIn, signingOut])

      return { log, user: (await accounts.session.get())?.user.id }
    }
    const idToken = `e30.${Buffer.from(
      JSON.stringify({
        aud: 'first-party-app',
        email: 'user@example.com',
        exp: Math.floor(Date.now() / 1000) + 600,
        iss: 'https://id.example.com',
        sub: 'user_2',
      }),
    ).toString('base64url')}.c2ln`
    const serialized = Authentication.serializeOptions(
      Authentication.getOptions({ challenge: '0x01', rpId: 'example.com' }),
    )
    const assertion = {
      authenticatorAttachment: 'platform',
      id: 'Y3JlZGVudGlhbC0x',
      rawId: new TextEncoder().encode('credential-1').buffer,
      response: {
        authenticatorData: new TextEncoder().encode('data').buffer,
        clientDataJSON: new TextEncoder().encode(
          '{"type":"webauthn.get","challenge":"AQ"}',
        ).buffer,
        signature: new Uint8Array([
          0x30,
          0x44,
          0x02,
          0x20,
          ...new Uint8Array(32).fill(0x11),
          0x02,
          0x20,
          ...new Uint8Array(32).fill(0x22),
        ]).buffer,
      },
      type: 'public-key',
    } as never

    expect({
      prepared: await run({
        logout: () => Response.json({}),
        start: ({ passkey }) =>
          passkey.prepare({ accessKey: false, available: true }).signIn(),
      }),
      refused: await run({
        logout: () => Response.json({ error: 'server_error' }, { status: 500 }),
        start: ({ passkey }) => passkey.signIn({ accessKey: false }),
      }),
      signedIn: await run({
        logout: () => Response.json({}),
        start: ({ passkey }) => passkey.signIn({ accessKey: false }),
      }),
    }).toMatchInlineSnapshot(`
      {
        "prepared": {
          "log": [
            "/oauth2/revoke",
            "/v1/auth/logout",
            "/v1/auth/passkey/options",
            "logout answered",
            "/v1/auth/passkey/verify",
            "/v1/account",
          ],
          "user": "user_2",
        },
        "refused": {
          "log": [
            "/oauth2/revoke",
            "/v1/auth/logout",
            "/v1/auth/passkey/options",
            "logout answered",
            "/v1/auth/passkey/verify",
            "/v1/account",
          ],
          "user": "user_2",
        },
        "signedIn": {
          "log": [
            "/oauth2/revoke",
            "/v1/auth/logout",
            "/v1/auth/passkey/options",
            "logout answered",
            "/v1/auth/passkey/verify",
            "/v1/account",
          ],
          "user": "user_2",
        },
      }
    `)
  })

  test('signIn with a signal keeps no abort listener on it once the call settles, so a long-lived signal holds none', async () => {
    const accounts = create()
    const controller = new AbortController()
    const { signal } = controller
    const listeners = new Set<unknown>()
    const add = signal.addEventListener.bind(signal)
    const remove = signal.removeEventListener.bind(signal)
    signal.addEventListener = ((
      type: string,
      listener: unknown,
      options?: unknown,
    ) => {
      if (type === 'abort') listeners.add(listener)
      add(type, listener as EventListener, options as AddEventListenerOptions)
    }) as typeof signal.addEventListener
    signal.removeEventListener = ((
      type: string,
      listener: unknown,
      options?: unknown,
    ) => {
      if (type === 'abort') listeners.delete(listener)
      remove(type, listener as EventListener, options as EventListenerOptions)
    }) as typeof signal.removeEventListener

    for (let i = 0; i < 3; i++)
      await accounts.passkey
        .signIn({ accessKey: false, signal })
        .catch(() => undefined)

    expect(listeners.size).toBe(0)
  })

  test('prepare requests options that offer every passkey at the signIn of a handle that a signOut without everywhere followed', async () => {
    const allows: unknown[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input)
        if (url.pathname === '/v1/auth/passkey/options')
          allows.push(
            (JSON.parse(String(init?.body)) as { allow?: unknown }).allow ??
              null,
          )
        return fetch(input, init)
      },
      plugins: [passkey()],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    const prepared = accounts.passkey.prepare({
      accessKey: false,
      available: true,
    })
    await expect.poll(() => allows.length).toBe(1)
    // The sign-out keeps the browser's Tempo ID session, whose user alone the options would name.
    await accounts.signOut()
    await prepared.signIn().catch(() => undefined)

    // Nothing answers, so the signIn requests the options of the new request again.
    expect(allows).toMatchInlineSnapshot(`
      [
        null,
        {
          "type": "all",
        },
        {
          "type": "all",
        },
      ]
    `)
  })

  /**
   * Returns the name of the error of a prepared `signIn` whose user closes the prompt, the paths of
   * its options requests, and the session that the page restored. An earlier visit saved a session
   * whose access key expires in `expiresIn` seconds. The page prepares the sign-in `before` or
   * `after` its first read of the store.
   */
  async function returning(options: {
    expiresIn: number
    prepares: 'after' | 'before'
    /** Whether another user signs in before the click. Defaults to `false`. */
    switches?: boolean | undefined
    /** Whether the access key expires before the click. Defaults to `false`. */
    waits?: boolean | undefined
  }) {
    const paths: string[] = []
    const store = Store.memory()
    const create = () =>
      Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        fetch: async (input, init) => {
          const { pathname } = new URL(
            input instanceof Request ? input.url : input,
          )
          if (pathname !== '/v1/auth/passkey/options') return fetch(input, init)
          paths.push(pathname)
          return Response.json({
            options: Authentication.serializeOptions(
              Authentication.getOptions({
                challenge: '0x01',
                rpId: 'example.com',
              }),
            ),
          })
        },
        plugins: [
          passkey({
            getFn: () =>
              Promise.reject(
                Object.assign(new Error('The user closed the prompt.'), {
                  name: 'NotAllowedError',
                }),
              ),
          }),
          Plugin.from({
            actions: (context) => ({
              commit: (id: string) =>
                context.session.change().commit(
                  Session.from({
                    accessKey: {
                      account: '0x1111111111111111111111111111111111111111',
                      chainId: 42431n,
                      keyAuthorization: {
                        chainId: '0xa5bf',
                        expiry: `0x${(
                          Math.floor(Date.now() / 1000) + options.expiresIn
                        ).toString(16)}`,
                        keyId: '0x2222222222222222222222222222222222222222',
                        keyType: 'p256',
                        signature: { type: 'p256' } as never,
                      },
                    } as never,
                    accessToken: 'access-token',
                    expiresAt: Date.now() + 60 * 60 * 1000,
                    user: { email: 'user@example.com', id },
                  }),
                ),
            }),
            id: 'test',
          }),
        ],
        store,
        url: 'http://127.0.0.1:9',
      })
    await create().test.commit('user_1')

    const accounts = create()
    // A status subscription loads the session, and leaves an expired one in the instance.
    if (options.prepares === 'after')
      await new Promise<void>((resolve) =>
        onTestFinished(
          accounts.session.status.subscribe(() => {
            resolve()
          }),
        ),
      )
    const prepared = accounts.passkey.prepare({
      accessKey: false,
      available: true,
    })
    const session = await accounts.session.get()
    await expect.poll(() => paths.length).toBe(1)
    if (options.switches) await accounts.test.commit('user_2')
    if (options.waits)
      await expect
        .poll(() => accounts.session.status.get().status, { timeout: 5_000 })
        .toBe('signedOut')
    const error = await prepared.signIn().catch((error: Error) => error.name)
    return { error, paths, user: session?.user?.id }
  }

  test('prepare keeps its options at signIn once the stored session loads after the request, so a form that mounts with the page sends none at the click', async () => {
    expect(await returning({ expiresIn: 60 * 60, prepares: 'before' }))
      .toMatchInlineSnapshot(`
      {
        "error": "AbortError",
        "paths": [
          "/v1/auth/passkey/options",
        ],
        "user": "user_1",
      }
    `)
  })

  test('prepare keeps its options at signIn once `session.get` empties a session whose access key expired before the request', async () => {
    expect(await returning({ expiresIn: -60, prepares: 'after' }))
      .toMatchInlineSnapshot(`
      {
        "error": "AbortError",
        "paths": [
          "/v1/auth/passkey/options",
        ],
        "user": undefined,
      }
    `)
  })

  test('prepare keeps its options at signIn once the access key of the session expires after the request', async () => {
    expect(await returning({ expiresIn: 2, prepares: 'after', waits: true }))
      .toMatchInlineSnapshot(`
      {
        "error": "AbortError",
        "paths": [
          "/v1/auth/passkey/options",
        ],
        "user": "user_1",
      }
    `)
  })

  test('prepare requests new options at signIn once another user signs in after the stored session loads', async () => {
    expect(
      await returning({
        expiresIn: 60 * 60,
        prepares: 'before',
        switches: true,
      }),
    ).toMatchInlineSnapshot(`
      {
        "error": "AbortError",
        "paths": [
          "/v1/auth/passkey/options",
          "/v1/auth/passkey/options",
        ],
        "user": "user_1",
      }
    `)
  })

  /**
   * Returns the name of the error of a prepared `signIn` whose user closes the prompt, and the
   * requests of the page to Tempo ID. The page prepares the sign-in before `restores` sets the
   * session of a user whom Tempo ID's session already signed in.
   */
  async function restoring(
    restores: (options: {
      accounts: ReturnType<typeof create>
      /** Another instance on the store, such as another tab's. */
      other: ReturnType<typeof create>
    }) => Promise<unknown>,
  ) {
    const requests: string[] = []
    const store = Store.memory()
    const create = () =>
      Accounts.create({
        account: false,
        clientId: 'example-app',
        fetch: (input, init) => {
          const { pathname } = new URL(String(input))
          if (pathname !== '/oauth2/revoke')
            requests.push(`${init?.method ?? 'GET'} ${pathname}`)
          if (pathname === '/v1/auth/session')
            return Promise.resolve(Response.json({ user: { id: 'user_1' } }))
          if (pathname === '/v1/auth/passkey/options')
            return Promise.resolve(
              Response.json({
                options: Authentication.serializeOptions(
                  Authentication.getOptions({
                    challenge: '0x01',
                    rpId: 'example.com',
                  }),
                ),
              }),
            )
          if (pathname === '/v1/authorize')
            return Promise.resolve(
              Response.json({
                tokens: {
                  access_token: 'access-token',
                  expires_in: 3600,
                  id_token: `e30.${Base64.fromString(
                    JSON.stringify({
                      aud: 'example-app',
                      email: 'user@example.com',
                      exp: Math.floor(Date.now() / 1000) + 600,
                      iss: 'https://id.invalid',
                      sub: 'user_1',
                    }),
                    { pad: false, url: true },
                  )}.sig`,
                },
                type: 'tokens',
              }),
            )
          return Promise.resolve(new Response(null, { status: 200 }))
        },
        plugins: [
          passkey({
            getFn: () =>
              Promise.reject(
                Object.assign(new Error('The user closed the prompt.'), {
                  name: 'NotAllowedError',
                }),
              ),
          }),
        ],
        redirectUri: 'https://app.example.com/',
        store,
        url: 'https://id.invalid',
      })
    const accounts = create()

    const prepared = accounts.passkey.prepare({
      accessKey: false,
      available: true,
    })
    await expect
      .poll(() => requests.includes('POST /v1/auth/passkey/options'))
      .toBe(true)
    await restores({ accounts, other: create() })
    const { status } = accounts.session.status.get()
    const error = await prepared.signIn().catch((error: Error) => error.name)
    return { error, requests, status }
  }

  test("prepare keeps its options at signIn once `session.get` restores the browser's Tempo ID session after the request, so a returning user's click sends none", async () => {
    expect(
      await restoring(({ accounts }) =>
        accounts.session.get({ reauthorize: true }),
      ),
    ).toMatchInlineSnapshot(`
      {
        "error": "AbortError",
        "requests": [
          "POST /v1/auth/passkey/options",
          "GET /v1/auth/session",
          "POST /v1/authorize",
        ],
        "status": "signedIn",
      }
    `)
  })

  test('prepare requests new options at signIn once another instance on the store signs a user in after the request, such as another tab', async () => {
    expect(
      await restoring(async ({ accounts, other }) => {
        await other.authorize()
        await expect
          .poll(() => accounts.session.status.get().status)
          .toBe('signedIn')
      }),
    ).toMatchInlineSnapshot(`
      {
        "error": "AbortError",
        "requests": [
          "POST /v1/auth/passkey/options",
          "GET /v1/auth/session",
          "POST /v1/authorize",
          "POST /v1/auth/passkey/options",
        ],
        "status": "signedIn",
      }
    `)
  })

  test("prepare's signIn throws SupersededError, and sends no assertion, for a handle of the signed-in user that a signOut without everywhere in the same handler runs beside", async () => {
    const allows: unknown[] = []
    const paths: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input)
        paths.push(url.pathname)
        if (url.pathname !== '/v1/auth/passkey/options')
          return fetch(input, init)
        allows.push(
          (JSON.parse(String(init?.body)) as { allow?: unknown }).allow ?? null,
        )
        return Response.json({
          options: Authentication.serializeOptions(
            Authentication.getOptions({
              challenge: '0x01',
              rpId: 'example.com',
            }),
          ),
        })
      },
      plugins: [
        passkey({
          // The user confirms a passkey that the options offer, once the sign-out emptied the
          // session during the prompt.
          getFn: async () => {
            await expect
              .poll(() => accounts.session.status.get().status)
              .toBe('signedOut')
            return {
              authenticatorAttachment: 'platform',
              id: 'Y3JlZGVudGlhbC0x',
              rawId: new TextEncoder().encode('credential-1').buffer,
              response: {
                authenticatorData: new TextEncoder().encode('data').buffer,
                clientDataJSON: new TextEncoder().encode(
                  '{"type":"webauthn.get","challenge":"AQ"}',
                ).buffer,
                signature: new Uint8Array([
                  0x30,
                  0x44,
                  0x02,
                  0x20,
                  ...new Uint8Array(32).fill(0x11),
                  0x02,
                  0x20,
                  ...new Uint8Array(32).fill(0x22),
                ]).buffer,
              },
              type: 'public-key',
            } as never
          },
        }),
        committer(),
      ],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    await accounts.test.commit()
    // The options of the signed-in user name only that user's passkeys.
    const prepared = accounts.passkey.prepare({
      accessKey: false,
      available: true,
    })
    await expect.poll(() => allows.length).toBe(1)

    // Nothing answers the revocation, so the sign-out rejects once it emptied the session.
    const signingOut = accounts.signOut().catch((error: Error) => error.name)
    const error = await prepared.signIn().catch((error: Error) => error.name)
    await signingOut

    expect({
      allows,
      error,
      paths,
      session: await accounts.session.get(),
    }).toMatchInlineSnapshot(`
      {
        "allows": [
          null,
        ],
        "error": "Accounts.SupersededError",
        "paths": [
          "/v1/auth/passkey/options",
          "/oauth2/revoke",
        ],
        "session": undefined,
      }
    `)
  })

  test('register and signIn throw expiry_passed, and send no request, for an access key whose expiry in Unix seconds has passed', async () => {
    const paths: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        paths.push(
          new URL(input instanceof Request ? input.url : input).pathname,
        )
        return fetch(input, init)
      },
      plugins: [passkey()],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    // 3600 is a Unix time in 1970, not a lifetime in seconds.
    const errors = [
      await accounts.passkey
        .register({ accessKey: { expiry: 3600 } })
        .catch((error: unknown) => error),
      await accounts.passkey
        .signIn({ accessKey: { expiry: 3600 } })
        .catch((error: unknown) => error),
    ]

    expect(
      errors.map((error) => ({
        message: (error as Accounts.RequestError).message,
        reason: (error as Accounts.RequestError).reason,
        status: (error as Accounts.RequestError).status,
      })),
    ).toMatchInlineSnapshot(`
      [
        {
          "message": "Invalid \`expiry\`: Thu, 01 Jan 1970 01:00:00 GMT has passed. Use a future Unix time in seconds, or a duration, such as \`'1h'\`.",
          "reason": "expiry_passed",
          "status": 0,
        },
        {
          "message": "Invalid \`expiry\`: Thu, 01 Jan 1970 01:00:00 GMT has passed. Use a future Unix time in seconds, or a duration, such as \`'1h'\`.",
          "reason": "expiry_passed",
          "status": 0,
        },
      ]
    `)
    expect(paths).toMatchInlineSnapshot(`[]`)
  })

  test('signIn, prepare, and register request the access key on the chain that another instance on the same store selected, such as another tab, also at a call right after create', async () => {
    const requests: string[] = []
    const store = Store.memory()
    const create = () =>
      Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        fetch: (input, init) => {
          const { pathname } = new URL(
            input instanceof Request ? input.url : input,
          )
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            authorize?: { key_authorization?: { chainId?: string } }
            continue?: {
              authorize?: { key_authorization?: { chainId?: string } }
            }
          }
          const authorize = body.continue?.authorize ?? body.authorize
          requests.push(
            `${pathname} ${Number(authorize?.key_authorization?.chainId)}`,
          )
          return fetch(input, init)
        },
        plugins: [passkey()],
        store,
        url: 'http://127.0.0.1:9',
      })
    await create().switchChain({ chainId: 1337 })

    // Each call runs in a new instance before its first await, as a page that signs in at its mount.
    await create()
      .passkey.signIn({ accessKey: { expiry: '1h' } })
      .catch(() => undefined)
    await create()
      .passkey.prepare({ accessKey: { expiry: '1h' }, available: true })
      .signIn()
      .catch(() => undefined)
    await create()
      .passkey.register({
        accessKey: { expiry: '1h' },
        createFn: () => Promise.reject(new Error('Unexpected prompt.')),
      })
      .catch(() => undefined)

    expect(requests).toMatchInlineSnapshot(`
      [
        "/v1/auth/passkey/options 1337",
        "/v1/auth/passkey/options 1337",
        "/v1/auth/passkey/options 1337",
        "/v1/account/passkey/options 1337",
      ]
    `)
  })

  test("register names the stored session's `sid` in the options request, also at a call right after create, and for an expired session, also once a read moved it to renewal", async () => {
    const bodies: unknown[] = []
    const store = Store.memory()
    const token = (sid: string) =>
      [{ alg: 'none' }, { sid }]
        .map((part) => Buffer.from(JSON.stringify(part)).toString('base64url'))
        .concat('signature')
        .join('.')
    const create = () =>
      Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        fetch: (input, init) => {
          const { pathname } = new URL(
            input instanceof Request ? input.url : input,
          )
          if (pathname === '/v1/account/passkey/options')
            bodies.push(JSON.parse(String(init?.body)))
          return fetch(input, init)
        },
        plugins: [
          passkey(),
          // Commits a session, as the sign-in of another instance, such as another tab, does.
          Plugin.from({
            actions: (context) => ({
              commit: (options: { expiresAt: number; sid: string }) =>
                context.session.change().commit(
                  Session.from({
                    accessToken: token(options.sid),
                    expiresAt: options.expiresAt,
                    user: { email: 'user@example.com', id: 'user_1' },
                  }),
                ),
            }),
            id: 'test',
          }),
        ],
        store,
        url: 'http://127.0.0.1:9',
      })

    await create().test.commit({
      expiresAt: Date.now() + 60 * 60 * 1000,
      sid: 'session_1',
    })
    await create()
      .passkey.register()
      .catch(() => undefined)
    await create().test.commit({
      expiresAt: Date.now() - 1000,
      sid: 'session_2',
    })
    await create()
      .passkey.register()
      .catch(() => undefined)
    // A read of the session moves the expired session to renewal before the registration.
    const renewing = create()
    await renewing.session.get()
    await renewing.passkey.register().catch(() => undefined)

    expect(bodies).toMatchInlineSnapshot(`
      [
        {
          "chain": 42431,
          "session_id": "session_1",
        },
        {
          "chain": 42431,
          "session_id": "session_2",
        },
        {
          "chain": 42431,
          "session_id": "session_2",
        },
      ]
    `)
  })

  test('register without an access key checks the sign-out of another instance beside its read of the stored session', async () => {
    const memory = Store.memory()
    const reads: string[] = []
    const store = Store.from({
      ...memory,
      getItem(key) {
        reads.push(key.slice(key.lastIndexOf(':') + 1))
        return memory.getItem(key)
      },
    })
    const create = () =>
      Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        plugins: [passkey()],
        store,
        url: 'http://127.0.0.1:9',
      })
    await create().signOut()
    reads.length = 0

    const error = await create()
      .passkey.register()
      .catch((error: unknown) => error)

    expect((error as Accounts.RequestError).reason).toMatchInlineSnapshot(
      `"session_required"`,
    )
    expect(reads).toMatchInlineSnapshot(`
      [
        "chain",
        "//app.example.com",42431]",
        "signed-out",
        "logout",
      ]
    `)
  })

  test('register throws session_required, and sends no request, after the instance signs out, also in a new instance on the same store', async () => {
    const paths: string[] = []
    const store = Store.memory()
    const create = () =>
      Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        fetch: (input, init) => {
          paths.push(
            new URL(input instanceof Request ? input.url : input).pathname,
          )
          return fetch(input, init)
        },
        plugins: [passkey()],
        store,
        url: 'http://127.0.0.1:9',
      })
    const accounts = create()
    await accounts.signOut()

    // The sign-out keeps the browser's Tempo ID session, which would receive the passkey.
    const errors = [
      await accounts.passkey.register().catch((error: unknown) => error),
      await accounts.passkey
        .register({ accessKey: { expiry: '1h' } })
        .catch((error: unknown) => error),
      await create()
        .passkey.register()
        .catch((error: unknown) => error),
    ]

    expect(
      errors.map((error) => ({
        message: (error as Accounts.RequestError).message,
        reason: (error as Accounts.RequestError).reason,
        status: (error as Accounts.RequestError).status,
      })),
    ).toMatchInlineSnapshot(`
      [
        {
          "message": "The user signed out of the app, so the passkey would belong to the user who signed out. Sign in before the registration.",
          "reason": "session_required",
          "status": 0,
        },
        {
          "message": "The user signed out of the app, so the passkey would belong to the user who signed out. Sign in before the registration.",
          "reason": "session_required",
          "status": 0,
        },
        {
          "message": "The user signed out of the app, so the passkey would belong to the user who signed out. Sign in before the registration.",
          "reason": "session_required",
          "status": 0,
        },
      ]
    `)
    expect(paths).toMatchInlineSnapshot(`[]`)
  })

  test("register sends its request once another instance on the same store signs in after this instance's sign-out, and throws session_required while this instance's next sign-out ends that session", async () => {
    const paths: string[] = []
    const store = Store.memory()
    const signIns: string[] = []
    const create = (label: string) =>
      Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        fetch: (input, init) => {
          paths.push(
            new URL(input instanceof Request ? input.url : input).pathname,
          )
          return fetch(input, init)
        },
        plugins: [
          passkey(),
          // Commits a session, as the sign-in of another instance, such as another tab, does.
          Plugin.from({
            hooks: {
              afterSignIn: () => {
                signIns.push(label)
              },
            },
            actions: (context) => ({
              // Reads the mark under the lock, as a plugin that holds it does.
              locked: () =>
                context.session.exclusive(() => context.session.signedOut()),
              commit: () =>
                context.session.change().commit(
                  Session.from({
                    accessToken: 'access-token',
                    expiresAt: Date.now() + 60 * 60 * 1000,
                    user: { email: 'user@example.com', id: 'user_1' },
                  }),
                ),
            }),
            id: 'test',
          }),
        ],
        store,
        url: 'http://127.0.0.1:9',
      })
    const accounts = create('accounts')
    const other = create('other')
    await accounts.signOut()
    await other.test.commit()

    // The sign-out ends the session of the other instance's sign-in, which the store holds.
    const signingOut = accounts.signOut()
    const [during, locked] = await Promise.all([
      accounts.passkey
        .register()
        .catch((error: unknown) => (error as Accounts.RequestError).reason),
      accounts.test.locked(),
    ])
    await signingOut
    await other.test.commit()
    // Two overlapping registrations adopt the stored session once.
    const [after] = await Promise.all(
      [accounts.passkey.register(), accounts.passkey.register()].map(
        (registration) =>
          registration.catch(
            (error: unknown) => (error as Accounts.RequestError).message,
          ),
      ),
    )

    await expect.poll(() => signIns.length).toBe(3)
    expect({ after, during, locked, paths, signIns }).toMatchInlineSnapshot(`
      {
        "after": "The registration received no response, such as offline or on a page of no first-party app, which receives no CORS grant. Check the connection, and register the passkey again on a page of a first-party app.",
        "during": "session_required",
        "locked": true,
        "paths": [
          "/v1/account/passkey/options",
          "/v1/account/passkey/options",
        ],
        "signIns": [
          "other",
          "other",
          "accounts",
        ],
      }
    `)
  })

  test("register throws session_required, and sends no request, when this instance signs out during its read of another instance's sign-in", async () => {
    const paths: string[] = []
    const store = Store.memory()
    const create = () =>
      Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        fetch: (input, init) => {
          paths.push(
            new URL(input instanceof Request ? input.url : input).pathname,
          )
          return fetch(input, init)
        },
        plugins: [
          passkey(),
          // Commits a session, as the sign-in of another instance, such as another tab, does.
          Plugin.from({
            actions: (context) => ({
              commit: () =>
                context.session.change().commit(
                  Session.from({
                    accessToken: 'access-token',
                    expiresAt: Date.now() + 60 * 60 * 1000,
                    user: { email: 'user@example.com', id: 'user_1' },
                  }),
                ),
            }),
            id: 'test',
          }),
        ],
        store,
        url: 'http://127.0.0.1:9',
      })
    const accounts = create()
    const other = create()
    await accounts.signOut()
    await other.test.commit()

    // The sign-out starts after the registration's read of the store, and before the read settles.
    const registration = accounts.passkey
      .register()
      .catch((error: unknown) => (error as Accounts.RequestError).reason)
    await accounts.signOut()
    const during = await registration
    const after = await accounts.passkey
      .register()
      .catch((error: unknown) => (error as Accounts.RequestError).reason)

    expect({
      after,
      during,
      paths,
      session: (await accounts.session.get())?.user?.id,
    }).toMatchInlineSnapshot(`
      {
        "after": "session_required",
        "during": "session_required",
        "paths": [],
        "session": undefined,
      }
    `)
  })

  test("register throws session_required, and sends no request, while another instance's sign-out of its later sign-in runs", async () => {
    const paths: string[] = []
    const store = Store.memory()
    const create = (store: Store.Store) =>
      Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        fetch: (input, init) => {
          paths.push(
            new URL(input instanceof Request ? input.url : input).pathname,
          )
          return fetch(input, init)
        },
        plugins: [
          passkey(),
          // Commits a session, as the sign-in of another instance, such as another tab, does.
          Plugin.from({
            actions: (context) => ({
              commit: () =>
                context.session.change().commit(
                  Session.from({
                    accessToken: 'access-token',
                    expiresAt: Date.now() + 60 * 60 * 1000,
                    refreshToken: 'refresh-token',
                    user: { email: 'user@example.com', id: 'user_1' },
                  }),
                ),
            }),
            id: 'test',
          }),
        ],
        store,
        url: 'http://127.0.0.1:9',
      })
    const accounts = create(store)
    // Another process on the same entries, whose messages never reach this one.
    const other = create(
      Store.from({
        getItem: (key) => store.getItem(key),
        removeItem: (key) => store.removeItem(key),
        setItem: (key, value, options) => store.setItem(key, value, options),
      }),
    )
    await accounts.signOut()
    await other.test.commit()

    // The other sign-out stores its mark at once, and empties the session after its revocation,
    // which receives no response.
    const signingOut = other.signOut().catch(() => undefined)
    const error = await accounts.passkey
      .register()
      .catch((error: unknown) => (error as Accounts.RequestError).reason)
    await signingOut

    expect({
      error,
      paths,
      session: (await accounts.session.get())?.user?.id,
    }).toMatchInlineSnapshot(`
      {
        "error": "session_required",
        "paths": [
          "/oauth2/revoke",
        ],
        "session": undefined,
      }
    `)
  })

  test('register throws session_required, and sends no request, in an instance that holds the session once another process on the store signs out', async () => {
    const paths: string[] = []
    const store = Store.memory()
    const create = (store: Store.Store) =>
      Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        fetch: (input, init) => {
          paths.push(
            new URL(input instanceof Request ? input.url : input).pathname,
          )
          return fetch(input, init)
        },
        plugins: [
          passkey(),
          // Commits a session, as a sign-in does.
          Plugin.from({
            actions: (context) => ({
              commit: () =>
                context.session.change().commit(
                  Session.from({
                    accessToken: 'access-token',
                    expiresAt: Date.now() + 60 * 60 * 1000,
                    refreshToken: 'refresh-token',
                    user: { email: 'user@example.com', id: 'user_1' },
                  }),
                ),
            }),
            id: 'test',
          }),
        ],
        store,
        url: 'http://127.0.0.1:9',
      })
    const accounts = create(store)
    // Another process on the same entries, such as a replica on one `Store.postgres` table, whose
    // messages never reach this one.
    const other = create(
      Store.from({
        getItem: (key) => store.getItem(key),
        removeItem: (key) => store.removeItem(key),
        setItem: (key, value, options) => store.setItem(key, value, options),
      }),
    )
    await other.test.commit()
    // This process reads the stored session, then the other process signs it out. Its revocation
    // receives no response, and the sign-out stores its mark.
    const held = (await accounts.session.get())?.user?.id
    await other.signOut().catch(() => undefined)
    paths.length = 0

    const error = await accounts.passkey
      .register()
      .catch((error: unknown) => (error as Accounts.RequestError).reason)

    expect({ error, held, paths }).toMatchInlineSnapshot(`
      {
        "error": "session_required",
        "held": "user_1",
        "paths": [],
      }
    `)
  })

  test("register throws session_required, and sends no request, while another instance's sign-out with everywhere of its later sign-in runs", async () => {
    const paths: string[] = []
    const store = Store.memory()
    const create = (store: Store.Store) =>
      Accounts.create({
        chain: 42431,
        clientId: 'client_test',
        fetch: (input, init) => {
          paths.push(
            new URL(input instanceof Request ? input.url : input).pathname,
          )
          return fetch(input, init)
        },
        plugins: [
          passkey(),
          // Commits a session, as the sign-in of another instance, such as another tab, does.
          Plugin.from({
            actions: (context) => ({
              commit: () =>
                context.session.change().commit(
                  Session.from({
                    accessToken: 'access-token',
                    expiresAt: Date.now() + 60 * 60 * 1000,
                    refreshToken: 'refresh-token',
                    user: { email: 'user@example.com', id: 'user_1' },
                  }),
                ),
            }),
            id: 'test',
          }),
        ],
        store,
        url: 'http://127.0.0.1:9',
      })
    const accounts = create(store)
    // Another process on the same entries, whose messages never reach this one.
    const other = create(
      Store.from({
        getItem: (key) => store.getItem(key),
        removeItem: (key) => store.removeItem(key),
        setItem: (key, value, options) => store.setItem(key, value, options),
      }),
    )
    await accounts.signOut()
    await other.test.commit()

    // The other sign-out stores its logout's mark at once, and empties the session after its
    // logout, which receives no response.
    const signingOut = other
      .signOut({ everywhere: true })
      .catch(() => undefined)
    const error = await accounts.passkey
      .register()
      .catch((error: unknown) => (error as Accounts.RequestError).reason)
    await signingOut

    expect({
      error,
      paths,
      session: (await accounts.session.get())?.user?.id,
    }).toMatchInlineSnapshot(`
      {
        "error": "session_required",
        "paths": [
          "/oauth2/revoke",
          "/v1/auth/logout",
        ],
        "session": undefined,
      }
    `)
  })

  test('signIn throws Store.InvalidFileError, and sends no request, for a file that holds no valid JSON', async () => {
    const paths: string[] = []
    const directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'accounts-'))
    const file = Path.join(directory, 'session.json')
    Fs.writeFileSync(file, '{"tempo-id:session', { mode: 0o600 })
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        paths.push(
          new URL(input instanceof Request ? input.url : input).pathname,
        )
        return fetch(input, init)
      },
      plugins: [passkey()],
      store: Store.file(file),
      url: 'http://127.0.0.1:9',
    })

    try {
      // Nothing listens at the URL, so an options request would reject with `Accounts.RequestError`.
      const error = await accounts.passkey
        .signIn({ accessKey: false })
        .catch((error: unknown) =>
          String(error).replace(directory, '<directory>'),
        )

      expect({ error, paths }).toMatchInlineSnapshot(`
        {
          "error": "Store.InvalidFileError: Invalid file: <directory>/session.json holds no valid JSON. Remove the file, and sign in again.",
          "paths": [],
        }
      `)
    } finally {
      Fs.rmSync(directory, { force: true, recursive: true })
    }
  })

  test("prepare's signIn throws Store.InvalidFileError, and sends no request after the prepare, for a file that holds no valid JSON", async () => {
    const paths: string[] = []
    const directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'accounts-'))
    const file = Path.join(directory, 'session.json')
    Fs.writeFileSync(file, '{"tempo-id:session', { mode: 0o600 })
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        paths.push(
          new URL(input instanceof Request ? input.url : input).pathname,
        )
        return fetch(input, init)
      },
      plugins: [passkey()],
      store: Store.file(file),
      url: 'http://127.0.0.1:9',
    })

    try {
      const prepared = accounts.passkey.prepare({
        accessKey: false,
        available: true,
      })
      await prepared.available
      const before = paths.length
      // Nothing listens at the URL, so the sign-in would reject with `Accounts.RequestError`.
      const error = await prepared
        .signIn()
        .catch((error: unknown) =>
          String(error).replace(directory, '<directory>'),
        )
      paths.splice(0, before)

      expect({ error, paths }).toMatchInlineSnapshot(`
        {
          "error": "Store.InvalidFileError: Invalid file: <directory>/session.json holds no valid JSON. Remove the file, and sign in again.",
          "paths": [],
        }
      `)
    } finally {
      Fs.rmSync(directory, { force: true, recursive: true })
    }
  })

  test('register with accessKey throws Store.InvalidFileError, and sends no request, for a file that holds no valid JSON', async () => {
    const paths: string[] = []
    const directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'accounts-'))
    const file = Path.join(directory, 'session.json')
    Fs.writeFileSync(file, '{"tempo-id:session', { mode: 0o600 })
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        paths.push(
          new URL(input instanceof Request ? input.url : input).pathname,
        )
        return fetch(input, init)
      },
      plugins: [passkey()],
      store: Store.file(file),
      url: 'http://127.0.0.1:9',
    })

    try {
      // Nothing listens at the URL, so the registration would reject with `Accounts.RequestError`.
      const error = await accounts.passkey
        .register({
          accessKey: {
            expiry: '7d',
            limits: [{ limit: '100', token: 'ousd' }],
          },
        })
        .catch((error: unknown) =>
          String(error).replace(directory, '<directory>'),
        )

      expect({ error, paths }).toMatchInlineSnapshot(`
        {
          "error": "Store.InvalidFileError: Invalid file: <directory>/session.json holds no valid JSON. Remove the file, and sign in again.",
          "paths": [],
        }
      `)
    } finally {
      Fs.rmSync(directory, { force: true, recursive: true })
    }
  })

  test("signIn, prepare's signIn and register with accessKey keep the session, throw the store's error, and send no request, for a file that the process cannot read", async () => {
    const paths: string[] = []
    const directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'accounts-'))
    const file = Path.join(directory, 'session.json')
    const kept = Path.join(directory, 'kept.json')
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        paths.push(
          new URL(input instanceof Request ? input.url : input).pathname,
        )
        return fetch(input, init)
      },
      plugins: [passkey(), committer()],
      store: Store.file(file),
      url: 'http://127.0.0.1:9',
    })

    try {
      await accounts.test.commit()
      // A directory takes the file's place, so each read fails, also for a process that runs as root,
      // which file permissions do not stop.
      Fs.renameSync(file, kept)
      Fs.mkdirSync(file)
      const name = (error: unknown) => (error as NodeJS.ErrnoException).code
      const signIn = await accounts.passkey
        .signIn({ accessKey: false })
        .catch(name)
      // The direct sign-in sent nothing, before the prepare's own requests start.
      const signInPaths = [...paths]
      const prepared = accounts.passkey.prepare({
        accessKey: false,
        available: true,
      })
      await expect
        .poll(() => paths.includes('/v1/auth/passkey/options'))
        .toBe(true)
      const before = paths.length
      const preparedSignIn = await prepared.signIn().catch(name)
      const register = await accounts.passkey
        .register({ accessKey: { expiry: '1h' }, name: 'User' })
        .catch(name)
      paths.splice(0, before)
      Fs.rmdirSync(file)
      Fs.renameSync(kept, file)
      const session = await accounts.session.get()

      expect({
        paths,
        preparedSignIn,
        register,
        session: session?.refreshToken,
        signIn,
        signInPaths,
      }).toMatchInlineSnapshot(`
        {
          "paths": [],
          "preparedSignIn": "EISDIR",
          "register": "EISDIR",
          "session": "refresh-token",
          "signIn": "EISDIR",
          "signInPaths": [],
        }
      `)
    } finally {
      Fs.rmSync(directory, { force: true, recursive: true })
    }
  })

  test("prepare's signIn requests the chain that a file selects once it holds valid JSON again, after the prepare's read failed", async () => {
    const chains: number[] = []
    const directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'accounts-'))
    const file = Path.join(directory, 'session.json')
    Fs.writeFileSync(file, '{"tempo-id:session', { mode: 0o600 })
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        const path = new URL(input instanceof Request ? input.url : input)
          .pathname
        if (
          path === '/v1/auth/passkey/options' &&
          typeof init?.body === 'string'
        ) {
          const body = JSON.parse(init.body) as {
            continue?: {
              authorize?: { key_authorization?: { chainId?: string } }
            }
          }
          chains.push(
            Number(body.continue?.authorize?.key_authorization?.chainId),
          )
        }
        return fetch(input, init)
      },
      plugins: [passkey()],
      store: Store.file(file),
      url: 'http://127.0.0.1:9',
    })

    try {
      const prepared = accounts.passkey.prepare({
        accessKey: { expiry: '1h' },
        available: true,
      })
      await expect.poll(() => chains.length).toBe(1)
      // The damaged file is removed, and another process on the file selects chain 1337.
      Fs.rmSync(file)
      const other = Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        plugins: [passkey()],
        store: Store.file(file),
        url: 'http://127.0.0.1:9',
      })
      await other.switchChain({ chainId: 1337 })
      await prepared.signIn().catch(() => undefined)

      expect({
        chainId: accounts.config.chainId,
        chains,
      }).toMatchInlineSnapshot(`
        {
          "chainId": 1337,
          "chains": [
            42431,
            1337,
            1337,
          ],
        }
      `)
    } finally {
      Fs.rmSync(directory, { force: true, recursive: true })
    }
  })

  test('register throws session_required, and sends no request, after a sign-out when the store refuses each read', async () => {
    const paths: string[] = []
    const path = Path.join(
      Fs.mkdtempSync(Path.join(Os.tmpdir(), 'accounts-')),
      'session.json',
    )
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        paths.push(
          new URL(input instanceof Request ? input.url : input).pathname,
        )
        return fetch(input, init)
      },
      plugins: [passkey()],
      store: Store.file(path),
      url: 'http://127.0.0.1:9',
    })
    await accounts.signOut()
    // Another process damages the file, so each read throws `Store.InvalidFileError`.
    Fs.writeFileSync(path, '{')

    const error = await accounts.passkey
      .register()
      .catch((error: unknown) => (error as Accounts.RequestError).reason)

    expect({ error, paths }).toMatchInlineSnapshot(`
      {
        "error": "session_required",
        "paths": [],
      }
    `)
  })

  test('register throws session_required, and sends no request, after a signOut with everywhere whose logout fails', async () => {
    const paths: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'client_test',
      fetch: (input, init) => {
        paths.push(
          new URL(input instanceof Request ? input.url : input).pathname,
        )
        return fetch(input, init)
      },
      plugins: [passkey()],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    // The logout receives no response, so the browser's Tempo ID session can still live.
    const signOut = await accounts
      .signOut({ everywhere: true })
      .catch((error: unknown) => (error as Accounts.RequestError).status)
    const error = await accounts.passkey
      .register()
      .catch((error: unknown) => (error as Accounts.RequestError).reason)

    expect({ error, paths, signOut }).toMatchInlineSnapshot(`
      {
        "error": "session_required",
        "paths": [
          "/v1/auth/logout",
        ],
        "signOut": 0,
      }
    `)
  })

  test("register runs the plugin's createFn for the creation ceremony, where the call names none", async () => {
    const ceremonies: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      plugins: [
        passkey({
          createFn: () => {
            ceremonies.push('create')
            return Promise.reject(
              new DOMException(
                'The user closed the prompt.',
                'NotAllowedError',
              ),
            )
          },
        }),
      ],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    // A sign-in's registration options save the options request, so the creation runs first.
    const registration = {
      expiresAt: Date.now() + 60_000,
      options: {
        publicKey: {
          challenge: `0x${'00'.repeat(16)}` as const,
          pubKeyCredParams: [{ alg: -7, type: 'public-key' as const }],
          rp: { id: 'app.example.com', name: 'Tempo' },
          user: { displayName: 'user', id: 'AAAA', name: 'user' },
        },
      },
    }

    const error = await accounts.passkey
      .register({ registration })
      .catch((error: unknown) => error)

    expect(ceremonies).toMatchInlineSnapshot(`
      [
        "create",
      ]
    `)
    expect((error as Error).name).toMatchInlineSnapshot(`"AbortError"`)
  })

  test("register requests its own options, with no prompt before them, in place of the options of a sign-in whose user is not the session's, such as after another tab signed another user in", async () => {
    const calls: string[] = []
    const shared = Store.memory()
    const create = (store = shared) =>
      Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        fetch: (input, init) => {
          calls.push(
            new URL(input instanceof Request ? input.url : input).pathname,
          )
          return fetch(input, init)
        },
        plugins: [
          passkey({
            createFn: () => {
              calls.push('create')
              return Promise.reject(
                new DOMException(
                  'The user closed the prompt.',
                  'NotAllowedError',
                ),
              )
            },
          }),
          // Commits a session, as the sign-in of another instance, such as another tab, does.
          Plugin.from({
            actions: (context) => ({
              commit: (id: string) =>
                context.session.change().commit(
                  Session.from({
                    accessToken: `access-token-${id}`,
                    expiresAt: Date.now() + 60 * 60 * 1000,
                    user: { email: `${id}@example.com`, id },
                  }),
                ),
            }),
            id: 'test',
          }),
        ],
        store,
        url: 'http://127.0.0.1:9',
      })
    // The options that `email.signIn` returned for the first user.
    const registration = {
      expiresAt: Date.now() + 60_000,
      options: {
        publicKey: {
          challenge: `0x${'00'.repeat(16)}` as const,
          pubKeyCredParams: [{ alg: -7, type: 'public-key' as const }],
          rp: { id: 'app.example.com', name: 'Tempo' },
          user: { displayName: 'user', id: 'AAAA', name: 'user' },
        },
      },
      userId: 'user_1',
    }
    const run = async (accounts: ReturnType<typeof create>) => {
      calls.length = 0
      await accounts.passkey.register({ registration }).catch(() => undefined)
      return [...calls]
    }

    const accounts = create()
    await accounts.test.commit('user_1')
    const own = await run(accounts)
    // The same user's later sign-in keeps the options.
    await create().test.commit('user_1')
    const again = await run(accounts)
    await create().test.commit('user_2')
    const other = await run(create())
    const none = await run(create(Store.memory()))

    expect({ again, none, other, own }).toMatchInlineSnapshot(`
      {
        "again": [
          "create",
        ],
        "none": [
          "/v1/account/passkey/options",
        ],
        "other": [
          "/v1/account/passkey/options",
        ],
        "own": [
          "create",
        ],
      }
    `)
  })

  test('signIn, prepare, available, and register settle when a request receives no response, or no body, within 25 seconds', async () => {
    const encode = (value: string) =>
      new TextEncoder().encode(value).buffer as ArrayBuffer
    const { publicKey } = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify'],
    )
    const spki = await crypto.subtle.exportKey('spki', publicKey)
    const credential = {
      authenticatorAttachment: 'platform',
      id: 'Y3JlZGVudGlhbC0x',
      rawId: encode('credential-1'),
      type: 'public-key',
    }
    const options = Authentication.serializeOptions(
      Authentication.getOptions({ challenge: '0x01', rpId: 'example.com' }),
    )
    const registration = {
      options: Registration.serializeOptions(
        Registration.getOptions({
          challenge: '0x02',
          name: 'user@example.com',
          rp: { id: 'example.com', name: 'Example' },
        }),
      ),
      proof: { options },
    }
    // Answers each request except those to the path of the `stall` header, which stay open, before
    // their headers or during their body.
    const server = Http.createServer((request, response) => {
      request.resume()
      const { pathname } = new URL(request.url!, 'http://localhost')
      const [stalled, part] = String(request.headers['x-stall']).split(' ')
      if (pathname === stalled) {
        if (part !== 'body') return
        response.writeHead(200, {
          'content-type': 'application/json',
          // As Tempo ID marks a verification that started its session.
          ...(pathname === '/v1/auth/passkey/verify'
            ? { 'tempo-id-signed-in': 'true' }
            : undefined),
        })
        response.write('{"options":')
        return
      }
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify(
          pathname === '/v1/account/passkey/options'
            ? registration
            : { options, passkeys: true },
        ),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(() => {
      server.closeAllConnections()
      server.close()
    })
    const { port } = server.address() as { port: number }
    const start = (stall: string) =>
      Accounts.create({
        chain: 1337,
        clientId: 'https://app.example.com',
        fetch: (input, init) => {
          // A transport that ignores the abort once the headers arrived, such as Expo's on iOS, and
          // whose body never ends.
          if (
            stall === 'abort dropped' &&
            new URL(String(input)).pathname === '/v1/auth/passkey/options'
          )
            return Promise.resolve(
              new Response(
                new ReadableStream({
                  start: (controller) =>
                    controller.enqueue(new TextEncoder().encode('{"options":')),
                }),
                { headers: { 'content-type': 'application/json' } },
              ),
            )
          return fetch(input, {
            ...init,
            headers: {
              ...(init?.headers as Record<string, string>),
              'x-stall': stall,
            },
          })
        },
        plugins: [
          passkey({
            createFn: () =>
              Promise.resolve({
                ...credential,
                response: {
                  attestationObject: encode('attestation'),
                  authenticatorData: encode('data'),
                  clientDataJSON: encode('{"type":"webauthn.create"}'),
                  getPublicKey: () => spki,
                },
              } as never),
            getFn: () =>
              Promise.resolve({
                ...credential,
                response: {
                  authenticatorData: encode('data'),
                  clientDataJSON: encode(
                    '{"type":"webauthn.get","challenge":"AQ"}',
                  ),
                  signature: new Uint8Array([
                    0x30,
                    0x44,
                    0x02,
                    0x20,
                    ...new Uint8Array(32).fill(0x11),
                    0x02,
                    0x20,
                    ...new Uint8Array(32).fill(0x22),
                  ]).buffer,
                },
              } as never),
          }),
        ],
        store: Store.memory(),
        url: `http://127.0.0.1:${port}`,
      })
    const { signal } = new AbortController()
    const signInOptions = '/v1/auth/passkey/options'
    const calls = {
      available: start('/v1/realms').passkey.available(),
      'available, body': start('/v1/realms body').passkey.available(),
      // The handle then requests the options, and the server's verification holds no result.
      'prepare, realms': start('/v1/realms')
        .passkey.prepare({ accessKey: false })
        .signIn(),
      'register, options': start(
        '/v1/account/passkey/options',
      ).passkey.register(),
      'register, verify': start(
        '/v1/account/passkey/verify',
      ).passkey.register(),
      'signIn, options': start(signInOptions).passkey.signIn({
        accessKey: false,
      }),
      'signIn, options body': start(`${signInOptions} body`).passkey.signIn({
        accessKey: false,
      }),
      'signIn, options body, abort dropped': start(
        'abort dropped',
      ).passkey.signIn({ accessKey: false }),
      'signIn, options body, signal': start(
        `${signInOptions} body`,
      ).passkey.signIn({ accessKey: false, signal }),
      'signIn, options, signal': start(signInOptions).passkey.signIn({
        accessKey: false,
        signal,
      }),
      'signIn, verify': start('/v1/auth/passkey/verify').passkey.signIn({
        accessKey: false,
      }),
      'signIn, verify body': start(
        '/v1/auth/passkey/verify body',
      ).passkey.signIn({ accessKey: false }),
    }
    const settled: Record<string, unknown> = {}
    for (const [name, call] of Object.entries(calls))
      void (call as Promise<unknown>).then(
        (value) => {
          settled[name] = value
        },
        (error: Accounts.RequestError) => {
          settled[name] = [
            error.code,
            error.status,
            error.message,
            ...(error.signedIn ? ['signedIn'] : []),
          ]
        },
      )

    await expect
      .poll(() => Object.keys(settled).toSorted(), { timeout: 30_000 })
      .toEqual(Object.keys(calls))
    expect(settled).toMatchInlineSnapshot(`
      {
        "available": false,
        "available, body": false,
        "prepare, realms": [
          "server_error",
          200,
          "Invalid response: the sign-in response holds no result or no user. Check the instance's \`url\`, then sign in again.",
        ],
        "register, options": [
          "server_error",
          0,
          "The registration received no response, such as offline or on a page of no first-party app, which receives no CORS grant. Check the connection, and register the passkey again on a page of a first-party app.",
        ],
        "register, verify": [
          "server_error",
          0,
          "The registration received no response, and the passkey can be registered. Check the connection, then sign in with the passkey or register it again.",
        ],
        "signIn, options": [
          "server_error",
          0,
          "The sign-in received no response, such as offline or on a page of no first-party app, which receives no CORS grant. Check the connection, or sign in through a redirect.",
        ],
        "signIn, options body": [
          "server_error",
          0,
          "The response ended before its body arrived. Check the connection, then retry the request.",
        ],
        "signIn, options body, abort dropped": [
          "server_error",
          0,
          "The response ended before its body arrived. Check the connection, then retry the request.",
        ],
        "signIn, options body, signal": [
          "server_error",
          0,
          "The response ended before its body arrived. Check the connection, then retry the request.",
        ],
        "signIn, options, signal": [
          "server_error",
          0,
          "The sign-in received no response, such as offline or on a page of no first-party app, which receives no CORS grant. Check the connection, or sign in through a redirect.",
        ],
        "signIn, verify": [
          "server_error",
          0,
          "The sign-in received no response. Check the connection, and sign in again.",
        ],
        "signIn, verify body": [
          "server_error",
          0,
          "The response ended before its body arrived. Check the connection, then retry the request.",
          "signedIn",
        ],
      }
    `)
  }, 40_000)

  test('register throws RequestError with status 0 when the request receives no response', async () => {
    const accounts = create()

    const error = await accounts.passkey
      .register()
      .catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(
      `[Accounts.RequestError: The registration received no response, such as offline or on a page of no first-party app, which receives no CORS grant. Check the connection, and register the passkey again on a page of a first-party app.]`,
    )
    expect((error as Accounts.RequestError).status).toMatchInlineSnapshot(`0`)
  })

  test('signIn, prepare, and register name a page of no first-party app in the error of an options request without a response, since the browser reads a refused CORS preflight as no response', async () => {
    const accounts = create()

    const errors = await Promise.all(
      [
        accounts.passkey.signIn({ accessKey: false }),
        accounts.passkey.prepare({ accessKey: false }).signIn(),
        accounts.passkey.register(),
      ].map((call) =>
        call.then(
          () => undefined,
          (error: unknown) => error as Accounts.RequestError,
        ),
      ),
    )

    expect(errors.map((error) => [error?.status, error?.message]))
      .toMatchInlineSnapshot(`
        [
          [
            0,
            "The sign-in received no response, such as offline or on a page of no first-party app, which receives no CORS grant. Check the connection, or sign in through a redirect.",
          ],
          [
            0,
            "The sign-in received no response, such as offline or on a page of no first-party app, which receives no CORS grant. Check the connection, or sign in through a redirect.",
          ],
          [
            0,
            "The registration received no response, such as offline or on a page of no first-party app, which receives no CORS grant. Check the connection, and register the passkey again on a page of a first-party app.",
          ],
        ]
      `)
  })

  test('throws invalid_public_key, which quotes no part of the value, for a private key passed as `accessKey.publicKey` to `passkey.signIn` and `passkey.register`', async () => {
    const accounts = create()
    const privateKey = Secp256k1.randomPrivateKey()
    const accessKey = { expiry: 3600, publicKey: privateKey }

    const errors = await Promise.all([
      accounts.passkey.signIn({ accessKey }).then(
        () => undefined,
        (error: Accounts.RequestError) => error,
      ),
      accounts.passkey.register({ accessKey }).then(
        () => undefined,
        (error: Accounts.RequestError) => error,
      ),
    ])

    expect(
      errors.map((error) => ({
        cause: error?.cause,
        field: error?.field,
        leaks: `${error?.message} ${error?.stack}`.includes(
          privateKey.slice(2),
        ),
        message: error?.message,
        name: error?.name,
        reason: error?.reason,
      })),
    ).toMatchInlineSnapshot(`
      [
        {
          "cause": undefined,
          "field": "accessKey.publicKey",
          "leaks": false,
          "message": "Invalid public key: \`accessKey.publicKey\` holds no uncompressed public key, such as a private key in its place. Pass the public key of the access key.",
          "name": "Accounts.RequestError",
          "reason": "invalid_public_key",
        },
        {
          "cause": undefined,
          "field": "accessKey.publicKey",
          "leaks": false,
          "message": "Invalid public key: \`accessKey.publicKey\` holds no uncompressed public key, such as a private key in its place. Pass the public key of the access key.",
          "name": "Accounts.RequestError",
          "reason": "invalid_public_key",
        },
      ]
    `)
  })

  test('throws invalid_public_key for an `accessKey.publicKey` of a public key length with an invalid prefix, compressed, or off the curve of its `type`', async () => {
    const accounts = create()
    const p256 = PublicKey.toHex(
      P256.getPublicKey({ privateKey: P256.randomPrivateKey() }),
    )
    const accessKeys = [
      { expiry: 3600, publicKey: `0x05${'ab'.repeat(64)}` as const },
      { expiry: 3600, publicKey: `0x04${'ab'.repeat(64)}` as const },
      { expiry: 3600, publicKey: p256 },
      // A private key behind a compressed prefix, whose value is a valid x coordinate.
      {
        expiry: 3600,
        publicKey:
          '0x0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798' as const,
      },
    ]

    const errors = await Promise.all(
      accessKeys.map((accessKey) =>
        accounts.passkey.signIn({ accessKey }).then(
          () => undefined,
          (error: Accounts.RequestError) => error,
        ),
      ),
    )

    expect(errors.map((error) => error?.reason)).toMatchInlineSnapshot(`
      [
        "invalid_public_key",
        "invalid_public_key",
        "invalid_public_key",
        "invalid_public_key",
      ]
    `)
  })

  test('prepare requests new options on the switched chain at signIn after switchChain, also with select: true', async () => {
    const requests: { allow: unknown; chainId: number }[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        const path = new URL(input instanceof Request ? input.url : input)
          .pathname
        if (
          path === '/v1/auth/passkey/options' &&
          typeof init?.body === 'string'
        ) {
          const body = JSON.parse(init.body) as {
            allow?: unknown
            continue?: {
              authorize?: { key_authorization?: { chainId?: string } }
            }
          }
          requests.push({
            allow: body.allow ?? null,
            chainId: Number(
              body.continue?.authorize?.key_authorization?.chainId,
            ),
          })
        }
        return fetch(input, init)
      },
      plugins: [passkey()],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    const prepared = accounts.passkey.prepare({
      accessKey: { expiry: '1h' },
      available: true,
    })
    await expect.poll(() => requests.length).toBe(1)
    const beforeFirst = requests.length
    await accounts.switchChain({ chainId: 1337 })
    await prepared.signIn().catch(() => undefined)
    const afterFirst = requests.slice(beforeFirst)

    const fixed = accounts.passkey.prepare({
      accessKey: { expiry: '1h' },
      available: true,
      select: true,
    })
    await expect
      .poll(() => requests.length)
      .toBeGreaterThan(beforeFirst + afterFirst.length)
    const beforeFixed = requests.length
    await accounts.switchChain({ chainId: 42431 })
    await fixed.signIn().catch(() => undefined)
    const afterFixed = requests.slice(beforeFixed)

    expect({
      afterFirst: [...new Set(afterFirst.map((r) => JSON.stringify(r)))].map(
        (s) => JSON.parse(s),
      ),
      afterFixed: [...new Set(afterFixed.map((r) => JSON.stringify(r)))].map(
        (s) => JSON.parse(s),
      ),
      initial: requests[0],
      initialFixed: requests[beforeFixed - 1],
    }).toMatchInlineSnapshot(`
      {
        "afterFirst": [
          {
            "allow": null,
            "chainId": 1337,
          },
        ],
        "afterFixed": [
          {
            "allow": {
              "type": "all",
            },
            "chainId": 42431,
          },
        ],
        "initial": {
          "allow": null,
          "chainId": 42431,
        },
        "initialFixed": {
          "allow": {
            "type": "all",
          },
          "chainId": 1337,
        },
      }
    `)
  })

  test('prepare binds a refreshed signIn to the chain at its start when switchChain runs before available resolves', async () => {
    const chains: number[] = []
    let releaseRealms!: () => void
    const realmsGate = new Promise<void>((resolve) => {
      releaseRealms = resolve
    })
    let realmsReached!: () => void
    const reachedRealms = new Promise<void>((resolve) => {
      realmsReached = resolve
    })
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: async (input, init) => {
        const path = new URL(input instanceof Request ? input.url : input)
          .pathname
        if (path === '/v1/realms') {
          realmsReached()
          await realmsGate
        }
        if (
          path === '/v1/auth/passkey/options' &&
          typeof init?.body === 'string'
        ) {
          const body = JSON.parse(init.body) as {
            continue?: {
              authorize?: { key_authorization?: { chainId?: string } }
            }
          }
          chains.push(
            Number(body.continue?.authorize?.key_authorization?.chainId),
          )
        }
        return fetch(input, init)
      },
      plugins: [passkey()],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    const prepared = accounts.passkey.prepare({
      accessKey: { expiry: '1h' },
    })
    await reachedRealms
    // Settle the handle's initial chain load on 42431 while GET /v1/realms is still open.
    await accounts.session.get()
    await accounts.switchChain({ chainId: 1337 })
    const pending = prepared.signIn().catch(() => undefined)
    // Switch back to 42431 before GET /v1/realms settles; the started signIn stays on 1337.
    await accounts.switchChain({ chainId: 42431 })
    releaseRealms()
    await pending

    expect([...new Set(chains)]).toMatchInlineSnapshot(`
      [
        1337,
      ]
    `)
  })

  test('signIn and prepare offer every passkey in an instance that holds the session once another process on the store signs out', async () => {
    const allows: unknown[] = []
    const store = Store.memory()
    const create = (store: Store.Store) =>
      Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        fetch: (input, init) => {
          const url = new URL(input instanceof Request ? input.url : input)
          if (url.pathname === '/v1/auth/passkey/options')
            allows.push(
              (JSON.parse(String(init?.body)) as { allow?: unknown }).allow ??
                null,
            )
          return fetch(input, init)
        },
        plugins: [
          passkey(),
          // Commits a session, as a sign-in does.
          Plugin.from({
            actions: (context) => ({
              commit: () =>
                context.session.change().commit(
                  Session.from({
                    accessToken: 'access-token',
                    expiresAt: Date.now() + 60 * 60 * 1000,
                    refreshToken: 'refresh-token',
                    user: { email: 'user@example.com', id: 'user_1' },
                  }),
                ),
            }),
            id: 'test',
          }),
        ],
        store,
        url: 'http://127.0.0.1:9',
      })
    const accounts = create(store)
    // Another process on the same entries, such as a replica on one `Store.postgres` table, whose
    // messages never reach this one.
    const other = create(
      Store.from({
        getItem: (key) => store.getItem(key),
        removeItem: (key) => store.removeItem(key),
        setItem: (key, value, options) => store.setItem(key, value, options),
      }),
    )
    await other.test.commit()
    // This process reads the stored session, then the other process signs it out.
    const held = (await accounts.session.get())?.user?.id
    await other.signOut().catch(() => undefined)

    await accounts.passkey.signIn({ accessKey: false }).catch(() => undefined)
    accounts.passkey.prepare({ accessKey: false, available: true })
    await expect.poll(() => allows.length).toBe(2)

    expect({ allows, held }).toMatchInlineSnapshot(`
      {
        "allows": [
          {
            "type": "all",
          },
          {
            "type": "all",
          },
        ],
        "held": "user_1",
      }
    `)
  })

  /**
   * Signs in with an access key of a passkey-owned account, through `passkey.signIn` or a handle
   * of `passkey.prepare`, and signs out at `when`. Tempo ID answers the verification with
   * `result`: the passkey step that signs the access key, or a sign-in without an authorization,
   * whose `POST /v1/authorize` returns the step. With `proof: 'fails'`, each DPoP proof fails once
   * the sign-out completes. Returns the sign-in's error, the session after it, and the prompts and
   * requests in their order.
   */
  async function overtaken(options: {
    prepared: boolean
    proof?: 'fails' | undefined
    result: 'signed_in' | 'step'
    when: 'during the passkey step' | 'during the verification'
  }) {
    const { prepared, proof, result, when } = options
    const log: string[] = []
    let signedOut = false
    // A public key signs nothing, so each proof with it rejects.
    const dpop =
      proof === 'fails'
        ? await (async () => {
            const key = await Dpop.create()
            const { publicKey } = await crypto.subtle.generateKey(
              { name: 'ECDSA', namedCurve: 'P-256' },
              false,
              ['sign', 'verify'],
            )
            return Dpop.from({
              ...key,
              get privateKey() {
                return signedOut ? publicKey : key.privateKey
              },
            })
          })()
        : undefined
    const gate = Promise.withResolvers<void>()
    const reached = Promise.withResolvers<void>()
    const serialized = Authentication.serializeOptions(
      Authentication.getOptions({ challenge: '0x01', rpId: 'example.com' }),
    )
    const step = { next: { options: serialized, type: 'webAuthn' } }
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      ...(dpop ? { dpop } : {}),
      fetch: async (input, init) => {
        const { pathname } = new URL(
          input instanceof Request ? input.url : input,
        )
        log.push(`${init?.method ?? 'GET'} ${pathname}`)
        if (pathname === '/v1/auth/passkey/options')
          return Response.json({ options: serialized })
        if (pathname === '/v1/auth/passkey/verify') {
          // The sign-out completes before the response of the verification arrives.
          if (when === 'during the verification') {
            reached.resolve()
            await gate.promise
          }
          return Response.json({
            result:
              result === 'step'
                ? { authorization: step, type: 'authorization' }
                : { type: 'signed_in' },
            user: { id: 'user_1' },
          })
        }
        if (pathname === '/v1/authorize') return Response.json(step)
        // The revocation of the sign-out succeeds.
        return new Response(null, { status: 200 })
      },
      plugins: [
        passkey({
          getFn: async () => {
            log.push('prompt')
            // The second prompt is the passkey step, which signs the access key.
            if (
              when === 'during the passkey step' &&
              log.filter((entry) => entry === 'prompt').length === 2
            ) {
              reached.resolve()
              await gate.promise
            }
            return {
              authenticatorAttachment: 'platform',
              id: 'Y3JlZGVudGlhbC0x',
              rawId: new TextEncoder().encode('credential-1').buffer,
              response: {
                authenticatorData: new TextEncoder().encode('data').buffer,
                clientDataJSON: new TextEncoder().encode(
                  '{"type":"webauthn.get","challenge":"AQ"}',
                ).buffer,
                signature: new Uint8Array([
                  0x30,
                  0x44,
                  0x02,
                  0x20,
                  ...new Uint8Array(32).fill(0x11),
                  0x02,
                  0x20,
                  ...new Uint8Array(32).fill(0x22),
                ]).buffer,
              },
              type: 'public-key',
            } as never
          },
        }),
        committer(),
      ],
      store: Store.memory(),
      url: 'https://id.example.com',
    })
    await accounts.test.commit()
    const accessKey = { expiry: '1h' } as const
    const handle = prepared
      ? accounts.passkey.prepare({ accessKey, available: true })
      : undefined

    const signingIn = (
      handle ? handle.signIn() : accounts.passkey.signIn({ accessKey })
    ).catch((error: Error) => error.name)
    await reached.promise
    await accounts.signOut()
    log.push('signedOut')
    signedOut = true
    gate.resolve()
    const error = await signingIn

    return { error, log, session: await accounts.session.get() }
  }

  test("signIn throws SupersededError, and sends no POST /v1/authorize, for a passkey-owned account's sign-in that a signOut overtakes before or during the passkey step, also for a verification that returns no authorization", async () => {
    const results = []
    for (const [result, when] of [
      ['step', 'during the verification'],
      ['step', 'during the passkey step'],
      ['signed_in', 'during the verification'],
    ] as const)
      results.push(await overtaken({ prepared: false, result, when }))

    // Nothing follows the sign-out: no prompt of the passkey step, no authorization request.
    expect(results).toMatchInlineSnapshot(`
      [
        {
          "error": "Accounts.SupersededError",
          "log": [
            "POST /v1/auth/passkey/options",
            "prompt",
            "POST /v1/auth/passkey/verify",
            "POST /oauth2/revoke",
            "signedOut",
          ],
          "session": undefined,
        },
        {
          "error": "Accounts.SupersededError",
          "log": [
            "POST /v1/auth/passkey/options",
            "prompt",
            "POST /v1/auth/passkey/verify",
            "prompt",
            "POST /oauth2/revoke",
            "signedOut",
          ],
          "session": undefined,
        },
        {
          "error": "Accounts.SupersededError",
          "log": [
            "POST /v1/auth/passkey/options",
            "prompt",
            "POST /v1/auth/passkey/verify",
            "POST /oauth2/revoke",
            "signedOut",
          ],
          "session": undefined,
        },
      ]
    `)
  })

  test("prepare's signIn throws SupersededError, and sends no POST /v1/authorize and no options request, for a passkey-owned account's sign-in that a signOut overtakes before or during the passkey step, also for a verification that returns no authorization", async () => {
    const results = []
    for (const [result, when] of [
      ['step', 'during the verification'],
      ['step', 'during the passkey step'],
      ['signed_in', 'during the verification'],
    ] as const)
      results.push(await overtaken({ prepared: true, result, when }))
    // The proof of the authorization request fails after the sign-out.
    results.push(
      await overtaken({
        prepared: true,
        proof: 'fails',
        result: 'signed_in',
        when: 'during the verification',
      }),
    )

    // Nothing follows the sign-out: no prompt of the passkey step, no authorization request, and
    // no options request for the handle's next sign-in.
    expect(results).toMatchInlineSnapshot(`
      [
        {
          "error": "Accounts.SupersededError",
          "log": [
            "POST /v1/auth/passkey/options",
            "prompt",
            "POST /v1/auth/passkey/verify",
            "POST /oauth2/revoke",
            "signedOut",
          ],
          "session": undefined,
        },
        {
          "error": "Accounts.SupersededError",
          "log": [
            "POST /v1/auth/passkey/options",
            "prompt",
            "POST /v1/auth/passkey/verify",
            "prompt",
            "POST /oauth2/revoke",
            "signedOut",
          ],
          "session": undefined,
        },
        {
          "error": "Accounts.SupersededError",
          "log": [
            "POST /v1/auth/passkey/options",
            "prompt",
            "POST /v1/auth/passkey/verify",
            "POST /oauth2/revoke",
            "signedOut",
          ],
          "session": undefined,
        },
        {
          "error": "Accounts.SupersededError",
          "log": [
            "POST /v1/auth/passkey/options",
            "prompt",
            "POST /v1/auth/passkey/verify",
            "POST /oauth2/revoke",
            "signedOut",
          ],
          "session": undefined,
        },
      ]
    `)
  })

  test("signIn, prepare's signIn, and register send no logout for a prompt that ends after another tab's signOut with everywhere, so the prompt ends no later sign-in of another app, and signIn sends one once Tempo ID received its assertion", async () => {
    /**
     * Runs `start` in one instance, signs out with `everywhere` in another instance on the same
     * store, such as another tab, once the first one's prompt or verification runs, and then ends
     * that prompt or verification. Returns the first instance's error and the requests of both.
     */
    async function run(options: {
      end: 'approve' | 'dismiss' | 'verify'
      start: (
        accounts: Accounts.Accounts<readonly [ReturnType<typeof passkey>]>,
      ) => Promise<unknown>
    }) {
      const { end, start } = options
      const ended = Promise.withResolvers<void>()
      const reached = Promise.withResolvers<void>()
      const requests: string[] = []
      const store = Store.memory()
      const serialized = Authentication.serializeOptions(
        Authentication.getOptions({ challenge: '0x01', rpId: 'example.com' }),
      )
      const prompt = async () => {
        if (end === 'verify') return assertion
        reached.resolve()
        await ended.promise
        if (end === 'approve') return assertion
        throw new DOMException('The user closed the prompt.', 'NotAllowedError')
      }
      const tab = (name: string) => ({
        chain: 1337,
        clientId: 'first-party-app',
        fetch: async (input: RequestInfo | URL) => {
          const { pathname } = new URL(
            input instanceof Request ? input.url : input,
          )
          requests.push(`${name} ${pathname}`)
          if (pathname === '/v1/auth/passkey/options')
            return Response.json({ options: serialized })
          if (pathname === '/v1/account/passkey/options')
            return Response.json({
              options: {
                publicKey: {
                  challenge: `0x${'00'.repeat(16)}`,
                  pubKeyCredParams: [{ alg: -7, type: 'public-key' }],
                  rp: { id: 'example.com', name: 'Tempo' },
                  user: { displayName: 'user', id: 'AAAA', name: 'user' },
                },
              },
            })
          if (pathname === '/v1/auth/passkey/verify') {
            reached.resolve()
            await ended.promise
            return Response.json({
              result: { type: 'signed_in' },
              user: { id: 'user_1' },
            })
          }
          return Response.json({})
        },
        store,
        url: 'https://id.example.com',
      })
      const accounts = Accounts.create({
        ...tab('prompt'),
        plugins: [passkey({ createFn: prompt, getFn: prompt })],
      })
      const other = Accounts.create({
        ...tab('other'),
        plugins: [committer()],
      })
      await other.test.commit()
      await accounts.session.get()

      const signingIn = start(accounts).catch((error: Error) => error.name)
      await reached.promise
      await other.signOut({ everywhere: true })
      await expect
        .poll(() => accounts.session.status.get().status)
        .toBe('signedOut')
      ended.resolve()

      return { error: await signingIn, requests }
    }
    // The user confirms a passkey that the options offer.
    const assertion = {
      authenticatorAttachment: 'platform',
      id: 'Y3JlZGVudGlhbC0x',
      rawId: new TextEncoder().encode('credential-1').buffer,
      response: {
        authenticatorData: new TextEncoder().encode('data').buffer,
        clientDataJSON: new TextEncoder().encode(
          '{"type":"webauthn.get","challenge":"AQ"}',
        ).buffer,
        signature: new Uint8Array([
          0x30,
          0x44,
          0x02,
          0x20,
          ...new Uint8Array(32).fill(0x11),
          0x02,
          0x20,
          ...new Uint8Array(32).fill(0x22),
        ]).buffer,
      },
      type: 'public-key',
    } as never

    expect({
      approved: await run({
        end: 'approve',
        start: ({ passkey }) => passkey.signIn({ accessKey: false }),
      }),
      dismissed: await run({
        end: 'dismiss',
        start: ({ passkey }) => passkey.signIn({ accessKey: false }),
      }),
      prepared: await run({
        end: 'dismiss',
        start: ({ passkey }) =>
          passkey.prepare({ accessKey: false, available: true }).signIn(),
      }),
      registered: await run({
        end: 'dismiss',
        start: ({ passkey }) =>
          passkey.register({ accessKey: { expiry: '1h' } }),
      }),
      verified: await run({
        end: 'verify',
        start: ({ passkey }) => passkey.signIn({ accessKey: false }),
      }),
    }).toMatchInlineSnapshot(`
      {
        "approved": {
          "error": "Accounts.SupersededError",
          "requests": [
            "prompt /v1/auth/passkey/options",
            "other /oauth2/revoke",
            "other /v1/auth/logout",
          ],
        },
        "dismissed": {
          "error": "Accounts.SupersededError",
          "requests": [
            "prompt /v1/auth/passkey/options",
            "other /oauth2/revoke",
            "other /v1/auth/logout",
          ],
        },
        "prepared": {
          "error": "Accounts.SupersededError",
          "requests": [
            "prompt /v1/auth/passkey/options",
            "other /oauth2/revoke",
            "other /v1/auth/logout",
          ],
        },
        "registered": {
          "error": "Accounts.SupersededError",
          "requests": [
            "prompt /v1/account/passkey/options",
            "other /oauth2/revoke",
            "other /v1/auth/logout",
          ],
        },
        "verified": {
          "error": "Accounts.SupersededError",
          "requests": [
            "prompt /v1/auth/passkey/options",
            "prompt /v1/auth/passkey/verify",
            "other /oauth2/revoke",
            "other /v1/auth/logout",
            "prompt /v1/auth/logout",
          ],
        },
      }
    `)
  })

  test('signIn throws AbortError, and sends no request, while a passkey prompt of the instance runs, such as at a second click, and runs once an abort ends an autofill prompt', async () => {
    const log: string[] = []
    // The browser runs one ceremony at a time, and refuses another while one runs.
    let close: (() => void) | undefined
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        const { pathname } = new URL(
          input instanceof Request ? input.url : input,
        )
        log.push(`${init?.method ?? 'GET'} ${pathname}`)
        return Promise.resolve(
          Response.json({
            options: Authentication.serializeOptions(
              Authentication.getOptions({
                challenge: '0x01',
                rpId: 'example.com',
              }),
            ),
          }),
        )
      },
      plugins: [
        passkey({
          getFn: async (parameters) => {
            log.push('prompt')
            if (close)
              throw new DOMException(
                'A request is already pending.',
                'OperationError',
              )
            const { signal } = parameters as { signal?: AbortSignal }
            await new Promise<void>((resolve) => {
              close = resolve
              signal?.addEventListener('abort', () => resolve(), {
                once: true,
              })
            })
            close = undefined
            throw new DOMException(
              'The user closed the prompt.',
              'NotAllowedError',
            )
          },
        }),
      ],
      store: Store.memory(),
      url: 'https://id.example.com',
    })
    const settled = (promise: Promise<unknown>) =>
      promise.then(
        () => 'signedIn',
        (error: Error) => `${error.name}: ${error.message}`,
      )

    const prompts = () => log.filter((entry) => entry === 'prompt').length

    const first = settled(accounts.passkey.signIn({ accessKey: false }))
    await expect.poll(prompts).toBe(1)
    const second = await settled(accounts.passkey.signIn({ accessKey: false }))
    close!()
    await first
    // The autofill sign-in waits for the user's input, so the button aborts it before its own.
    const controller = new AbortController()
    const autofill = settled(
      accounts.passkey.signIn({
        accessKey: false,
        mediation: 'conditional',
        signal: controller.signal,
      }),
    )
    const shown = prompts()
    await expect.poll(prompts).toBe(shown + 1)
    controller.abort()
    const button = settled(accounts.passkey.signIn({ accessKey: false }))
    await expect.poll(prompts).toBe(shown + 2)
    close!()

    expect({
      autofill: await autofill,
      button: await button,
      first: await first,
      log,
      second,
    }).toMatchInlineSnapshot(`
      {
        "autofill": "AbortError: This operation was aborted",
        "button": "AbortError: The user closed the passkey prompt.",
        "first": "AbortError: The user closed the passkey prompt.",
        "log": [
          "POST /v1/auth/passkey/options",
          "prompt",
          "POST /v1/auth/passkey/options",
          "prompt",
          "POST /v1/auth/passkey/options",
          "prompt",
        ],
        "second": "AbortError: Another passkey prompt is pending on the page. Complete or close it, then try again.",
      }
    `)
  })

  describe('a sign-in or a registration during a prompt of the instance', () => {
    // Returns an instance whose prompts run until `ends` of the prompt settles it, and the number
    // of its options requests.
    const start = (
      options: {
        mediation?:
          | 'conditional'
          | readonly CredentialMediationRequirement[]
          | undefined
        onPrompt?: ((request: { signal?: AbortSignal }) => void) | undefined
        store?: ReturnType<typeof Store.memory> | undefined
        timeout?: number | undefined
      } = {},
    ) => {
      const { mediation, onPrompt, store = Store.memory(), timeout } = options
      const ends: (() => void)[] = []
      const requests: string[] = []
      const prompt = (request: unknown) =>
        new Promise<never>((_, reject) => {
          ends.push(() =>
            reject(
              new DOMException(
                'The user closed the prompt.',
                'NotAllowedError',
              ),
            ),
          )
          onPrompt?.(request as { signal?: AbortSignal })
        })
      const accounts = Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        fetch: (input) => {
          requests.push(
            new URL(input instanceof Request ? input.url : input).pathname,
          )
          const { publicKey } = Authentication.serializeOptions(
            Authentication.getOptions({
              challenge: '0x01',
              rpId: 'example.com',
            }),
          )
          return Promise.resolve(
            Response.json({
              options: {
                mediation: Array.isArray(mediation)
                  ? mediation[requests.length - 1]
                  : mediation,
                publicKey: { ...publicKey, timeout },
              },
            }),
          )
        },
        plugins: [passkey({ createFn: prompt, getFn: prompt })],
        store,
        url: 'https://id.example.com',
      })
      const signIn = (
        parameters: Pick<
          passkey.signIn.Parameters,
          'mediation' | 'signal'
        > = {},
      ) =>
        accounts.passkey.signIn({ accessKey: false, ...parameters }).then(
          () => 'signedIn',
          (error: Error) => `${error.name}: ${error.message}`,
        )
      return { accounts, ends, requests, signIn }
    }

    test('runs from an earlier abort listener of the app, and after an abort inside `getFn`, also where the prompt never ends', async () => {
      const listened = start()
      const controller = new AbortController()
      let next: Promise<string> | undefined
      controller.signal.addEventListener('abort', () => {
        next = listened.signIn()
      })
      void listened.signIn({ signal: controller.signal })
      await expect.poll(() => listened.ends.length).toBe(1)
      controller.abort()
      await expect.poll(() => listened.ends.length).toBe(2)
      listened.ends[1]!()

      const inner = new AbortController()
      const aborting = start({ onPrompt: () => inner.abort() })
      const aborted = await aborting.signIn({ signal: inner.signal })
      const after = aborting.signIn()
      await expect.poll(() => aborting.ends.length).toBe(2)
      aborting.ends[1]!()

      expect({
        aborted,
        after: await after,
        next: await next,
      }).toMatchInlineSnapshot(`
        {
          "aborted": "AbortError: This operation was aborted",
          "after": "AbortError: The user closed the passkey prompt.",
          "next": "AbortError: The user closed the passkey prompt.",
        }
      `)
    })

    test('runs once the timeout of a prompt that never ends passed', async () => {
      const { ends, requests, signIn } = start({ timeout: 1 })
      void signIn()
      await expect.poll(() => ends.length).toBe(1)
      const shownAt = Date.now()
      await expect.poll(() => Date.now() > shownAt + 1).toBe(true)
      void signIn()
      await expect.poll(() => ends.length).toBe(2)

      expect(requests.length).toMatchInlineSnapshot(`2`)
    })

    test('sends no request while one of two overlapping prompts runs', async () => {
      const { ends, requests, signIn } = start()
      const first = signIn()
      const second = signIn()
      await expect.poll(() => ends.length).toBe(2)
      ends[1]!()
      await Promise.race([first, second])
      const third = await signIn()
      ends[0]!()
      await Promise.all([first, second])

      expect({ requests: requests.length, third }).toMatchInlineSnapshot(`
        {
          "requests": 2,
          "third": "AbortError: Another passkey prompt is pending on the page. Complete or close it, then try again.",
        }
      `)
    })

    test('sends no request during the creation prompt of a registration', async () => {
      const { accounts, ends, requests, signIn } = start()
      const registered = accounts.passkey
        .register({
          registration: {
            expiresAt: Date.now() + 60_000,
            options: {
              publicKey: {
                challenge: `0x${'00'.repeat(16)}`,
                pubKeyCredParams: [{ alg: -7, type: 'public-key' }],
                rp: { id: 'app.example.com', name: 'Tempo' },
                user: { displayName: 'user', id: 'AAAA', name: 'user' },
              },
            },
          },
        })
        .catch((error: Error) => error.name)
      await expect.poll(() => ends.length).toBe(1)
      const during = await signIn()
      ends[0]!()

      expect({
        during,
        registered: await registered,
        requests,
      }).toMatchInlineSnapshot(`
        {
          "during": "AbortError: Another passkey prompt is pending on the page. Complete or close it, then try again.",
          "registered": "AbortError",
          "requests": [],
        }
      `)
    })

    test('keeps autofill but blocks another sign-in during a silent sign-in', async () => {
      const signals: (AbortSignal | undefined)[] = []
      const { ends, requests, signIn } = start({
        mediation: ['conditional', 'silent'],
        onPrompt: (request) => signals.push(request.signal),
      })
      const autofill = signIn({ mediation: 'conditional' })
      await expect.poll(() => ends.length).toBe(1)
      const silent = signIn({ mediation: 'silent' })
      await expect.poll(() => ends.length).toBe(2)
      const during = await signIn()
      ends[1]!()
      await silent

      expect(during).toMatchInlineSnapshot(
        `"AbortError: Another passkey prompt is pending on the page. Complete or close it, then try again."`,
      )
      expect(requests.length).toMatchInlineSnapshot(`2`)
      expect(signals[0]?.aborted).toMatchInlineSnapshot(`false`)
      ends[0]!()
      await autofill
    })

    test('aborts autofill even when the caller stops propagation of the abort event', async () => {
      const controller = new AbortController()
      controller.signal.addEventListener('abort', (event) =>
        event.stopImmediatePropagation(),
      )
      const signals: (AbortSignal | undefined)[] = []
      const { ends, signIn } = start({
        mediation: 'conditional',
        onPrompt: (request) => signals.push(request.signal),
      })
      const autofill = signIn({ signal: controller.signal })
      await expect.poll(() => ends.length).toBe(1)
      controller.abort(new Error('Canceled.'))

      expect(signals[0]?.aborted).toMatchInlineSnapshot(`true`)
      expect(await autofill).toMatchInlineSnapshot(`"Error: Canceled."`)
    })

    test('ends an autofill sign-in once another prompt of the instance shows, also of a prepared sign-in, which takes no signal', async () => {
      const settled = (promise: Promise<unknown>) =>
        promise.then(
          () => 'settled',
          (error: Error) => error.name,
        )
      const register = (accounts: ReturnType<typeof start>['accounts']) =>
        accounts.passkey.register({
          registration: {
            expiresAt: Date.now() + 60_000,
            options: {
              publicKey: {
                challenge: `0x${'00'.repeat(16)}`,
                pubKeyCredParams: [{ alg: -7, type: 'public-key' }],
                rp: { id: 'app.example.com', name: 'Tempo' },
                user: { displayName: 'user', id: 'AAAA', name: 'user' },
              },
            },
          },
        })

      // The browser refuses a prompt while an autofill one is pending, so the autofill prompt ends
      // before the next one shows.
      const outcome = async (options: {
        autofill: (accounts: ReturnType<typeof start>['accounts']) => unknown
        next: (accounts: ReturnType<typeof start>['accounts']) => unknown
      }) => {
        const pending: boolean[] = []
        const signals: (AbortSignal | undefined)[] = []
        const { accounts, ends } = start({
          mediation: 'conditional',
          onPrompt: (request) => {
            pending.push(signals.some((signal) => !signal?.aborted))
            signals.push(request.signal)
          },
        })
        const autofill = settled(options.autofill(accounts) as Promise<unknown>)
        await expect.poll(() => ends.length).toBe(1)
        const next = settled(options.next(accounts) as Promise<unknown>)
        await expect.poll(() => ends.length).toBe(2)
        ends.forEach((end) => end())
        return {
          autofill: await autofill,
          next: await next,
          pending: pending[1],
        }
      }

      expect({
        prepared: await outcome({
          autofill: (accounts) =>
            accounts.passkey
              .prepare({
                accessKey: false,
                available: true,
                mediation: 'conditional',
              })
              .signIn(),
          next: register,
        }),
        signIn: await outcome({
          autofill: (accounts) =>
            accounts.passkey.signIn({
              accessKey: false,
              mediation: 'conditional',
            }),
          next: register,
        }),
      }).toMatchInlineSnapshot(`
        {
          "prepared": {
            "autofill": "AbortError",
            "next": "AbortError",
            "pending": false,
          },
          "signIn": {
            "autofill": "AbortError",
            "next": "AbortError",
            "pending": false,
          },
        }
      `)
    })

    test('ends an autofill sign-in once the next one shows, so a form that mounts again keeps its autofill', async () => {
      const signals: (AbortSignal | undefined)[] = []
      const { ends, signIn } = start({
        mediation: 'conditional',
        onPrompt: (request) => signals.push(request.signal),
      })
      const first = signIn({ mediation: 'conditional' })
      await expect.poll(() => ends.length).toBe(1)
      const second = signIn({ mediation: 'conditional' })
      await expect.poll(() => ends.length).toBe(2)

      expect(await first).toMatchInlineSnapshot(
        `"AbortError: The user closed the passkey prompt."`,
      )
      expect(signals.map((signal) => signal?.aborted)).toMatchInlineSnapshot(`
        [
          true,
          false,
        ]
      `)
      ends[1]!()
      await second
    })

    test('shows no prompt for a sign-in that the end of an autofill sign-in aborts', async () => {
      const controller = new AbortController()
      const { ends, signIn } = start({
        mediation: ['conditional', 'optional'],
        onPrompt: (request) =>
          request.signal?.addEventListener('abort', () =>
            controller.abort(new Error('Canceled.')),
          ),
      })
      void signIn({ mediation: 'conditional' })
      await expect.poll(() => ends.length).toBe(1)

      expect(await signIn({ signal: controller.signal })).toMatchInlineSnapshot(
        `"Error: Canceled."`,
      )
      expect(ends.length).toMatchInlineSnapshot(`1`)
    })

    test('keeps the `getFn` of the instance where the plugin holds another one', async () => {
      const prompts: string[] = []
      const prompt = (name: string) => () => {
        prompts.push(name)
        return Promise.reject(new Error('The prompt closed.'))
      }
      const accounts = Accounts.create({
        clientId: 'https://app.example.com',
        getFn: prompt('instance'),
        plugins: [passkey({ getFn: prompt('plugin') })],
        store: Store.memory(),
      })

      await accounts.config.getFn!({}).catch(() => undefined)

      expect(prompts).toMatchInlineSnapshot(`
        [
          "instance",
        ]
      `)
    })

    test('ends an autofill sign-in once the account of a restored session signs', async () => {
      const store = Store.memory()
      const signals: (AbortSignal | undefined)[] = []
      const publicKey = PublicKey.toHex(P256.createKeyPair().publicKey)
      const owner = Address.fromPublicKey(PublicKey.fromHex(publicKey))
      const account = {
        ...Account.serialize(
          Account.fromConfig({ owners: [{ owner, weight: 1 }], threshold: 1 }),
        ),
        keys: [
          {
            address: owner,
            credential: { id: 'credential-1', publicKey, rpId: 'example.com' },
            type: 'webAuthn',
          },
        ],
        owner: 'webAuthn',
        realm: { id: 'default', name: 'Tempo' },
      }
      await store.setItem(
        `tempo-id:session:${JSON.stringify(['https://id.example.com', 'https://app.example.com', 42431])}`,
        {
          state: {
            session: {
              ...Session.from({
                accessToken: 'access-token',
                expiresAt: Date.now() + 60 * 60 * 1000,
                user: { email: 'user@example.com', id: 'user_1' },
              }),
              account,
            },
          },
          version: 0,
        },
      )
      const { accounts, ends, signIn } = start({
        mediation: 'conditional',
        onPrompt: (request) => signals.push(request.signal),
        store,
      })
      const autofill = signIn({ mediation: 'conditional' })
      await expect.poll(() => ends.length).toBe(1)
      const session = await accounts.session.get()

      const signing = session!.account!.sign({ hash: `0x${'00'.repeat(32)}` })
      await expect.poll(() => ends.length).toBe(2)

      expect(signals[0]?.aborted).toMatchInlineSnapshot(`true`)
      expect(await autofill).toMatchInlineSnapshot(
        `"AbortError: The user closed the passkey prompt."`,
      )
      ends[1]!()
      await signing.catch(() => undefined)
    })

    test('sends no request of a registration during the prompt of a sign-in or of a registration', async () => {
      const { accounts, ends, requests, signIn } = start()
      const register = (parameters: passkey.register.Parameters = {}) =>
        accounts.passkey.register(parameters).then(
          () => 'registered',
          (error: Error) => `${error.name}: ${error.message}`,
        )
      const signedIn = signIn()
      await expect.poll(() => ends.length).toBe(1)
      const duringSignIn = await register()
      ends[0]!()
      await signedIn

      const first = register({
        registration: {
          expiresAt: Date.now() + 60_000,
          options: {
            publicKey: {
              challenge: `0x${'00'.repeat(16)}`,
              pubKeyCredParams: [{ alg: -7, type: 'public-key' }],
              rp: { id: 'app.example.com', name: 'Tempo' },
              user: { displayName: 'user', id: 'AAAA', name: 'user' },
            },
          },
        },
      })
      await expect.poll(() => ends.length).toBe(2)
      const duringRegistration = await register()
      ends[1]!()

      expect({
        duringRegistration,
        duringSignIn,
        first: await first,
        requests,
      }).toMatchInlineSnapshot(`
        {
          "duringRegistration": "AbortError: Another passkey prompt is pending on the page. Complete or close it, then try again.",
          "duringSignIn": "AbortError: Another passkey prompt is pending on the page. Complete or close it, then try again.",
          "first": "AbortError: The user closed the passkey prompt.",
          "requests": [
            "/v1/auth/passkey/options",
          ],
        }
      `)
    })

    test('reads an autofill prompt from the options that the prompt takes', async () => {
      const autofill = start({ mediation: 'conditional' })
      void autofill.signIn()
      await expect.poll(() => autofill.ends.length).toBe(1)
      void autofill.signIn()
      await expect.poll(() => autofill.ends.length).toBe(2)

      const modal = start()
      const shown = modal.signIn({ mediation: 'conditional' })
      await expect.poll(() => modal.ends.length).toBe(1)
      const during = await modal.signIn()
      modal.ends[0]!()

      expect({ during, shown: await shown }).toMatchInlineSnapshot(`
        {
          "during": "AbortError: Another passkey prompt is pending on the page. Complete or close it, then try again.",
          "shown": "AbortError: The user closed the passkey prompt.",
        }
      `)
    })
  })
})
