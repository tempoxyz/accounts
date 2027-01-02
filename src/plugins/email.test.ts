/**
 * Runs the `email` plugin without Tempo ID: what `email.sendCode` and `email.signIn` throw for a
 * request without a response, in a browser and on a backend, and for a success response that ends
 * before its body, or whose body holds no result.
 * @module
 */
import * as Esbuild from 'esbuild'
import * as ChildProcess from 'node:child_process'
import * as Fs from 'node:fs'
import * as Http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as Os from 'node:os'
import * as Path from 'node:path'
import { rolldown } from 'vite/rolldown'
import { parseAst } from 'vite/rolldown/parseAst'
import { describe, expect, test } from 'vite-plus/test'
import * as Accounts from '../Accounts.js'
import * as EmailActions from '../actions/email.js'
import * as ClientId from '../internal/ClientId.js'
import * as Session from '../Session.js'
import * as Store from '../Store.js'
import { email } from './index.js'

describe('email', () => {
  // Nothing listens at the URL, so each request rejects with a network error.
  function create() {
    return Accounts.create({
      chain: 42431,
      clientId: 'tempo-example-web',
      plugins: [email()],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
  }

  // An instance with a session, whose Tempo ID accepts the code, then closes the connection before
  // the body it announced. With `body`, it answers with that JSON text instead. Other requests receive
  // an empty JSON object.
  async function dropped(
    headers: Record<string, string>,
    options: { body?: string | undefined; stall?: boolean } = {},
  ) {
    const requests: string[] = []
    const server = Http.createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`)
      request.resume()
      request.on('end', () => {
        if (request.url !== '/v1/auth/code/verify') {
          response.writeHead(200, { 'content-type': 'application/json' })
          return response.end('{}')
        }
        if (options.body !== undefined) {
          response.writeHead(200, {
            ...headers,
            'content-type': 'application/json',
          })
          return response.end(options.body)
        }
        response.writeHead(200, {
          ...headers,
          'content-length': '1024',
          'content-type': 'application/json',
        })
        if (options.stall) return response.write('{"result":')
        response.write('{"result":', () => response.socket?.destroy())
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const url = `http://127.0.0.1:${port}`
    const store = Store.memory()
    await store.setItem(
      `tempo-id:session:${JSON.stringify([url, 'tempo-example-web', 42431])}`,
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
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'tempo-example-web',
      plugins: [email()],
      store,
      url,
    })
    const close = () =>
      new Promise((resolve) => {
        server.closeAllConnections()
        server.close(resolve)
      })
    return { accounts, close, requests }
  }

  test('sendCode returns after the response while the store read for signIn waits', async () => {
    const { accounts, close, requests } = await dropped({})
    const memory = Store.memory()
    const gate = Promise.withResolvers<void>()
    const reads: string[] = []
    const instance = Accounts.create({
      chain: 42431,
      clientId: 'tempo-example-web',
      plugins: [email()],
      store: Store.from({
        ...memory,
        async getItem(key) {
          reads.push(key)
          await gate.promise
          return memory.getItem(key)
        },
      }),
      url: accounts.config.url,
    })

    const events: string[] = []
    const sent = instance.email
      .sendCode({ email: 'user@example.com' })
      .then(() => events.push('sent'))
    try {
      await expect.poll(() => events, { timeout: 1000 }).toEqual(['sent'])
      expect(reads.length).toBeGreaterThan(0)
      expect(requests).toMatchInlineSnapshot(`
        [
          "POST /v1/auth/code",
        ]
      `)
    } finally {
      gate.resolve()
      await sent
      await close()
    }
  })

  test('sendCode throws RequestError with status 0 when the request receives no response', async () => {
    const accounts = create()

    const error = await accounts.email
      .sendCode({ email: 'user@example.com' })
      .catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(
      `[Accounts.RequestError: The code request received no response. Check the connection, and request the code again.]`,
    )
    expect((error as Accounts.RequestError).status).toMatchInlineSnapshot(`0`)
  })

  test('signIn throws RequestError with status 0, and keeps the user signed out, when the request receives no response', async () => {
    const accounts = create()

    const error = await accounts.email
      .signIn({ code: '123456', email: 'user@example.com' })
      .catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(
      `[Accounts.RequestError: The sign-in received no response. Check the connection, and sign in again. If the code is refused, request a new code.]`,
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

  test('signIn throws RequestError with status 0 that names the spent code, with signedIn and no session, when the success response with Tempo-Id-Signed-In ends before its body', async () => {
    const { accounts, close, requests } = await dropped({
      'tempo-id-signed-in': 'true',
    })

    try {
      const error = await accounts.email
        .signIn({ code: '123456', email: 'user@example.com' })
        .catch((error: unknown) => error)

      expect(error).toMatchInlineSnapshot(
        `[Accounts.RequestError: The sign-in response ended before its body arrived, so the code is spent. Check the connection, then request a new code.]`,
      )
      expect({
        requests,
        session: await accounts.session.get(),
        signedIn: (error as Accounts.RequestError).signedIn,
        status: (error as Accounts.RequestError).status,
      }).toMatchInlineSnapshot(`
        {
          "requests": [
            "POST /v1/auth/code/verify",
          ],
          "session": undefined,
          "signedIn": true,
          "status": 0,
        }
      `)
    } finally {
      await close()
    }
  })

  test('signIn throws RequestError with status 0, without signedIn, and keeps the session, when the success response without Tempo-Id-Signed-In ends before its body', async () => {
    const { accounts, close, requests } = await dropped({})

    try {
      const error = await accounts.email
        .signIn({ code: '123456', email: 'user@example.com' })
        .catch((error: unknown) => error)

      expect(error).toMatchInlineSnapshot(
        `[Accounts.RequestError: The response ended before its body arrived. Check the connection, then retry the request.]`,
      )
      expect({
        requests,
        session: (await accounts.session.get())?.user,
        signedIn: (error as Accounts.RequestError).signedIn,
        status: (error as Accounts.RequestError).status,
      }).toMatchInlineSnapshot(`
        {
          "requests": [
            "POST /v1/auth/code/verify",
          ],
          "session": {
            "email": "user@example.com",
            "id": "user_1",
          },
          "signedIn": false,
          "status": 0,
        }
      `)
    } finally {
      await close()
    }
  })

  test.each([
    {
      requests: ['POST /v1/auth/passkey/options'],
      sent: '/v1/auth/passkey/options',
      user: 'user who links a passkey',
    },
    {
      requests: ['POST /v1/auth/code/verify'],
      sent: '/v1/auth/code/verify',
      user: 'new user, whose first account is a passkey',
    },
    {
      requests: ['POST /v1/auth/code/verify'],
      sent: '/v1/auth/code/verify',
      user: 'user whose passkey owns the account',
    },
  ])(
    'signIn shows no passkey prompt, and sends no further request, after a sign-out completes during its request: $user',
    async ({ requests: expected, sent, user }) => {
      const challenge = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
      const assertion = {
        options: { publicKey: { challenge, rpId: '127.0.0.1' } },
      }
      const creation = {
        options: {
          publicKey: {
            challenge,
            pubKeyCredParams: [{ alg: -7, type: 'public-key' }],
            rp: { id: '127.0.0.1', name: 'Tempo ID' },
            user: { displayName: 'User', id: 'dXNlcl8x', name: 'User' },
          },
        },
        proof: assertion,
        type: 'createOwner',
      }
      const verified = user.startsWith('new')
        ? { next: creation, result: { type: 'signed_in' } }
        : {
            result: {
              authorization: { next: { ...assertion, type: 'webAuthn' } },
              type: 'authorization',
            },
          }
      // Tempo ID holds the response of the first request until the sign-out completes.
      const signedOut = Promise.withResolvers<void>()
      const requests: string[] = []
      const server = Http.createServer((request, response) => {
        requests.push(`${request.method} ${request.url}`)
        request.resume()
        void signedOut.promise.then(() => {
          response.setHeader('content-type', 'application/json')
          if (request.url === '/v1/auth/passkey/options')
            return response.end(JSON.stringify(assertion))
          response.setHeader('tempo-id-signed-in', 'true')
          response.end(JSON.stringify({ ...verified, user: { id: 'user_1' } }))
        })
      })
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      )
      const { port } = server.address() as AddressInfo
      const prompts: string[] = []
      const prompt = (kind: string) => () => {
        prompts.push(kind)
        return Promise.reject(new Error('The user closed the prompt.'))
      }
      const accounts = Accounts.create({
        chain: 42431,
        clientId: 'tempo-example-web',
        plugins: [email({ createFn: prompt('create'), getFn: prompt('get') })],
        store: Store.memory(),
        url: `http://127.0.0.1:${port}`,
      })

      try {
        const signIn = accounts.email
          .signIn({
            accessKey: { expiry: '1h' },
            code: '123456',
            email: 'user@example.com',
            ...(user.includes('links') ? { link: 'link' } : {}),
          })
          .catch((error: unknown) => error)
        await expect
          .poll(() => requests, { timeout: 5_000 })
          .toEqual([`POST ${sent}`])
        await accounts.signOut()
        signedOut.resolve()
        const error = await signIn

        expect(error).toBeInstanceOf(Accounts.SupersededError)
        expect({ prompts, requests }).toEqual({
          prompts: [],
          requests: expected,
        })
        expect(await accounts.session.get()).toMatchInlineSnapshot(`undefined`)
      } finally {
        server.closeAllConnections()
        await new Promise((resolve) => server.close(resolve))
      }
    },
  )

  test('signIn reads no account after a sign-out completes while the code verifies', async () => {
    const signedOut = Promise.withResolvers<void>()
    const requests: string[] = []
    const claims = { email: 'user@example.com', sub: 'user_1' }
    const server = Http.createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`)
      request.resume()
      response.setHeader('content-type', 'application/json')
      if (request.url !== '/v1/auth/code/verify') return response.end('{}')
      const payload = {
        ...claims,
        aud: 'tempo-example-web',
        exp: Math.floor(Date.now() / 1000) + 600,
        iss: url,
      }
      void signedOut.promise.then(() =>
        response.end(
          JSON.stringify({
            result: {
              authorization: {
                tokens: {
                  access_token: 'access-token',
                  expires_in: 3600,
                  id_token: `e30.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.c2ln`,
                },
                type: 'tokens',
              },
              type: 'authorization',
            },
            user: { id: claims.sub },
          }),
        ),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const accounts = Accounts.create({
      accessKey: false,
      chain: 42431,
      clientId: 'tempo-example-web',
      plugins: [email()],
      store: Store.memory(),
      url,
    })

    try {
      const signIn = accounts.email
        .signIn({ code: '123456', email: claims.email })
        .catch((error: Error) => error.name)
      await expect.poll(() => requests.length).toBe(1)
      await accounts.signOut()
      signedOut.resolve()

      expect(await signIn).toMatchInlineSnapshot(`"Accounts.SupersededError"`)
      expect(requests).toMatchInlineSnapshot(`
        [
          "POST /v1/auth/code/verify",
        ]
      `)
    } finally {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  })

  test('signIn on a backend signs a new user in without the default access key, which Tempo ID refuses after it spent the code, and still sends an access key of the call', async () => {
    const requests: string[] = []
    const server = Http.createServer((request, response) => {
      let body = ''
      request.on('data', (chunk) => {
        body += chunk
      })
      request.on('end', () => {
        const accessKey = new URLSearchParams(body).has('key_authorization')
        requests.push(
          `${request.method} ${request.url} ${accessKey ? 'with' : 'without'} an access key`,
        )
        response.setHeader('content-type', 'application/json')
        // Tempo ID grants a backend no access key for a user without a Tempo Account.
        if (accessKey) {
          response.statusCode = 400
          return response.end(
            JSON.stringify({
              error: 'invalid_request',
              error_description: 'No Tempo Account.',
              reason: 'rejected',
            }),
          )
        }
        const payload = {
          aud: 'client_acme',
          email: 'user@example.com',
          exp: Math.floor(Date.now() / 1000) + 600,
          iss: url,
          sub: 'user_1',
        }
        response.end(
          JSON.stringify({
            access_token: 'access-token',
            expires_in: 3600,
            id_token: `e30.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.c2ln`,
            token_type: 'Bearer',
          }),
        )
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'client_acme',
      clientSecret: 'client-secret',
      plugins: [email()],
      url,
    })
    const parameters = { code: '123456', email: 'user@example.com' }

    try {
      const signedIn = await accounts.email.signIn(parameters).then(
        (session) => session.user.id,
        (error: Accounts.RequestError) => error.reason,
      )
      const named = await accounts.email
        .signIn({
          ...parameters,
          accessKey: { limits: [{ limit: '1', token: 'ousd' }] },
        })
        .then(
          (session) => session.user.id,
          (error: Accounts.RequestError) => error.reason,
        )

      expect({ named, requests, signedIn }).toMatchInlineSnapshot(`
        {
          "named": "rejected",
          "requests": [
            "POST /oauth2/token without an access key",
            "POST /oauth2/token with an access key",
          ],
          "signedIn": "user_1",
        }
      `)
    } finally {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  })

  test('Actions.email.signIn with a link sends no request once a change superseded it', async () => {
    const requests: string[] = []
    const error = await EmailActions.signIn(
      Accounts.from({
        chain: 42431,
        clientId: 'tempo-example-web',
        fetch: (input) => {
          requests.push(new URL(String(input)).pathname)
          return Promise.resolve(Response.json({}))
        },
        redirectUri: 'https://app.example.com/',
      }),
      {
        code: '123456',
        email: 'user@example.com',
        link: 'link',
        superseded: () => true,
      },
    ).catch((error: Error) => error.name)

    expect({ error, requests }).toMatchInlineSnapshot(`
      {
        "error": "Accounts.SupersededError",
        "requests": [],
      }
    `)
  })

  test('signIn throws RequestError with the status of the response, without signedIn, and keeps the session, when the success response without Tempo-Id-Signed-In holds no result', async () => {
    for (const body of [
      '{}',
      'null',
      '{"next":{"type":"page"}}',
      '{"result":{"type":"authorization"}}',
    ]) {
      const { accounts, close, requests } = await dropped({}, { body })

      try {
        const error = await accounts.email
          .signIn({ code: '123456', email: 'user@example.com' })
          .catch((error: unknown) => error)

        expect(error).toMatchInlineSnapshot(
          `[Accounts.RequestError: Invalid response: the sign-in response holds no result or no user. Check the instance's \`url\`, then sign in again.]`,
        )
        expect({
          requests,
          session: (await accounts.session.get())?.user,
          signedIn: (error as Accounts.RequestError).signedIn,
          status: (error as Accounts.RequestError).status,
        }).toMatchInlineSnapshot(`
          {
            "requests": [
              "POST /v1/auth/code/verify",
            ],
            "session": {
              "email": "user@example.com",
              "id": "user_1",
            },
            "signedIn": false,
            "status": 200,
          }
        `)
      } finally {
        await close()
      }
    }
  })

  test('signIn revokes the refresh token of a success response that holds tokens without their user', async () => {
    const { accounts, close, requests } = await dropped(
      {},
      {
        body: JSON.stringify({
          result: {
            authorization: {
              tokens: { access_token: 'access', refresh_token: 'refresh' },
              type: 'tokens',
            },
            type: 'authorization',
          },
        }),
      },
    )

    try {
      const error = await accounts.email
        .signIn({ code: '123456', email: 'user@example.com' })
        .catch((error: unknown) => error)

      expect((error as Error).name).toMatchInlineSnapshot(
        `"Accounts.RequestError"`,
      )
      expect(requests.slice(0, 2)).toMatchInlineSnapshot(`
        [
          "POST /v1/auth/code/verify",
          "POST /oauth2/revoke",
        ]
      `)
    } finally {
      await close()
    }
  })

  test('signIn marks the error signedIn, and ends the session, when the success response with Tempo-Id-Signed-In holds no result', async () => {
    const { accounts, close } = await dropped(
      { 'tempo-id-signed-in': 'true' },
      { body: '{}' },
    )

    try {
      const error = await accounts.email
        .signIn({ code: '123456', email: 'user@example.com' })
        .catch((error: unknown) => error)

      expect({
        session: await accounts.session.get(),
        signedIn: (error as Accounts.RequestError).signedIn,
        status: (error as Accounts.RequestError).status,
      }).toMatchInlineSnapshot(`
        {
          "session": undefined,
          "signedIn": true,
          "status": 200,
        }
      `)
    } finally {
      await close()
    }
  })

  test('sendCode and signIn throw RequestError with status 0 on a backend when the request receives no response', async () => {
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      clientSecret: 'client-secret',
      plugins: [email()],
      url: 'http://127.0.0.1:9',
    })

    const errors = await Promise.all([
      accounts.email
        .sendCode({ email: 'user@example.com', userIp: '203.0.113.1' })
        .catch((error: unknown) => error),
      accounts.email
        .signIn({ code: '123456', email: 'user@example.com' })
        .catch((error: unknown) => error),
    ])

    expect(
      errors.map((error) => [
        String(error),
        (error as Accounts.RequestError).signedIn,
        (error as Accounts.RequestError).status,
      ]),
    ).toMatchInlineSnapshot(`
      [
        [
          "Accounts.RequestError: The code request received no response. Check the connection, and request the code again.",
          false,
          0,
        ],
        [
          "Accounts.RequestError: The sign-in received no response. Check the connection, and sign in again. If the code is refused, request a new code.",
          false,
          0,
        ],
      ]
    `)
  })

  test('sendCode and signIn throw RequestError with status 0, on a page and on a backend, when Tempo ID sends no response, or no body, within 25 seconds', async () => {
    // Tempo ID accepts each request, and never answers it, or never ends its body.
    const server = Http.createServer((request, response) => {
      request.resume()
      if (request.headers['x-stall'] !== 'body') return
      response.writeHead(200, { 'content-type': 'application/json' })
      response.write('{"result":')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const create = (options: Pick<Accounts.from.Options, 'clientSecret'>) =>
      Accounts.create({
        accessKey: false,
        chain: 42431,
        clientId: 'tempo-example-web',
        plugins: [email()],
        store: Store.memory(),
        url: `http://127.0.0.1:${port}`,
        ...options,
      })
    const page = create({})
    const backend = create({ clientSecret: 'client-secret' })
    const stalled = Accounts.create({
      accessKey: false,
      chain: 42431,
      clientId: 'tempo-example-web',
      fetch: (input, init) =>
        fetch(input, {
          ...init,
          headers: {
            ...(init?.headers as Record<string, string>),
            'x-stall': 'body',
          },
        }),
      plugins: [email()],
      store: Store.memory(),
      url: `http://127.0.0.1:${port}`,
    })
    const address = 'user@example.com'
    const settled: Record<string, unknown> = {}
    const spent = await dropped(
      { 'tempo-id-signed-in': 'true' },
      { stall: true },
    )

    try {
      expect(
        (await spent.accounts.session.get())?.user?.id,
      ).toMatchInlineSnapshot(`"user_1"`)
      for (const [name, call] of Object.entries({
        'backend sendCode': backend.email.sendCode({ email: address }),
        'backend signIn': backend.email.signIn({
          code: '123456',
          email: address,
        }),
        'page sendCode': page.email.sendCode({ email: address }),
        'page signIn': page.email.signIn({ code: '123456', email: address }),
        'page signIn, body': stalled.email.signIn({
          code: '123456',
          email: address,
        }),
        'page signIn, spent': spent.accounts.email.signIn({
          code: '123456',
          email: address,
        }),
      }))
        void call.catch((error: Accounts.RequestError) => {
          settled[name] = [error.message, error.signedIn, error.status]
        })

      await expect
        .poll(() => Object.keys(settled).length, { timeout: 30_000 })
        .toBe(6)
      expect(settled).toMatchInlineSnapshot(`
        {
          "backend sendCode": [
            "The code request received no response. Check the connection, and request the code again.",
            false,
            0,
          ],
          "backend signIn": [
            "The sign-in received no response. Check the connection, and sign in again. If the code is refused, request a new code.",
            false,
            0,
          ],
          "page sendCode": [
            "The code request received no response. Check the connection, and request the code again.",
            false,
            0,
          ],
          "page signIn": [
            "The sign-in received no response. Check the connection, and sign in again. If the code is refused, request a new code.",
            false,
            0,
          ],
          "page signIn, body": [
            "The response ended before its body arrived. Check the connection, then retry the request.",
            false,
            0,
          ],
          "page signIn, spent": [
            "The sign-in response ended before its body arrived, so the code is spent. Check the connection, then request a new code.",
            true,
            0,
          ],
        }
      `)
      expect(await spent.accounts.session.get()).toMatchInlineSnapshot(
        `undefined`,
      )
    } finally {
      await spent.close()
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  }, 40_000)

  test('signIn drops the characters other than digits of a pasted code, on a page and on a backend, before its request', async () => {
    const codes: unknown[] = []
    // Records the code of each sign-in request, which then fails with a network error.
    const record = (async (input, init) => {
      const body = init?.body
      codes.push(
        body instanceof URLSearchParams
          ? body.get('code')
          : (JSON.parse(String(body)) as { code?: unknown }).code,
      )
      return fetch(input, init)
    }) satisfies typeof fetch
    const page = Accounts.create({
      chain: 42431,
      clientId: 'tempo-example-web',
      fetch: record,
      plugins: [email()],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    const backend = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      clientSecret: 'client-secret',
      fetch: record,
      plugins: [email()],
      url: 'http://127.0.0.1:9',
    })

    await Promise.allSettled([
      page.email.signIn({ code: ' 468 883\n', email: 'user@example.com' }),
      backend.email.signIn({ code: '468883.', email: 'user@example.com' }),
    ])

    expect(codes).toMatchInlineSnapshot(`
      [
        "468883",
        "468883",
      ]
    `)
  })

  // Signs `user_1` in on an instance whose server verifies each code as `user_2`, and answers a
  // revocation once `revoke` resolves, and a logout once `logout` does.
  async function switching(
    options: {
      logout?: Promise<void>
      revoke?: Promise<void>
      store?: ReturnType<typeof Store.memory>
    } = {},
  ) {
    const { logout, revoke, store = Store.memory() } = options
    const requests: string[] = []
    const claims = { email: 'second@example.com', sub: 'user_2' }
    const server = Http.createServer((request, response) => {
      requests.push(request.url!)
      request.resume()
      response.setHeader('content-type', 'application/json')
      if (request.url === '/oauth2/revoke')
        return void Promise.resolve(revoke).then(() => response.end('{}'))
      if (request.url === '/v1/auth/logout')
        return void Promise.resolve(logout).then(() => {
          requests.push('logout answered')
          response.end('{}')
        })
      if (request.url !== '/v1/auth/code/verify') return response.end('{}')
      const payload = {
        ...claims,
        aud: 'tempo-example-web',
        exp: Math.floor(Date.now() / 1000) + 600,
        iss: url,
      }
      response.end(
        JSON.stringify({
          result: {
            authorization: {
              tokens: {
                access_token: 'access-token-2',
                expires_in: 3600,
                id_token: `e30.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.c2ln`,
                refresh_token: 'refresh-token-2',
              },
              type: 'tokens',
            },
            type: 'authorization',
          },
          user: { id: claims.sub },
        }),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const key = `tempo-id:session:${JSON.stringify([url, 'tempo-example-web', 42431])}`
    await store.setItem(key, {
      state: {
        session: Session.from({
          accessToken: 'access-token-1',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token-1',
          user: { email: 'first@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const accounts = Accounts.create({
      account: false,
      chain: 42431,
      clientId: 'tempo-example-web',
      plugins: [email()],
      store,
      url,
    })
    await accounts.session.get()
    return {
      accounts,
      close: async () => {
        server.closeAllConnections()
        await new Promise((resolve) => server.close(resolve))
      },
      key,
      requests,
      signIn: () =>
        accounts.email.signIn({ code: '123456', email: claims.email }).then(
          (session) => session.user.id,
          (error: Error) => error.name,
        ),
      url,
    }
  }

  test('signIn that starts while a signOut without `everywhere` runs follows it, so a switch of accounts in one handler keeps the new session', async () => {
    const { accounts, close, requests, signIn } = await switching()
    try {
      // The code verifies either way, so a rejection here would spend it.
      const signingOut = accounts.signOut()
      const signedIn = await signIn()
      await signingOut

      expect({
        requests: requests.toSorted(),
        session: (await accounts.session.get())?.user.id,
        signedIn,
      }).toMatchInlineSnapshot(`
        {
          "requests": [
            "/oauth2/revoke",
            "/v1/auth/code/verify",
          ],
          "session": "user_2",
          "signedIn": "user_2",
        }
      `)
    } finally {
      await close()
    }
  })

  test("signIn that starts after another instance's signOut without `everywhere` follows it, also while a refresh delays the message of that signOut", async () => {
    const refreshed = Promise.withResolvers<void>()
    const verified = Promise.withResolvers<void>()
    const requests: string[] = []
    const claims = { email: 'next@example.com', sub: 'user_2' }
    const server = Http.createServer((request, response) => {
      requests.push(request.url!)
      request.resume()
      response.setHeader('content-type', 'application/json')
      const tokens = (name: string) => ({
        access_token: `${name}-access-token`,
        expires_in: 3600,
        refresh_token: `${name}-refresh-token`,
      })
      if (request.url === '/oauth2/token')
        return void refreshed.promise.then(() =>
          response.end(
            JSON.stringify({ ...tokens('refreshed'), token_type: 'Bearer' }),
          ),
        )
      if (request.url !== '/v1/auth/code/verify') return response.end('{}')
      const payload = {
        ...claims,
        aud: 'tempo-example-web',
        exp: Math.floor(Date.now() / 1000) + 600,
        iss: url,
      }
      void verified.promise.then(() =>
        response.end(
          JSON.stringify({
            result: {
              authorization: {
                tokens: {
                  ...tokens('next'),
                  id_token: `e30.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.c2ln`,
                },
                type: 'tokens',
              },
              type: 'authorization',
            },
            user: { id: claims.sub },
          }),
        ),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const store = Store.memory()
    await store.setItem(
      `tempo-id:session:${JSON.stringify([url, 'tempo-example-web', 42431])}`,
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
    const create = () =>
      Accounts.create({
        account: false,
        chain: 42431,
        clientId: 'tempo-example-web',
        plugins: [email()],
        store,
        url,
      })
    const [first, second] = [create(), create()]
    await Promise.all([first.session.get(), second.session.get()])

    try {
      // The refresh holds the lock, so the first instance takes in the sign-out only after it.
      const refreshing = first.session.refresh()
      await expect.poll(() => requests).toContain('/oauth2/token')
      const signingOut = second.signOut()
      await expect
        .poll(() => second.session.status.get().status)
        .toBe('signedOut')
      // The sign-in starts in a later millisecond than the sign-out's message.
      const at = Date.now()
      await expect.poll(() => Date.now()).toBeGreaterThan(at + 1)
      const signingIn = first.email
        .signIn({ code: '123456', email: claims.email })
        .then(
          (session) => session.user.id,
          (error: Error) => error.name,
        )
      await expect.poll(() => requests).toContain('/v1/auth/code/verify')
      refreshed.resolve()
      await Promise.all([refreshing, signingOut])
      await expect
        .poll(() => first.session.status.get().status)
        .toBe('signedOut')
      verified.resolve()

      expect(await signingIn).toMatchInlineSnapshot(`"user_2"`)
      // The second instance takes in the sign-in from its message.
      await expect
        .poll(() =>
          [first, second].map(
            (accounts) => accounts.session.status.get().session?.user.id,
          ),
        )
        .toEqual(['user_2', 'user_2'])
    } finally {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  })

  test('signIn that starts while a signOut with `everywhere` runs sends no code', async () => {
    const { accounts, close, requests, signIn } = await switching()
    try {
      const signingOut = accounts
        .signOut({ everywhere: true })
        .catch(() => undefined)
      const signedIn = await signIn()
      await signingOut

      expect({
        signedIn,
        verified: requests.includes('/v1/auth/code/verify'),
      }).toMatchInlineSnapshot(`
        {
          "signedIn": "Accounts.SupersededError",
          "verified": false,
        }
      `)
    } finally {
      await close()
    }
  })

  test('signIn sends the code once the logout of a signOut with `everywhere` settles, so its response ends no new Tempo ID session', async () => {
    const answer = Promise.withResolvers<void>()
    const { accounts, close, requests, signIn, url } = await switching({
      logout: answer.promise,
    })
    try {
      const signingOut = accounts.signOut({ everywhere: true })
      await expect.poll(() => requests.includes('/v1/auth/logout')).toBe(true)
      const signingIn = signIn()
      // Each round trip leaves the sign-in the time to send its own request.
      for (let index = 0; index < 5; index++) await fetch(`${url}/ping`)
      answer.resolve()
      const signedIn = await signingIn
      await signingOut

      expect({
        requests: requests.filter((path) => path !== '/ping'),
        session: (await accounts.session.get())?.user.id,
        signedIn,
      }).toMatchInlineSnapshot(`
        {
          "requests": [
            "/oauth2/revoke",
            "/v1/auth/logout",
            "logout answered",
            "/v1/auth/code/verify",
          ],
          "session": "user_2",
          "signedIn": "user_2",
        }
      `)
    } finally {
      await close()
    }
  })

  test('signIn sends no logout for a sign-in that another tab overtook with signOut with everywhere before the request that carries the code, so it ends no later sign-in of another app, and sends one after that request', async () => {
    /**
     * Starts `signIn` with `options` in one instance, signs out with `everywhere` in another
     * instance on the same store, such as another tab, once the first one's request waits at
     * Tempo ID, and then answers that request with a refusal. Returns the first instance's error
     * and the requests of both.
     */
    async function run(options: { link?: string | undefined }) {
      const answered = Promise.withResolvers<void>()
      const reached = Promise.withResolvers<void>()
      const requests: string[] = []
      const url = 'https://id.example.com'
      const store = Store.memory()
      await store.setItem(
        `tempo-id:session:${JSON.stringify([url, 'tempo-example-web', 42431])}`,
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
      const tab = (name: string) =>
        Accounts.create({
          chain: 42431,
          clientId: 'tempo-example-web',
          fetch: async (input) => {
            const { pathname } = new URL(
              input instanceof Request ? input.url : input,
            )
            requests.push(`${name} ${pathname}`)
            if (
              pathname !== '/v1/auth/code/verify' &&
              pathname !== '/v1/auth/passkey/options'
            )
              return Response.json({})
            reached.resolve()
            await answered.promise
            return Response.json({ error: 'invalid_request' }, { status: 400 })
          },
          plugins: [email()],
          store,
          url,
        })
      const accounts = tab('form')
      const other = tab('other')
      await Promise.all([accounts.session.get(), other.session.get()])

      const signingIn = accounts.email
        .signIn({
          accessKey: false,
          code: '123456',
          email: 'user@example.com',
          link: options.link,
        })
        .catch((error: Error) => error.name)
      await reached.promise
      await other.signOut({ everywhere: true })
      await expect
        .poll(() => accounts.session.status.get().status)
        .toBe('signedOut')
      answered.resolve()

      return { error: await signingIn, requests }
    }

    expect({
      code: await run({}),
      link: await run({ link: 'link' }),
    }).toMatchInlineSnapshot(`
      {
        "code": {
          "error": "Accounts.SupersededError",
          "requests": [
            "form /v1/auth/code/verify",
            "other /oauth2/revoke",
            "other /v1/auth/logout",
            "form /v1/auth/logout",
          ],
        },
        "link": {
          "error": "Accounts.SupersededError",
          "requests": [
            "form /v1/auth/passkey/options",
            "other /oauth2/revoke",
            "other /v1/auth/logout",
          ],
        },
      }
    `)
  })

  test('signIn that starts while a signOut waits for an earlier one sends the code once the later one empties the session', async () => {
    let release = () => {}
    const revoke = new Promise<void>((resolve) => {
      release = resolve
    })
    const { accounts, close, requests, signIn, url } = await switching({
      revoke,
    })
    try {
      const first = accounts.signOut()
      await signIn()
      const second = accounts.signOut()
      const signingIn = signIn()
      // Each round trip leaves the sign-in the time to send its own request.
      for (let index = 0; index < 5; index++) await fetch(`${url}/ping`)
      const verified = requests.filter((path) =>
        path.endsWith('/verify'),
      ).length
      release()
      const signedIn = await signingIn
      await Promise.all([first, second])

      expect({
        session: (await accounts.session.get())?.user.id,
        signedIn,
        verified,
      }).toMatchInlineSnapshot(`
        {
          "session": "user_2",
          "signedIn": "user_2",
          "verified": 1,
        }
      `)
    } finally {
      release()
      await close()
    }
  })

  test('signIn that follows a signOut clears its signed-out mark in a store that applies the mark late', async () => {
    const memory = Store.memory()
    let release = () => {}
    const applied = new Promise<void>((resolve) => {
      release = resolve
    })
    const store = Store.from({
      ...memory,
      async setItem(key, value, options) {
        if (key.endsWith(':signed-out')) await applied
        await memory.setItem(key, value, options)
      },
    })
    const { accounts, close, key, signIn } = await switching({ store })
    const unsubscribe = accounts.session.subscribe((session) => {
      if (session?.user.id === 'user_2') release()
    })
    try {
      const signingOut = accounts.signOut()
      const signedIn = await signIn()
      await signingOut

      expect({
        mark: await memory.getItem(`${key}:signed-out`),
        signedIn,
      }).toMatchInlineSnapshot(`
        {
          "mark": undefined,
          "signedIn": "user_2",
        }
      `)
    } finally {
      unsubscribe()
      release()
      await close()
    }
  })

  test('signIn after sendCode reads no store before its request outside a page, since sendCode loads the stored chain', async () => {
    const memory = Store.memory()
    const calls: string[] = []
    const store = Store.from({
      async getItem(key) {
        calls.push(`getItem ${key.split(']').at(-1) || 'session'}`)
        return memory.getItem(key)
      },
      removeItem: (key) => memory.removeItem(key),
      setItem: (key, value) => memory.setItem(key, value),
    })
    // Records each request, which then fails with a network error.
    const record = (async (input, init) => {
      calls.push(`fetch ${new URL(String(input)).pathname}`)
      return fetch(input, init)
    }) satisfies typeof fetch
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'tempo-example-web',
      fetch: record,
      plugins: [email()],
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.email
      .sendCode({ email: 'user@example.com' })
      .catch(() => undefined)
    calls.length = 0

    await accounts.email
      .signIn({ code: '123456', email: 'user@example.com', accessKey: false })
      .catch(() => undefined)

    expect(calls[0]).toMatchInlineSnapshot(`"fetch /v1/auth/code/verify"`)
  })

  test("signIn rejects with the store's error before any request without client authentication when the store's read fails, so the code stays valid", async () => {
    const memory = Store.memory()
    const store = Store.from({
      getItem: () => Promise.reject(new Error('Database unavailable.')),
      removeItem: (key) => memory.removeItem(key),
      setItem: (key, value) => memory.setItem(key, value),
    })
    const requests: string[] = []
    // Records each request, which then fails with a network error.
    const record = (async (input, init) => {
      requests.push(new URL(String(input)).pathname)
      return fetch(input, init)
    }) satisfies typeof fetch
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'tempo-example-web',
      fetch: record,
      plugins: [email()],
      store,
      url: 'http://127.0.0.1:9',
    })

    const error = await accounts.email
      .signIn({ code: '123456', email: 'user@example.com' })
      .catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(`[Error: Database unavailable.]`)
    expect(requests).toMatchInlineSnapshot(`[]`)
  })

  test('signIn sends its request on the stored chain when a chain listener throws at the load of the stored selection', async () => {
    const store = Store.memory()
    await store.setItem(
      `tempo-id:session:${JSON.stringify(['http://127.0.0.1:9', 'tempo-example-web', 42431])}:chain`,
      4217,
    )
    const requests: string[] = []
    // Records each request, which then fails with a network error.
    const record = (async (input, init) => {
      requests.push(new URL(String(input)).pathname)
      return fetch(input, init)
    }) satisfies typeof fetch
    // The listener's error reports as an uncaught exception.
    const uncaught: unknown[] = []
    const report = (error: unknown) => uncaught.push(error)
    process.on('uncaughtException', report)
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'tempo-example-web',
      fetch: record,
      plugins: [email()],
      store,
      url: 'http://127.0.0.1:9',
    })
    accounts.chain.subscribe(() => {
      throw new Error('Listener failed.')
    })

    const error = await accounts.email
      .signIn({ code: '123456', email: 'user@example.com' })
      .catch((error: unknown) => error)
    process.off('uncaughtException', report)

    expect(error).toBeInstanceOf(Accounts.RequestError)
    expect(requests).toMatchInlineSnapshot(`
      [
        "/v1/auth/code/verify",
      ]
    `)
    expect(accounts.chain.get()).toMatchInlineSnapshot(`4217`)
    expect(uncaught).toMatchInlineSnapshot(`
      [
        [Error: Listener failed.],
      ]
    `)
  })

  test("signIn reads a code in full-width or Arabic-Indic digits, as a keyboard of the user's script types it, as its ASCII digits, on a page and on a backend", async () => {
    const codes: unknown[] = []
    // Records the code of each sign-in request, which then fails with a network error.
    const record = (async (input, init) => {
      const body = init?.body
      codes.push(
        body instanceof URLSearchParams
          ? body.get('code')
          : (JSON.parse(String(body)) as { code?: unknown }).code,
      )
      return fetch(input, init)
    }) satisfies typeof fetch
    const page = Accounts.create({
      chain: 42431,
      clientId: 'tempo-example-web',
      fetch: record,
      plugins: [email()],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    const backend = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      clientSecret: 'client-secret',
      fetch: record,
      plugins: [email()],
      url: 'http://127.0.0.1:9',
    })

    const reasons = await Promise.all(
      [
        page.email.signIn({ code: '４６８ ８８３', email: 'user@example.com' }),
        page.email.signIn({ code: '٤٦٨٨٨٣', email: 'user@example.com' }),
        backend.email.signIn({ code: '۴۶۸۸۸۳', email: 'user@example.com' }),
      ].map((promise) =>
        promise.then(
          () => undefined,
          (error: Accounts.RequestError) => error.reason ?? error.code,
        ),
      ),
    )

    expect({ codes, reasons }).toMatchInlineSnapshot(`
      {
        "codes": [
          "468883",
          "468883",
          "468883",
        ],
        "reasons": [
          "server_error",
          "server_error",
          "server_error",
        ],
      }
    `)
  })

  test('signIn refuses a limit above 256 bits before it sends the code', async () => {
    const paths: string[] = []
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'tempo-example-web',
      fetch(input, init) {
        paths.push(
          new URL(input instanceof Request ? input.url : input).pathname,
        )
        return fetch(input, init)
      },
      plugins: [email()],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    const error = await accounts.email
      .signIn({
        accessKey: { limits: [{ limit: 2n ** 256n, token: 'ousd' }] },
        code: '123456',
        email: 'user@example.com',
      })
      .catch((error: Accounts.RequestError) => ({
        field: error.field,
        reason: error.reason,
        status: error.status,
      }))

    expect(paths).toMatchInlineSnapshot('[]')
    expect(error).toMatchInlineSnapshot(`
      {
        "field": "accessKey.limits.0.limit",
        "reason": "invalid_field",
        "status": 0,
      }
    `)
  })

  test('signIn refuses a code without exactly 6 digits with invalid_field and status 0, on a page and on a backend, before any request or prompt', async () => {
    const paths: string[] = []
    // Records the path of each request, which then fails with a network error.
    const record = (async (input, init) => {
      paths.push(new URL(input instanceof Request ? input.url : input).pathname)
      return fetch(input, init)
    }) satisfies typeof fetch
    const page = Accounts.create({
      chain: 42431,
      clientId: 'tempo-example-web',
      fetch: record,
      plugins: [email()],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    const backend = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      clientSecret: 'client-secret',
      fetch: record,
      plugins: [email()],
      url: 'http://127.0.0.1:9',
    })

    const errors = await Promise.all(
      [
        page.email.signIn({ code: '', email: 'user@example.com' }),
        page.email.signIn({ code: '46888', email: 'user@example.com' }),
        // With `link`, a typo would otherwise prompt for the passkey before the code is refused.
        page.email.signIn({
          code: '4688831',
          email: 'user@example.com',
          link: 'link',
        }),
        backend.email.signIn({ code: 'abc', email: 'user@example.com' }),
      ].map((promise) =>
        promise.then(
          () => undefined,
          (error: Accounts.RequestError) => ({
            field: error.field,
            message: error.message,
            reason: error.reason,
            signedIn: error.signedIn,
            status: error.status,
          }),
        ),
      ),
    )

    expect({ errors, paths }).toMatchInlineSnapshot(`
      {
        "errors": [
          {
            "field": "code",
            "message": "Invalid \`code\`: it holds 0 digits. Pass the 6 digits of the emailed code.",
            "reason": "invalid_field",
            "signedIn": false,
            "status": 0,
          },
          {
            "field": "code",
            "message": "Invalid \`code\`: it holds 5 digits. Pass the 6 digits of the emailed code.",
            "reason": "invalid_field",
            "signedIn": false,
            "status": 0,
          },
          {
            "field": "code",
            "message": "Invalid \`code\`: it holds 7 digits. Pass the 6 digits of the emailed code.",
            "reason": "invalid_field",
            "signedIn": false,
            "status": 0,
          },
          {
            "field": "code",
            "message": "Invalid \`code\`: it holds 0 digits. Pass the 6 digits of the emailed code.",
            "reason": "invalid_field",
            "signedIn": false,
            "status": 0,
          },
        ],
        "paths": [],
      }
    `)
  })

  test('refuses an origin before either call reads the store or resolves the access key', async () => {
    const memory = Store.memory()
    const reads: string[] = []
    const store = Store.from({
      ...memory,
      getItem(key) {
        reads.push(key)
        return memory.getItem(key)
      },
    })
    const create = () =>
      Accounts.create({
        clientId: 'https://app.example.com',
        plugins: [email()],
        store,
      })
    const address = 'user@example.com'

    const reasons = await Promise.all(
      [
        create().email.sendCode({ email: address }),
        create().email.signIn({
          accessKey() {
            throw new Error('No access key configured.')
          },
          code: '123456',
          email: address,
        }),
      ].map((call) =>
        call.catch((error: unknown) =>
          error instanceof Accounts.RequestError ? error.reason : 'unexpected',
        ),
      ),
    )

    expect({ reads: reads.length, reasons }).toMatchInlineSnapshot(`
      {
        "reads": 0,
        "reasons": [
          "rejected",
          "rejected",
        ],
      }
    `)
  })

  test('sendCode and signIn refuse a third-party client ID with rejected and status 400, before any request', async () => {
    const paths: string[] = []
    // Records the path of each request, which then fails with a network error.
    const record = (async (input, init) => {
      paths.push(new URL(input instanceof Request ? input.url : input).pathname)
      return fetch(input, init)
    }) satisfies typeof fetch
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com/client.json',
      fetch: record,
      plugins: [email()],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    const errors = await Promise.all(
      [
        accounts.email.sendCode({ email: 'user@example.com' }),
        accounts.email.signIn({ code: '123456', email: 'user@example.com' }),
      ].map((promise) =>
        promise.then(
          () => undefined,
          (error: Accounts.RequestError) => ({
            message: error.message,
            reason: error.reason,
            signedIn: error.signedIn,
            status: error.status,
          }),
        ),
      ),
    )

    expect({ errors, paths }).toMatchInlineSnapshot(`
      {
        "errors": [
          {
            "message": "Email sign-in refused: the client ID names a third-party app, which signs in only on an approval page. Sign in with \`dialog.signIn\` or \`redirect.signIn\`.",
            "reason": "rejected",
            "signedIn": false,
            "status": 400,
          },
          {
            "message": "Email sign-in refused: the client ID names a third-party app, which signs in only on an approval page. Sign in with \`dialog.signIn\` or \`redirect.signIn\`.",
            "reason": "rejected",
            "signedIn": false,
            "status": 400,
          },
        ],
        "paths": [],
      }
    `)
  })

  test('sendCode refuses the page origin, the client ID of a page without `clientId`, with a message that names `clientId`', async () => {
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'http://localhost:5173',
      plugins: [email()],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    const error = await accounts.email
      .sendCode({ email: 'user@example.com' })
      .catch((error: Accounts.RequestError) => error.message)

    expect(error).toMatchInlineSnapshot(
      `"Email sign-in refused: the client ID is an origin, which names a third-party app. Pass \`clientId\`, the ID of the app's first-party registration, or sign in with \`dialog.signIn\` or \`redirect.signIn\`."`,
    )
  })

  // A node of the ESTree of an example, with the fields that `unnamed` reads.
  type Node = {
    arguments?: unknown
    callee?: unknown
    computed?: unknown
    end: number
    key?: unknown
    name?: unknown
    properties?: unknown[] | undefined
    start: number
    type: string
    value?: unknown
  }

  // Each node of `value`, depth first, `value` itself first.
  function nodes(value: unknown): Node[] {
    if (Array.isArray(value)) return value.flatMap(nodes)
    if (typeof value !== 'object' || value === null) return []
    const children = Object.values(value).flatMap(nodes)
    if (!('type' in value) || typeof value.type !== 'string') return children
    return [value as Node, ...children]
  }

  // Returns whether `code` adds the plugin to an `Accounts.create` call without a first-party client
  // ID: the call's options have no `clientId` property, or a literal third-party one, such as an
  // origin. A mention of `clientId` outside the options, such as in a comment, names none.
  function unnamed(code: string) {
    const text = (value: unknown) => {
      const [node] = nodes(value)
      return node && code.slice(node.start, node.end)
    }

    return nodes(parseAst(code, { lang: 'ts' })).some((call) => {
      if (call.type !== 'CallExpression') return false
      if (text(call.callee) !== 'Accounts.create') return false

      const [options] = nodes(call.arguments)
      if (options?.type !== 'ObjectExpression') return false
      const plugin = nodes(options).some(
        (node) =>
          node.type === 'CallExpression' && text(node.callee) === 'email',
      )
      if (!plugin) return false

      // Only the options' own properties, not those of a nested object, such as a plugin's options.
      const property = options.properties?.find((value) => {
        const [node] = nodes(value)
        if (node?.type !== 'Property' || node.computed !== false) return false
        const [key] = nodes(node.key)
        // An identifier key has a `name`, and a quoted one, such as `'clientId'`, a `value`.
        return (key?.name ?? key?.value) === 'clientId'
      })
      if (!property) return true
      const [value] = nodes(nodes(property)[0]?.value)
      // A value that the example reads at runtime, such as from the environment, names the app's own
      // registration.
      if (value?.type !== 'Literal' || typeof value.value !== 'string')
        return false
      // An instance with an empty client ID names the page origin in its place.
      return value.value === '' || ClientId.thirdParty(value.value)
    })
  }

  test('each TSDoc example that adds the plugin names a client ID, since sendCode refuses the page origin that an instance without one names', () => {
    const root = Path.join(import.meta.dirname, '..')
    const files = Fs.readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'))
      .sort()

    // Each `ts` fence of a TSDoc comment, without the comment's `*` prefix.
    const examples = files.flatMap((file) => {
      const source = Fs.readFileSync(Path.join(root, file), 'utf8')
      const fences = source.matchAll(/^\s*\* ```ts\n([\s\S]*?)^\s*\* ```$/gm)
      return [...fences].map((fence) => ({
        code: fence[1]!.replace(/^\s*\* ?/gm, ''),
        file,
      }))
    })

    // Some examples are a function's body, which parses as no module, so only those that call the
    // plugin are parsed.
    expect(
      examples
        .filter(
          (example) => /\bemail\(/.test(example.code) && unnamed(example.code),
        )
        .map((example) => example.file),
    ).toMatchInlineSnapshot(`[]`)
  })

  test.each([
    {
      code: "Accounts.create({ clientId: 'example-app', plugins: [email()] })",
      unnamed: false,
    },
    {
      code: "Accounts.create({ clientId: 'example-app', plugins: [email({ fetch })] })",
      unnamed: false,
    },
    {
      code: 'Accounts.create({ clientId: process.env.CLIENT_ID, plugins: [email()] })',
      unnamed: false,
    },
    {
      code: "Accounts.create({ 'clientId': 'example-app', plugins: [email()] })",
      unnamed: false,
    },
    {
      code: "Accounts.create({ clientId: 'example-app' })\nAccounts.create({ plugins: [passkey()] })",
      unnamed: false,
    },
    { code: 'Accounts.create({ plugins: [email()] })', unnamed: true },
    { code: 'Accounts.create({ plugins: [email({ fetch })] })', unnamed: true },
    {
      code: 'Accounts.create({ plugins: [enabled && email()] })',
      unnamed: true,
    },
    {
      code: '// Pass `clientId`.\nAccounts.create({ plugins: [email()] })',
      unnamed: true,
    },
    {
      code: "const clientId = 'example-app'\nAccounts.create({ plugins: [email()] })",
      unnamed: true,
    },
    {
      code: "Accounts.create({ clientId: 'example-app' })\nAccounts.create({ plugins: [email()] })",
      unnamed: true,
    },
    {
      code: "Accounts.create({ plugins: [email()], store: { clientId: 'example-app' } })",
      unnamed: true,
    },
    {
      code: "Accounts.create({ clientId: '', plugins: [email()] })",
      unnamed: true,
    },
    {
      code: "Accounts.create({ clientId: 'https://app.example.com', plugins: [email()] })",
      unnamed: true,
    },
    {
      code: "Accounts.create({ clientId: 'app_123', plugins: [email()] })",
      unnamed: true,
    },
    {
      code: "Accounts.create({ clientId: 'cli:example', plugins: [email()] })",
      unnamed: true,
    },
  ])(
    'the check of TSDoc examples reads $code as unnamed: $unnamed',
    ({ code, unnamed: expected }) => {
      const result = unnamed(code)

      expect(result).toBe(expected)
    },
  )

  test.each([
    { code: null },
    { code: { toString: null } },
    { code: ['123', '456'] },
    { code: 123456 },
  ])(
    'signIn refuses a non-string code (%j) before verification',
    async ({ code }) => {
      const accounts = create()

      const error = await accounts.email
        .signIn({ code: code as never, email: 'user@example.com' })
        .catch((error: unknown) => error)

      expect(error instanceof Accounts.RequestError).toMatchInlineSnapshot(
        `true`,
      )
      if (!(error instanceof Accounts.RequestError)) throw error
      expect(error.field).toMatchInlineSnapshot(`"code"`)
      expect(error.reason).toMatchInlineSnapshot(`"invalid_field"`)
      expect(error.status).toMatchInlineSnapshot(`0`)
    },
  )

  test('signIn on an instance that loaded the stored refusals sends no chain that another instance on the same store refused since', async () => {
    // Tempo ID refuses the chain of the account's view as unlisted, and signs in without it.
    const verifies: string[] = []
    const claims = { email: 'user@example.com', sub: 'user_1' }
    const idToken = () =>
      [
        'e30',
        Buffer.from(
          JSON.stringify({
            ...claims,
            aud: 'tempo-example-web',
            exp: Math.floor(Date.now() / 1000) + 600,
            iss: `http://127.0.0.1:${port}`,
          }),
        ).toString('base64url'),
        'c2ln',
      ].join('.')
    const server = Http.createServer((request, response) => {
      let body = ''
      request.on('data', (chunk) => (body += chunk))
      request.on('end', () => {
        response.setHeader('content-type', 'application/json')
        if (request.url !== '/v1/auth/code/verify') return response.end('{}')
        const json = JSON.parse(body) as { account?: { chain: number } }
        verifies.push(json.account ? 'chain' : 'no chain')
        if (json.account) {
          response.statusCode = 400
          return response.end(
            JSON.stringify({
              error: 'invalid_request',
              field: 'account.chain',
              reason: 'invalid_field',
            }),
          )
        }
        response.end(
          JSON.stringify({
            result: {
              authorization: {
                tokens: {
                  access_token: crypto.randomUUID(),
                  expires_in: 3600,
                  id_token: idToken(),
                  refresh_token: crypto.randomUUID(),
                },
                type: 'tokens',
              },
              type: 'authorization',
            },
            user: { id: claims.sub },
          }),
        )
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const store = Store.memory()
    const [first, second] = [0, 1].map(() =>
      Accounts.create({
        accessKey: false,
        chain: 42431,
        clientId: 'tempo-example-web',
        plugins: [email()],
        store,
        url: `http://127.0.0.1:${port}`,
      }),
    )
    try {
      // Both instances load the stored refusals at the code request, before either sign-in.
      await Promise.all(
        [first!, second!].map((accounts) =>
          accounts.email.sendCode({ email: claims.email }),
        ),
      )
      await first!.email.signIn({ code: '123456', email: claims.email })
      verifies.length = 0

      await second!.email.signIn({ code: '123456', email: claims.email })

      expect(verifies).toMatchInlineSnapshot(`
        [
          "no chain",
        ]
      `)
    } finally {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  })

  test('signIn sends no chain that Tempo ID refused as unlisted in an earlier sign-in with a wrong code', async () => {
    // Tempo ID refuses the unlisted chain before it reads the code, then refuses the code.
    const verifies: string[] = []
    const server = Http.createServer((request, response) => {
      let body = ''
      request.on('data', (chunk) => (body += chunk))
      request.on('end', () => {
        const json = JSON.parse(body) as { account?: { chain: number } }
        verifies.push(json.account ? 'chain' : 'no chain')
        response.setHeader('content-type', 'application/json')
        response.statusCode = json.account ? 400 : 401
        response.end(
          JSON.stringify(
            json.account
              ? {
                  error: 'invalid_request',
                  field: 'account.chain',
                  reason: 'invalid_field',
                }
              : { error: 'invalid_grant', reason: 'invalid_code' },
          ),
        )
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const store = Store.memory()
    const create = () =>
      Accounts.create({
        accessKey: false,
        chain: 1337,
        clientId: 'tempo-example-web',
        plugins: [email()],
        store,
        url: `http://127.0.0.1:${port}`,
      })
    const signIn = (accounts: ReturnType<typeof create>) =>
      accounts.email
        .signIn({ code: '123456', email: 'user@example.com' })
        .catch((error: Accounts.RequestError) => error.reason)
    const [first, second] = [create(), create()]
    try {
      const reasons = [
        await signIn(first),
        await signIn(first),
        await signIn(second),
      ]

      expect({ reasons, verifies }).toMatchInlineSnapshot(`
        {
          "reasons": [
            "invalid_code",
            "invalid_code",
            "invalid_code",
          ],
          "verifies": [
            "chain",
            "no chain",
            "no chain",
            "no chain",
          ],
        }
      `)
    } finally {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  })

  test('signIn with a wrong code rejects after the store holds the refusal of the unlisted chain', async () => {
    const server = Http.createServer((request, response) => {
      let body = ''
      request.on('data', (chunk) => (body += chunk))
      request.on('end', () => {
        response.setHeader('content-type', 'application/json')
        if (request.url === '/ping') return response.end('{}')
        const { account } = JSON.parse(body) as { account?: { chain: number } }
        response.statusCode = account ? 400 : 401
        response.end(
          JSON.stringify(
            account
              ? {
                  error: 'invalid_request',
                  field: 'account.chain',
                  reason: 'invalid_field',
                }
              : { error: 'invalid_grant', reason: 'invalid_code' },
          ),
        )
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const order: string[] = []
    const memory = Store.memory()
    const accounts = Accounts.create({
      accessKey: false,
      chain: 1337,
      clientId: 'tempo-example-web',
      plugins: [email()],
      // A store whose write takes longer than the request without the chain.
      store: Store.from({
        getItem: (key) => memory.getItem(key),
        removeItem: (key) => memory.removeItem(key),
        async setItem(key, value, options) {
          for (let index = 0; index < 10; index++) await fetch(`${url}/ping`)
          await memory.setItem(key, value, options)
          order.push('saved')
        },
      }),
      url,
    })

    try {
      await accounts.email
        .signIn({ code: '123456', email: 'user@example.com' })
        .catch((error: Accounts.RequestError) => order.push(error.reason!))

      expect(order).toMatchInlineSnapshot(`
        [
          "saved",
          "invalid_code",
        ]
      `)
    } finally {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  })

  test('signIn in a tab that sent a code before another tab met the refusal of the chain sends no chain, on a store without connect', async () => {
    // The two instances stand for two tabs on the default store, which has no `connect`. A browser
    // worker has `WorkerGlobalScope` and the `location` of its script, so the instances run as on a
    // page.
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import * as Accounts from './Accounts.ts'",
          "import { email } from './plugins/email.ts'",
          "import * as Store from './Store.ts'",
          'globalThis.WorkerGlobalScope = class {}',
          "globalThis.location = new URL('https://app.example/worker.js')",
          'const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url")',
          "const user = { email: 'user@example.com', sub: 'user_1' }",
          'const verifies = []',
          '// Tempo ID refuses the chain as unlisted, and signs in without it.',
          'const fetch = async (input, init) => {',
          '  const request = new Request(input, init)',
          "  if (new URL(request.url).pathname !== '/v1/auth/code/verify') return Response.json({})",
          '  const { account } = await request.json()',
          "  verifies.push(account ? 'chain' : 'no chain')",
          "  if (account) return Response.json({ error: 'invalid_request', field: 'account.chain', reason: 'invalid_field' }, { status: 400 })",
          "  const claims = { ...user, aud: 'tempo-example-web', exp: Math.floor(Date.now() / 1000) + 600, iss: 'http://127.0.0.1:9' }",
          "  const id_token = ['e30', encode(claims), 'c2ln'].join('.')",
          '  const tokens = { access_token: crypto.randomUUID(), expires_in: 3600, id_token, refresh_token: crypto.randomUUID() }',
          "  return Response.json({ result: { authorization: { tokens, type: 'tokens' }, type: 'authorization' }, user: { id: user.sub } })",
          '}',
          'const { getItem, removeItem, setItem } = Store.memory()',
          'const store = Store.from({ getItem, removeItem, setItem })',
          "const create = () => Accounts.create({ accessKey: false, chain: 1337, clientId: 'tempo-example-web', fetch, plugins: [email()], store, url: 'http://127.0.0.1:9' })",
          'const [first, second] = [create(), create()]',
          'await Promise.all([first, second].map((accounts) => accounts.email.sendCode({ email: user.email })))',
          "await first.email.signIn({ code: '123456', email: user.email })",
          "await second.email.signIn({ code: '123456', email: user.email })",
          'console.log(JSON.stringify(verifies))',
          'process.exit(0)',
        ].join('\n'),
        loader: 'ts',
        resolveDir: Path.resolve(import.meta.dirname, '..'),
      },
      write: false,
    })

    const result = ChildProcess.spawnSync(
      process.execPath,
      ['--input-type=module'],
      { encoding: 'utf8', input: output.outputFiles[0]!.text, timeout: 15_000 },
    )

    expect(JSON.parse(result.stdout)).toMatchInlineSnapshot(`
      [
        "chain",
        "no chain",
        "no chain",
      ]
    `)
  }, 20_000)

  test('sendCode sends its request from the chunks that a page loads with the plugin, so the code request waits for no chunk of the sign-in', async () => {
    // A page's bundler splits each dynamic import into chunks, which the browser fetches at the
    // import. The page loads the entry's chunks and their static imports before any call.
    const directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'accounts-'))
    const input = Path.join(directory, 'app.ts')
    const { output } = await (async () => {
      try {
        Fs.writeFileSync(
          input,
          [
            `import { email } from ${JSON.stringify(Path.join(import.meta.dirname, 'index.ts'))}`,
            'export const plugin = email()',
          ].join('\n'),
        )
        const build = await rolldown({
          input,
          onLog: () => undefined,
          platform: 'browser',
        })
        try {
          return await build.generate({ format: 'esm' })
        } finally {
          await build.close()
        }
      } finally {
        Fs.rmSync(directory, { force: true, recursive: true })
      }
    })()
    const chunks = new Map(
      output.flatMap((chunk) =>
        chunk.type === 'chunk' ? [[chunk.fileName, chunk] as const] : [],
      ),
    )
    const loaded = new Set<string>()
    const pending = [...chunks.values()]
      .filter((chunk) => chunk.isEntry)
      .map((chunk) => chunk.fileName)
    while (pending.length > 0) {
      const file = pending.pop()!
      if (loaded.has(file)) continue
      loaded.add(file)
      pending.push(...(chunks.get(file)?.imports ?? []))
    }
    const code = [...loaded].map((file) => chunks.get(file)?.code).join('\n')

    expect(
      ['/v1/auth/code', '/v1/auth/code/verify'].filter((path) =>
        code.includes(JSON.stringify(path)),
      ),
    ).toMatchInlineSnapshot(`
      [
        "/v1/auth/code",
      ]
    `)
  })

  describe.each([
    {
      module: '/actions/passkey.ts',
      name: 'the module that registers the passkey of a new user',
    },
    {
      module: '/internal/TempoAccount.ts',
      name: "the module that writes the session's account to the store",
    },
  ])('$name', ({ module }) => {
    // An instance from a bundle whose modules load as a page's chunks do, against a Tempo ID that
    // answers each code with the creation of a new user's passkey, or with `verified`. `remove`
    // deletes the chunk of `module`, as after a deploy, and `loaded` returns whether the instance
    // loaded it.
    async function bundled(verified?: (url: string) => object) {
      const requests: string[] = []
      const server = Http.createServer((request, response) => {
        request.resume()
        request.on('end', () => {
          requests.push(request.url!)
          response.writeHead(200, { 'content-type': 'application/json' })
          if (request.url !== '/v1/auth/code/verify') return response.end('{}')
          if (verified)
            return response.end(
              JSON.stringify(verified(`http://${request.headers.host}`)),
            )
          response.end(
            JSON.stringify({
              next: {
                options: {
                  publicKey: {
                    challenge: `0x${'11'.repeat(32)}`,
                    pubKeyCredParams: [{ alg: -7, type: 'public-key' }],
                    rp: { id: 'example.com', name: 'example.com' },
                    user: {
                      displayName: 'user@example.com',
                      id: 'dXNlcl8x',
                      name: 'user@example.com',
                    },
                  },
                },
                type: 'createOwner',
              },
              result: { type: 'signed_in' },
              tempo: [],
              user: { email: 'user@example.com', id: 'user_1' },
            }),
          )
        })
      })
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      )
      const { port } = server.address() as AddressInfo

      const directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'accounts-'))
      const input = Path.join(directory, 'app.ts')
      const source = (file: string) =>
        JSON.stringify(Path.join(import.meta.dirname, file))
      Fs.writeFileSync(
        input,
        [
          `export * as Accounts from ${source('../Accounts.ts')}`,
          `export * as Store from ${source('../Store.ts')}`,
          `export { email } from ${source('email.ts')}`,
        ].join('\n'),
      )
      const build = await rolldown({
        // Each dynamic import keeps a chunk of its own, as in the build of a larger app, whose
        // chunks the bundler cannot merge.
        experimental: { chunkOptimization: false },
        input,
        onLog: () => undefined,
        platform: 'node',
      })
      const { output } = await build.write({ dir: directory, format: 'esm' })
      await build.close()
      const chunk = output.find(
        (chunk) =>
          chunk.type === 'chunk' && chunk.facadeModuleId?.endsWith(module),
      )!
      const file = Path.join(directory, chunk.fileName)
      const mark = Symbol.for(directory)
      Fs.appendFileSync(
        file,
        `\nglobalThis[Symbol.for(${JSON.stringify(directory)})] = true\n`,
      )
      const app = (await import(
        /* @vite-ignore */ Path.join(directory, 'app.js')
      )) as {
        Accounts: typeof Accounts
        email: typeof email
        Store: typeof Store
      }

      const prompts: string[] = []
      const store = app.Store.memory()
      const accounts = app.Accounts.create({
        accessKey: { expiry: '1d', limits: [{ limit: '1', token: 'ousd' }] },
        chain: 42431,
        clientId: 'tempo-example-web',
        plugins: [
          app.email({
            createFn: () => {
              prompts.push('create')
              return Promise.reject(new Error('The user closed the prompt.'))
            },
          }),
        ],
        redirectUri: 'https://example.com/',
        store,
        url: `http://127.0.0.1:${port}`,
      })
      return {
        accounts,
        close: async () => {
          Reflect.deleteProperty(globalThis, mark)
          Fs.rmSync(directory, { force: true, recursive: true })
          server.closeAllConnections()
          await new Promise((resolve) => server.close(resolve))
        },
        loaded: () => Reflect.has(globalThis, mark),
        prompts,
        remove: () => Fs.rmSync(file),
        requests,
        store,
        url: `http://127.0.0.1:${port}`,
      }
    }

    test('loads at sendCode, so signIn prompts for the passkey with no load after the code', async () => {
      const { accounts, close, loaded, prompts, remove } = await bundled()

      try {
        await accounts.email.sendCode({ email: 'user@example.com' })
        await expect.poll(loaded).toBe(true)
        remove()
        await accounts.email
          .signIn({ code: '123456', email: 'user@example.com' })
          .catch(() => undefined)

        expect(prompts).toMatchInlineSnapshot(`
          [
            "create",
          ]
        `)
      } finally {
        await close()
      }
    })

    test('rejects signIn before its request when it fails to load, so the code stays valid', async () => {
      const { accounts, close, prompts, remove, requests } = await bundled()

      try {
        remove()
        await accounts.email.sendCode({ email: 'user@example.com' })
        const error = await accounts.email
          .signIn({ code: '123456', email: 'user@example.com' })
          .catch((error: NodeJS.ErrnoException) => error.code)

        expect({ error, prompts, requests }).toMatchInlineSnapshot(`
          {
            "error": "ERR_MODULE_NOT_FOUND",
            "prompts": [],
            "requests": [
              "/v1/auth/code",
            ],
          }
        `)
      } finally {
        await close()
      }
    })

    test('keeps the session of a user with a Tempo Account when it no longer loads after sendCode', async () => {
      const address = '0x1234567890123456789012345678901234567890'
      const { accounts, close, loaded, remove, requests } = await bundled(
        (url) => {
          const claims = {
            aud: 'tempo-example-web',
            email: 'user@example.com',
            exp: Math.floor(Date.now() / 1000) + 600,
            iss: url,
            sub: 'user_1',
          }
          return {
            result: {
              authorization: {
                tokens: {
                  access_token: 'access-token',
                  expires_in: 3600,
                  id_token: `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.c2ln`,
                  refresh_token: 'refresh-token',
                },
                type: 'tokens',
              },
              type: 'authorization',
            },
            tempo: [
              {
                address,
                config: {
                  chainId: 42431,
                  owners: [{ owner: address, type: 'webAuthn', weight: 1 }],
                  salt: `0x${'00'.repeat(32)}`,
                  threshold: 1,
                  version: '0x1',
                },
                realm: { id: 'default', name: 'Default' },
              },
            ],
            user: { id: claims.sub },
          }
        },
      )

      try {
        await accounts.email.sendCode({ email: 'user@example.com' })
        await expect.poll(loaded).toBe(true)
        remove()
        const session = await accounts.email.signIn({
          accessKey: false,
          code: '123456',
          email: 'user@example.com',
        })

        expect({ account: session.account?.address, requests })
          .toMatchInlineSnapshot(`
          {
            "account": "0x1234567890123456789012345678901234567890",
            "requests": [
              "/v1/auth/code",
              "/v1/auth/code/verify",
            ],
          }
        `)
      } finally {
        await close()
      }
    })

    test('signs in without it on a chain that Tempo ID refused as unlisted before', async () => {
      const { accounts, close, remove, requests, store, url } = await bundled(
        (url) => {
          const claims = {
            aud: 'tempo-example-web',
            email: 'user@example.com',
            exp: Math.floor(Date.now() / 1000) + 600,
            iss: url,
            sub: 'user_1',
          }
          return {
            result: {
              authorization: {
                tokens: {
                  access_token: 'access-token',
                  expires_in: 3600,
                  id_token: `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.c2ln`,
                  refresh_token: 'refresh-token',
                },
                type: 'tokens',
              },
              type: 'authorization',
            },
            user: { id: claims.sub },
          }
        },
      )

      try {
        remove()
        // Another instance on the store saved Tempo ID's refusal of the chain.
        await store.setItem(`tempo-id:unlisted:${url}`, {
          42431: Date.now() + 60_000,
        })
        await accounts.email.sendCode({ email: 'user@example.com' })
        const session = await accounts.email.signIn({
          accessKey: false,
          code: '123456',
          email: 'user@example.com',
        })

        expect({ account: session.account, requests }).toMatchInlineSnapshot(`
          {
            "account": undefined,
            "requests": [
              "/v1/auth/code",
              "/v1/auth/code/verify",
            ],
          }
        `)
      } finally {
        await close()
      }
    })

    test('rejects signIn with an access key before its request on a chain that Tempo ID refused as unlisted, since a new passkey account can return', async () => {
      const { accounts, close, remove, requests, store, url } = await bundled()

      try {
        remove()
        // Another instance on the store saved Tempo ID's refusal of the chain.
        await store.setItem(`tempo-id:unlisted:${url}`, {
          42431: Date.now() + 60_000,
        })
        await accounts.email.sendCode({ email: 'user@example.com' })
        const error = await accounts.email
          .signIn({ code: '123456', email: 'user@example.com' })
          .catch((error: NodeJS.ErrnoException) => error.code)

        expect({ error, requests }).toMatchInlineSnapshot(`
          {
            "error": "ERR_MODULE_NOT_FOUND",
            "requests": [
              "/v1/auth/code",
            ],
          }
        `)
      } finally {
        await close()
      }
    })
  })
})
