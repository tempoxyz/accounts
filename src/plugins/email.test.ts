/**
 * Runs the `email` plugin without Tempo ID: what `email.sendCode` and `email.signIn` throw for a
 * request without a response, in a browser and on a backend, and for a success response that ends
 * before its body.
 * @module
 */
import * as Fs from 'node:fs'
import * as Http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as Os from 'node:os'
import * as Path from 'node:path'
import { rolldown } from 'vite/rolldown'
import { parseAst } from 'vite/rolldown/parseAst'
import { describe, expect, test } from 'vite-plus/test'
import * as Accounts from '../Accounts.js'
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
  // the body it announced. Other requests receive an empty JSON object.
  async function dropped(headers: Record<string, string>) {
    const requests: string[] = []
    const server = Http.createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`)
      request.resume()
      request.on('end', () => {
        if (request.url !== '/v1/auth/code/verify') {
          response.writeHead(200, { 'content-type': 'application/json' })
          return response.end('{}')
        }
        response.writeHead(200, {
          ...headers,
          'content-length': '1024',
          'content-type': 'application/json',
        })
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

  describe('a repeated submit of the form', () => {
    const address = 'user@example.com'

    // An instance against a Tempo ID that spends each code at its first request, and answers no
    // submit before `answer`. `requests` holds the path of each submit.
    async function form() {
      const held = Promise.withResolvers<void>()
      const requests: string[] = []
      const spent = new Set<string>()
      const server = Http.createServer((request, response) => {
        let body = ''
        request.on('data', (chunk) => (body += chunk))
        request.on('end', () => {
          response.setHeader('content-type', 'application/json')
          if (!request.url!.startsWith('/v1/auth/code'))
            return response.end('{}')
          requests.push(request.url!)
          const { code } = JSON.parse(body) as { code?: string }
          if (!code) return void held.promise.then(() => response.end('{}'))
          if (spent.has(code)) {
            response.statusCode = 401
            return void held.promise.then(() =>
              response.end(
                JSON.stringify({
                  error: 'invalid_grant',
                  reason: 'invalid_code',
                }),
              ),
            )
          }
          spent.add(code)
          const claims = {
            aud: 'tempo-example-web',
            email: address,
            exp: Math.floor(Date.now() / 1000) + 600,
            iss: url,
            sub: 'user_1',
          }
          const signedIn = JSON.stringify({
            result: {
              authorization: {
                tokens: {
                  access_token: 'access-token',
                  expires_in: 3600,
                  id_token: `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.c2ln`,
                },
                type: 'tokens',
              },
              type: 'authorization',
            },
            user: { id: claims.sub },
          })
          void held.promise.then(() => response.end(signedIn))
        })
      })
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      )
      const { port } = server.address() as AddressInfo
      const url = `http://127.0.0.1:${port}`
      const accounts = Accounts.create({
        accessKey: false,
        chain: 42431,
        clientId: 'tempo-example-web',
        plugins: [email()],
        store: Store.memory(),
        url,
      })
      return {
        accounts,
        answer: () => held.resolve(),
        close: async () => {
          held.resolve()
          server.closeAllConnections()
          await new Promise((resolve) => server.close(resolve))
        },
        requests,
      }
    }

    // What a call returned: the user of its session, or the reason of its refusal.
    const outcome = (call: Promise<{ user: { id: string } }>) =>
      call.then(
        (session) => session.user.id,
        (error: Accounts.RequestError) => error.reason ?? error.name,
      )

    test('sends one code request for two calls of sendCode, and one sign-in for two calls of signIn, which both return the session', async () => {
      const { accounts, answer, close, requests } = await form()

      try {
        const sent = [0, 1].map(() =>
          accounts.email.sendCode({ email: address }),
        )
        await expect.poll(() => requests.length).toBeGreaterThan(0)
        answer()
        await Promise.all(sent)
        const outcomes = await Promise.all(
          [
            accounts.email.signIn({ code: '123456', email: address }),
            // An automatic submit can name the parameters in another order.
            accounts.email.signIn({ email: address, code: '123456' }),
          ].map(outcome),
        )

        expect({ outcomes, requests }).toMatchInlineSnapshot(`
          {
            "outcomes": [
              "user_1",
              "user_1",
            ],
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

    test('sends a request of its own for another code, for an access key function, and after a sign-out', async () => {
      const { accounts, answer, close, requests } = await form()

      try {
        const calls = [
          accounts.email.signIn({ code: '111111', email: address }),
          accounts.email.signIn({ code: '222222', email: address }),
          accounts.email.signIn({
            accessKey: () => undefined,
            code: '222222',
            email: address,
          }),
        ].map(outcome)
        const signedOut = accounts.signOut()
        calls.push(
          outcome(accounts.email.signIn({ code: '222222', email: address })),
        )
        await expect
          .poll(
            () => requests.filter((path) => path.endsWith('/verify')).length,
          )
          .toBe(4)
        answer()

        await Promise.all([...calls, signedOut])
      } finally {
        await close()
      }
    })

    test('sends a request of its own a second after a call that receives no answer', async () => {
      const { accounts, close, requests } = await form()

      try {
        const signIn = () =>
          outcome(accounts.email.signIn({ code: '123456', email: address }))
        const first = signIn()
        await expect.poll(() => requests.length).toBe(1)
        const calls = [first]
        await expect
          .poll(() => calls.push(signIn()) && requests.length, {
            timeout: 5_000,
          })
          .toBe(2)
        await close()

        await Promise.all(calls)
      } finally {
        await close().catch(() => undefined)
      }
    })
  })
})
