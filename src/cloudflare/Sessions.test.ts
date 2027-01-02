/**
 * Tests of `Sessions.durableObject` against the Durable Objects of `DurableObject.sessions` in
 * Miniflare, which runs workerd.
 * @module
 */
import * as Http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as Consumers from 'node:stream/consumers'
import * as Esbuild from 'esbuild'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { Address, Secp256k1 } from 'ox'
import { KeyAuthorization } from 'ox/tempo'
import { describe, expect, onTestFinished, test } from 'vite-plus/test'
import * as Dpop from '../internal/Dpop.js'

/**
 * Runs `contents` in the `fetch` of a Worker, with `accounts`, an instance whose `backend`
 * keeps its sessions in the Worker's Durable Objects, and `names`, the object names that it
 * reached. Returns the JSON that it returns. `config` is the source of the objects' configuration.
 */
async function run(
  contents: readonly string[],
  options: { config?: string | undefined } = {},
) {
  const { config = "() => ({ clientSecret: 'secret' })" } = options
  const output = await Esbuild.build({
    bundle: true,
    conditions: ['workerd', 'worker', 'browser'],
    external: ['cloudflare:workers'],
    format: 'esm',
    logLevel: 'silent',
    platform: 'browser',
    stdin: {
      contents: [
        "import * as Accounts from '../Accounts.ts'",
        "import { backend } from '../plugins/backend.ts'",
        "import { DurableObject, Sessions } from './index.ts'",
        'const dpop = async (jwk) => ({ jwk: { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }, privateKey: await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]) })',
        // `reset` ends the object's memory and its calls in progress, as a deployment does.
        `export class SESSIONS extends DurableObject.sessions(${config}) { reset() { this.ctx.abort('reset') } }`,
        'export default {',
        '  async fetch(request, env) {',
        '    const names = []',
        '    const namespace = {',
        '      getByName: (name) => (names.push(name), env.SESSIONS.getByName(name)),',
        '    }',
        '    const accounts = Accounts.create({',
        '      chain: 42431,',
        "      clientId: 'app',",
        "      clientSecret: 'secret',",
        '      plugins: [backend({ sessions: Sessions.durableObject(namespace) })],',
        "      redirectUri: 'https://app.example.com/callback',",
        "      url: 'http://127.0.0.1:9',",
        '    })',
        '    const error = (e) => ({ field: e.field, name: e.name, objects: names.length })',
        ...contents,
        '  },',
        '}',
        // `fail` makes each later read of the object's storage reject.
        "SESSIONS.prototype.fail = function () { this.ctx.storage.get = () => Promise.reject(new Error('storage failed')) }",
      ].join('\n'),
      loader: 'ts',
      resolveDir: import.meta.dirname,
    },
    write: false,
  })
  const miniflare = new Miniflare(
    convertV4MiniflareOptions({
      compatibilityDate: '2026-01-01',
      compatibilityFlags: ['nodejs_compat'],
      durableObjects: { SESSIONS: { className: 'SESSIONS', useSQLite: true } },
      modules: true,
      script: output.outputFiles[0]!.text,
    }),
  )
  onTestFinished(() => miniflare.dispose())
  const response = await miniflare.dispatchFetch('http://localhost/')
  return (await response.json()) as unknown
}

// Each test bundles a Worker and starts workerd for it, several at once, which outlasts the default
// timeout on a loaded machine.
describe('Sessions.durableObject', { timeout: 30_000 }, () => {
  test('POST /logout ends a session once when a pending cookie still names its ID', async () => {
    const result = await run([
      'const session = { accessToken: "access-token", expiresAt: Date.now() + 3600000, user: { email: "user@example.com", id: "user_1" } }',
      'const { id } = await accounts.backend.save({ session })',
      'const origin = "https://app.example.com"',
      'const cookie = `__Host-tempo-id.sid=${id}; __Host-tempo-id.pending=${id}`',
      'names.length = 0',
      'const response = await accounts.handler.fetch(new Request(`${origin}/api/auth/logout`, { headers: { cookie, origin }, method: "POST" }))',
      'return Response.json({ calls: names.length, signedIn: !!(await accounts.backend.get({ id })), status: response.status })',
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "calls": 1,
        "signedIn": false,
        "status": 204,
      }
    `)
  })

  test("behavior: `authenticate` answers 503 for a required page, and signed out for a silent one, when the object's storage fails", async () => {
    const result = await run([
      'const session = { accessToken: "access-token", expiresAt: Date.now() + 3600000, user: { email: "user@example.com", id: "user_1" } }',
      'const { id } = await accounts.backend.save({ session })',
      'const read = async (options) => {',
      '  const request = new Request("https://app.example.com/notes", { headers: { cookie: `__Host-tempo-id.sid=${id}`, "sec-fetch-mode": "navigate" } })',
      '  const result = await accounts.handler.authenticate(request, options)',
      '  return result.response?.status ?? result.type',
      '}',
      'const before = await read({})',
      "await env.SESSIONS.getByName(JSON.stringify(['app', id])).fail()",
      "return Response.json({ before, required: await read({}), silent: await read({ mode: 'silent' }) })",
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "before": "session",
        "required": 503,
        "silent": "signedOut",
      }
    `)
  })

  test('redeems with the Worker issuer and revokes once for concurrent sign-outs across issuer settings', async () => {
    const issuer = 'https://public.example.com'
    const revocations: string[] = []
    const server = Http.createServer((request, response) => {
      request.resume()
      if (request.url === '/oauth2/revoke') {
        revocations.push(request.url)
        response.end('{}')
        return
      }
      const claims = Buffer.from(
        JSON.stringify({
          aud: 'app',
          exp: Math.floor(Date.now() / 1000) + 600,
          iss: issuer,
          sub: 'user',
        }),
      ).toString('base64url')
      response.setHeader('content-type', 'application/json')
      response.end(
        JSON.stringify({
          access_token: 'access',
          expires_in: 600,
          id_token: `e30.${claims}.signature`,
          refresh_token: 'refresh',
        }),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    )
    const { port } = server.address() as AddressInfo
    const result = await run([
      'const create = (issuer) => Accounts.create({',
      "  clientId: 'app',",
      "  clientSecret: 'secret',",
      '  issuer,',
      '  plugins: [backend({ sessions: Sessions.durableObject(namespace) })],',
      "  redirectUri: 'https://app.example.com/callback',",
      `  url: 'http://127.0.0.1:${port}',`,
      '})',
      `const worker = create('${issuer}')`,
      'const { id, url } = await worker.backend.start({ accessKey: false, par: false })',
      "const state = new URL(url).searchParams.get('state')",
      'const session = await worker.backend.complete({ id, url: `https://app.example.com/callback?code=1&state=${state}` })',
      "const other = create('https://other.example.com')",
      'await Promise.all([worker.backend.end({ id }), other.backend.end({ id })])',
      'return Response.json(session.user.id)',
    ])
    expect(result).toMatchInlineSnapshot(`"user"`)
    expect(revocations).toMatchInlineSnapshot(`
      [
        "/oauth2/revoke",
      ]
    `)
  })

  test('behavior: sends one refresh for concurrent reads of Workers whose scopes differ', async () => {
    const refreshes: (string | undefined)[] = []
    const server = Http.createServer((request, response) => {
      refreshes.push(request.url)
      request.resume()
      response.setHeader('content-type', 'application/json')
      response.end(
        JSON.stringify({
          access_token: 'renewed',
          expires_in: 600,
          refresh_token: 'rotated',
        }),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    )
    const { port } = server.address() as AddressInfo

    const result = await run([
      'const create = (scope) => Accounts.create({',
      '  chain: 42431,',
      "  clientId: 'app',",
      "  clientSecret: 'secret',",
      '  plugins: [backend({ sessions: Sessions.durableObject(namespace) })],',
      '  scope,',
      `  url: 'http://127.0.0.1:${port}',`,
      '})',
      "const [page, admin] = [create('offline_access'), create('offline_access api:write')]",
      'const session = { accessToken: "access-token", expiresAt: Date.now(), refreshToken: "refresh-token", user: { email: "user@example.com", id: "user_1" } }',
      'const { id } = await page.backend.save({ session })',
      'const reads = await Promise.all([page, admin, page, admin].map((accounts) => accounts.backend.get({ id })))',
      'return Response.json(reads.map((value) => value?.accessToken ?? null))',
    ])

    expect({ refreshes, result }).toMatchInlineSnapshot(`
      {
        "refreshes": [
          "/oauth2/token",
        ],
        "result": [
          "renewed",
          "renewed",
          "renewed",
          "renewed",
        ],
      }
    `)
  })

  test('behavior: redeems the callback of a sealed start in the object, which holds no stored sign-in', async () => {
    const result = await run([
      'const sealing = Accounts.create({',
      '  chain: 42431,',
      "  clientId: 'app',",
      "  clientSecret: 'secret',",
      "  plugins: [backend({ secret: 'a-secret-of-at-least-32-characters!', sessions: Sessions.durableObject(namespace) })],",
      "  redirectUri: 'https://app.example.com/callback',",
      "  url: 'http://127.0.0.1:9',",
      '})',
      'const { id, sealed, url } = await sealing.backend.start({ accessKey: false, par: false })',
      'const objects = names.length',
      "const state = new URL(url).searchParams.get('state')",
      // Nothing listens at the URL, so the object's code exchange rejects without a response.
      'const completed = await sealing.backend',
      '  .complete({ id, sealed, url: `https://app.example.com/callback?code=1&state=${state}` })',
      '  .catch((e) => ({ name: e.name, status: e.status }))',
      'return Response.json({ completed, objects: [objects, names.length] })',
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "completed": {
          "name": "Accounts.RequestError",
          "status": 0,
        },
        "objects": [
          0,
          1,
        ],
      }
    `)
  })

  test('behavior: opens no object for a non-matching sealed callback, while consuming a matching refusal', async () => {
    const result = await run([
      "const secret = 'a-secret-of-at-least-32-characters!'",
      'const sealing = Accounts.create({',
      '  chain: 42431,',
      "  clientId: 'app',",
      "  clientSecret: 'secret',",
      '  plugins: [backend({ secret, sessions: Sessions.durableObject(namespace) })],',
      "  redirectUri: 'https://app.example.com/callback',",
      "  url: 'http://127.0.0.1:9',",
      '})',
      'const otherIssuer = Accounts.create({',
      '  chain: 42431,',
      "  clientId: 'app',",
      "  clientSecret: 'secret',",
      '  plugins: [backend({ secret, sessions: Sessions.durableObject(namespace) })],',
      "  redirectUri: 'https://app.example.com/callback',",
      "  url: 'http://127.0.0.1:10',",
      '})',
      'const first = await sealing.backend.start({ accessKey: false, par: false, prompt: "none" })',
      'const second = await sealing.backend.start({ accessKey: false, par: false })',
      "const firstState = new URL(first.url).searchParams.get('state')",
      "const secondState = new URL(second.url).searchParams.get('state')",
      // A multi-tab callback checks every sealed cookie, so non-matching tabs open no object.
      'const mismatched = await sealing.backend',
      '  .complete({ id: second.id, sealed: second.sealed, url: `https://app.example.com/callback?code=1&state=${firstState}` })',
      '  .catch((e) => ({ code: e.code, field: e.field, name: e.name, status: e.status }))',
      'const afterMismatch = names.length',
      'const missingState = await sealing.backend',
      "  .complete({ id: second.id, sealed: second.sealed, url: 'https://app.example.com/callback?code=1' })",
      '  .catch((e) => ({ code: e.code, field: e.field, name: e.name, status: e.status }))',
      'const afterMissingState = names.length',
      'const wrongIssuer = await otherIssuer.backend',
      '  .complete({ id: second.id, sealed: second.sealed, url: `https://app.example.com/callback?code=1&state=${secondState}` })',
      '  .catch((e) => ({ name: e.name }))',
      'const afterWrongIssuer = names.length',
      // A matching refusal still reaches the object so the sign-in is consumed once.
      'const refused = await sealing.backend',
      '  .complete({ id: first.id, sealed: first.sealed, url: `https://app.example.com/callback?error=login_required&state=${firstState}` })',
      '  .catch((e) => ({ code: e.code, name: e.name, status: e.status }))',
      'const afterRefusal = names.length',
      'const replayed = await sealing.backend',
      '  .complete({ id: first.id, sealed: first.sealed, url: `https://app.example.com/callback?code=1&state=${firstState}` })',
      '  .catch((e) => ({ name: e.name }))',
      // The second tab's matching callback still reaches its object to redeem.
      'const matched = await sealing.backend',
      '  .complete({ id: second.id, sealed: second.sealed, url: `https://app.example.com/callback?code=1&state=${secondState}` })',
      '  .catch((e) => ({ name: e.name, status: e.status }))',
      'return Response.json({ matched, mismatched, missingState, objects: [afterMismatch, afterMissingState, afterWrongIssuer, afterRefusal, names.length], refused, replayed, wrongIssuer })',
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "matched": {
          "name": "Accounts.RequestError",
          "status": 0,
        },
        "mismatched": {
          "code": "invalid_request",
          "field": "state",
          "name": "Accounts.RequestError",
          "status": 400,
        },
        "missingState": {
          "code": "invalid_request",
          "field": "state",
          "name": "Accounts.RequestError",
          "status": 400,
        },
        "objects": [
          0,
          0,
          0,
          1,
          3,
        ],
        "refused": {
          "code": "login_required",
          "name": "Accounts.RequestError",
          "status": 0,
        },
        "replayed": {
          "name": "Accounts.PendingNotFoundError",
        },
        "wrongIssuer": {
          "name": "Accounts.PendingNotFoundError",
        },
      }
    `)
  })

  test('behavior: refuses the callback of a sealed start in an object whose configuration names another scope, before the code exchange', async () => {
    const result = await run(
      [
        'const sealing = Accounts.create({',
        '  chain: 42431,',
        "  clientId: 'app',",
        "  clientSecret: 'secret',",
        "  plugins: [backend({ secret: 'a-secret-of-at-least-32-characters!', sessions: Sessions.durableObject(namespace) })],",
        "  redirectUri: 'https://app.example.com/callback',",
        "  url: 'http://127.0.0.1:9',",
        '})',
        'const { id, sealed, url } = await sealing.backend.start({ accessKey: false, par: false })',
        "const state = new URL(url).searchParams.get('state')",
        'const completed = await sealing.backend',
        '  .complete({ id, sealed, url: `https://app.example.com/callback?code=1&state=${state}` })',
        '  .catch((e) => ({ code: e.code, name: e.name, status: e.status }))',
        'return Response.json(completed)',
      ],
      { config: "() => ({ clientSecret: 'secret', scope: 'openid' })" },
    )

    expect(result).toMatchInlineSnapshot(`
      {
        "code": "invalid_request",
        "name": "Accounts.RequestError",
        "status": 400,
      }
    `)
  })

  test('behavior: refuses an `id` of `start` and `save` that is no session ID before it reaches an object', async () => {
    const result = await run([
      "const ids = ['a b', 'a'.repeat(2000)]",
      'const results = []',
      'for (const id of ids) {',
      '  names.length = 0',
      '  results.push(await accounts.backend.start({ id }).catch(error))',
      '  names.length = 0',
      '  results.push(',
      '    await accounts.backend',
      "      .save({ id, session: { accessToken: 'access-token', expiresAt: Date.now() + 3600000, user: { email: 'user@example.com', id: 'user_1' } } })",
      '      .catch(error),',
      '  )',
      '}',
      'return Response.json(results)',
    ])

    expect(result).toMatchInlineSnapshot(`
      [
        {
          "field": "id",
          "name": "Accounts.RequestError",
          "objects": 0,
        },
        {
          "field": "id",
          "name": "Accounts.RequestError",
          "objects": 0,
        },
        {
          "field": "id",
          "name": "Accounts.RequestError",
          "objects": 0,
        },
        {
          "field": "id",
          "name": "Accounts.RequestError",
          "objects": 0,
        },
      ]
    `)
  })

  test('behavior: returns undefined for a session whose access key expired before Tempo ID answers the revocation, which the object finishes', async () => {
    const events: string[] = []
    const read = Promise.withResolvers<void>()
    const server = Http.createServer((request, response) => {
      request.resume()
      if (request.url === '/oauth2/revoke') {
        events.push('revoke')
        // The answer waits until the Worker has the result of the read.
        void read.promise.then(() => {
          response.end()
          events.push('answered')
        })
        return
      }
      events.push(String(request.url).slice(1))
      read.resolve()
      response.end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    )
    const { port } = server.address() as AddressInfo
    const owner = Secp256k1.randomPrivateKey()
    const privateKey = Secp256k1.randomPrivateKey()
    const authorization = KeyAuthorization.from({
      address: Address.fromPublicKey(Secp256k1.getPublicKey({ privateKey })),
      chainId: 42431n,
      expiry: Math.floor(Date.now() / 1000) - 60,
      type: 'secp256k1',
    })
    const session = {
      accessKey: {
        account: Address.fromPublicKey(
          Secp256k1.getPublicKey({ privateKey: owner }),
        ),
        chainId: 42431,
        keyAuthorization: KeyAuthorization.toRpc(
          KeyAuthorization.from(authorization, {
            signature: Secp256k1.sign({
              payload: KeyAuthorization.getSignPayload(authorization),
              privateKey: owner,
            }),
          }),
        ),
        privateKey,
      },
      accessToken: 'access-token',
      expiresAt: Date.now() + 3_600_000,
      refreshToken: 'refresh-token',
      user: { email: 'user@example.com', id: 'user_1' },
    }

    await run([
      'const worker = Accounts.create({',
      "  clientId: 'app',",
      "  clientSecret: 'secret',",
      '  plugins: [backend({ sessions: Sessions.durableObject(namespace) })],',
      `  url: 'http://127.0.0.1:${port}',`,
      '})',
      `const { id } = await worker.backend.save({ session: ${JSON.stringify(session)} })`,
      'const read = await worker.backend.get({ id })',
      `await fetch(\`http://127.0.0.1:${port}/read-\${read}\`)`,
      'return Response.json(null)',
    ])
    await expect.poll(() => events.length).toBe(3)

    // The read returns first, so the answer never precedes it.
    expect(events.filter((event) => event !== 'revoke')).toMatchInlineSnapshot(`
      [
        "read-undefined",
        "answered",
      ]
    `)
  })

  test('behavior: refuses a relative callback URL and a non-session `id` of `complete` before reaching an object', async () => {
    const result = await run([
      'const results = []',
      'names.length = 0',
      'results.push(',
      '  await accounts.backend',
      "    .complete({ id: 'unknown-session', url: '/callback?code=1&state=s' })",
      '    .catch(error),',
      ')',
      'names.length = 0',
      'results.push(',
      '  await accounts.backend',
      "    .complete({ id: 'a b', url: 'https://app.example.com/callback?code=1&state=s' })",
      '    .catch(error),',
      ')',
      'return Response.json(results)',
    ])

    expect(result).toMatchInlineSnapshot(`
      [
        {
          "field": "url",
          "name": "Accounts.RequestError",
          "objects": 0,
        },
        {
          "name": "Accounts.PendingNotFoundError",
          "objects": 0,
        },
      ]
    `)
  })

  test('behavior: restores no session for a cookie or an `id` that is no session ID, without reaching an object', async () => {
    const result = await run([
      'const results = []',
      "for (const id of ['a b', 'eyJhbGciOiJFUzI1NiJ9.e30.c2ln']) {",
      '  const page = new Request("https://app.example.com/", { headers: { cookie: `__Host-tempo-id.sid=${id}` } })',
      '  names.length = 0',
      '  const restored = await accounts.session.get(page)',
      "  const route = await accounts.handler.fetch(new Request('https://app.example.com/api/auth/session', page))",
      '  await accounts.backend.get({ id })',
      "  await accounts.backend.fetch({ id, url: 'https://api.example.com/' })",
      '  await accounts.backend.end({ id })',
      '  results.push({ objects: names.length, restored: restored ?? null, route: await route.json() })',
      '}',
      'return Response.json(results)',
    ])

    expect(result).toMatchInlineSnapshot(`
      [
        {
          "objects": 0,
          "restored": null,
          "route": {
            "session": null,
          },
        },
        {
          "objects": 0,
          "restored": null,
          "route": {
            "session": null,
          },
        },
      ]
    `)
  })

  test('behavior: rejects a sign-in of an access key that the object refuses with the class of its error, as without Durable Objects', async () => {
    const result = await run([
      "const permissions = await import('../Permissions.ts')",
      'const refusal = await accounts.backend',
      "  .start({ accessKey: { expiry: '1d', limits: [{ limit: '100', token: 'nope' }] }, par: false })",
      '  .catch((e) => e)',
      'return Response.json({',
      '  instance: refusal instanceof permissions.TokenUnknownError,',
      '  message: refusal.message,',
      '  name: refusal.name,',
      '})',
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "instance": true,
        "message": "Unknown token "nope" on chain 42431. Name a token that the chain lists, such as "ousd", or pass its address.",
        "name": "Permissions.TokenUnknownError",
      }
    `)
  })

  test('behavior: an object throws the error of an access key that it refuses to a Worker of an earlier release, which sends no `permissionsErrors`', async () => {
    const result = await run([
      "const stub = env.SESSIONS.getByName(JSON.stringify(['app', 'older']))",
      'const refusal = await stub',
      '  .start({',
      "    accessKey: { expiry: '1d', limits: [{ limit: '100', token: 'nope' }] },",
      "    id: 'older',",
      '    par: false,',
      "    redirectUri: 'https://app.example.com/callback',",
      "    tempoIdUrl: 'http://127.0.0.1:9',",
      '  })',
      '  .catch((e) => e)',
      'return Response.json({',
      '  message: refusal.message,',
      '  name: refusal.name,',
      '  ok: refusal.ok,',
      '})',
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "message": "Permissions.TokenUnknownError: Unknown token "nope" on chain 4217. Name a token that the chain lists, such as "ousd", or pass its address.",
        "name": "Error",
      }
    `)
  })

  test("behavior: a sign-in requests the scope of the Worker's instance", async () => {
    const result = await run([
      'const scoped = Accounts.create({',
      '  chain: 42431,',
      "  clientId: 'app',",
      "  clientSecret: 'secret',",
      '  plugins: [backend({ sessions: Sessions.durableObject(namespace) })],',
      "  redirectUri: 'https://app.example.com/callback',",
      "  scope: 'offline_access api:read',",
      "  url: 'http://127.0.0.1:9',",
      '})',
      'const { url } = await scoped.backend.start({ par: false })',
      "return Response.json(new URL(url).searchParams.get('scope'))",
    ])

    expect(result).toMatchInlineSnapshot(
      `"openid email offline_access api:read"`,
    )
  })

  test("behavior: a sign-in requests the scope of `config`, or the Worker's instance's for a `config` that names it as `undefined`", async () => {
    const contents = [
      'const scoped = Accounts.create({',
      '  chain: 42431,',
      "  clientId: 'app',",
      "  clientSecret: 'secret',",
      '  plugins: [backend({ sessions: Sessions.durableObject(namespace) })],',
      "  redirectUri: 'https://app.example.com/callback',",
      "  scope: 'offline_access api:read',",
      "  url: 'http://127.0.0.1:9',",
      '})',
      'const { url } = await scoped.backend.start({ par: false })',
      "return Response.json(new URL(url).searchParams.get('scope'))",
    ]

    const result = await Promise.all([
      run(contents, {
        config:
          "() => ({ clientSecret: 'secret', scope: 'offline_access api:write' })",
      }),
      run(contents, {
        config:
          "() => ({ clientSecret: 'secret', scope: undefined, url: undefined })",
      }),
    ])

    expect(result).toMatchInlineSnapshot(`
      [
        "openid email offline_access api:write",
        "openid email offline_access api:read",
      ]
    `)
  })

  test("behavior: each sign-in under one session ID requests the scope of its own Worker's instance", async () => {
    const result = await run([
      'const create = (scope) => Accounts.create({',
      '  chain: 42431,',
      "  clientId: 'app',",
      "  clientSecret: 'secret',",
      '  plugins: [backend({ sessions: Sessions.durableObject(namespace) })],',
      "  redirectUri: 'https://app.example.com/callback',",
      '  scope,',
      "  url: 'http://127.0.0.1:9',",
      '})',
      "const [page, admin] = [create('offline_access'), create('offline_access api:write')]",
      "const id = 'session_1'",
      "const scope = async (accounts) => new URL((await accounts.backend.start({ id, par: false })).url).searchParams.get('scope')",
      // The sign-in of `page` reaches the object first, which then outlives it.
      'return Response.json({ page: await scope(page), admin: await scope(admin) })',
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "admin": "openid email offline_access api:write",
        "page": "openid email offline_access",
      }
    `)
  })

  test('behavior: redeems the callback of a sealed start in an object that a Worker of another scope reached first', async () => {
    const result = await run([
      'const create = (scope) => Accounts.create({',
      '  chain: 42431,',
      "  clientId: 'app',",
      "  clientSecret: 'secret',",
      "  plugins: [backend({ secret: 'a-secret-of-at-least-32-characters!', sessions: Sessions.durableObject(namespace) })],",
      "  redirectUri: 'https://app.example.com/callback',",
      '  scope,',
      "  url: 'http://127.0.0.1:9',",
      '})',
      "const [page, admin] = [create('offline_access'), create('offline_access api:write')]",
      "const id = 'session_1'",
      'await page.backend.get({ id })',
      'const { sealed, url } = await admin.backend.start({ accessKey: false, id, par: false })',
      "const state = new URL(url).searchParams.get('state')",
      // Nothing listens at the URL, so a redeemed code rejects without a response.
      'const completed = await admin.backend',
      '  .complete({ id, sealed, url: `https://app.example.com/callback?code=1&state=${state}` })',
      '  .catch((e) => ({ code: e.code, name: e.name, status: e.status }))',
      'return Response.json(completed)',
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "code": "server_error",
        "name": "Accounts.RequestError",
        "status": 0,
      }
    `)
  })

  test("behavior: restores a session from objects of a class without `config`, which use the instance's Tempo ID and scope", async () => {
    const contents = [
      'const app = Accounts.create({',
      '  chain: 42431,',
      "  clientId: 'https://app.example.com',",
      '  plugins: [backend({ sessions: Sessions.durableObject(namespace) })],',
      "  redirectUri: 'https://app.example.com/callback',",
      "  scope: 'offline_access api:read',",
      "  url: 'http://127.0.0.1:9',",
      '})',
      'const started = new URL((await app.backend.start({ par: false })).url)',
      'const session = { accessToken: "access-token", expiresAt: Date.now() + 3600000, user: { email: "user@example.com", id: "user_1" } }',
      'const { id } = await app.backend.save({ session })',
      'const page = new Request("https://app.example.com/", { headers: { cookie: `__Host-tempo-id.sid=${id}` } })',
      'names.length = 0',
      'const restored = await app.session.get(page).then((value) => value.user.email, (e) => `${e.name}: ${e.message}`)',
      'return Response.json({',
      '  authorize: started.origin + started.pathname,',
      "  clientId: started.searchParams.get('client_id'),",
      '  objects: names.length,',
      '  restored,',
      "  scope: started.searchParams.get('scope'),",
      '})',
    ]

    const result = await run(contents, { config: '' })

    expect(result).toMatchInlineSnapshot(`
      {
        "authorize": "http://127.0.0.1:9/oauth2/authorize",
        "clientId": "https://app.example.com",
        "objects": 1,
        "restored": "user@example.com",
        "scope": "openid email offline_access api:read",
      }
    `)
  })

  test('behavior: an object of a class without `config` reads a session only for a Worker of its Tempo ID, also after a Worker of another Tempo ID calls first', async () => {
    const contents = [
      'const create = (url) => Accounts.create({',
      '  chain: 42431,',
      "  clientId: 'https://app.example.com',",
      '  plugins: [backend({ sessions: Sessions.durableObject(namespace) })],',
      "  redirectUri: 'https://app.example.com/callback',",
      '  url,',
      '})',
      "const [own, other] = [create('http://127.0.0.1:9'), create('http://127.0.0.1:10')]",
      "const id = 'session_1'",
      'const session = { accessToken: "access-token", expiresAt: Date.now() + 3600000, user: { email: "user@example.com", id: "user_1" } }',
      'const read = (accounts) => accounts.backend.get({ id }).then((value) => value?.user.email ?? null)',
      // The Worker of the other Tempo ID reaches the object first, as after the object loses its memory.
      'const before = await read(other)',
      'await own.backend.save({ id, session })',
      'return Response.json({ before, other: await read(other), own: await read(own) })',
    ]

    const result = await run(contents, { config: '' })

    expect(result).toMatchInlineSnapshot(`
      {
        "before": null,
        "other": null,
        "own": "user@example.com",
      }
    `)
  })

  test("behavior: refuses a call of an instance whose DPoP key differs from the DPoP key of the object's `config`", async () => {
    const [a, b] = await Promise.all([jwk(), jwk()])
    const config = (key: JsonWebKey | undefined) =>
      key
        ? `async () => ({ clientSecret: 'secret', dpop: await dpop(${JSON.stringify(key)}) })`
        : "() => ({ clientSecret: 'secret' })"
    const contents = (key: JsonWebKey | undefined) => [
      'const scoped = Accounts.create({',
      '  chain: 42431,',
      "  clientId: 'app',",
      "  clientSecret: 'secret',",
      `  dpop: ${key ? `await dpop(${JSON.stringify(key)})` : 'undefined'},`,
      '  plugins: [backend({ sessions: Sessions.durableObject(namespace) })],',
      "  redirectUri: 'https://app.example.com/callback',",
      "  url: 'http://127.0.0.1:9',",
      '})',
      'return Response.json(',
      '  await scoped.backend.start({ par: false }).then(',
      '    ({ url }) => new URL(url).pathname,',
      '    (e) => `${e.name} ${e.reason} ${e.status}: ${e.message}`,',
      '  ),',
      ')',
    ]

    const result = await Promise.all([
      run(contents(a), { config: config(undefined) }),
      run(contents(a), { config: config(b) }),
      run(contents(a), { config: config(a) }),
      run(contents(undefined), { config: config(a) }),
    ])

    expect(result).toMatchInlineSnapshot(`
      [
        "Accounts.RequestError invalid_dpop_proof 400: Missing DPoP key: the configuration of the sessions holds no DPoP key, which binds their tokens. Set the \`dpop\` of the instance in it.",
        "Accounts.RequestError invalid_dpop_proof 400: Invalid DPoP key: the instance holds another DPoP key than the configuration of the sessions, which binds their tokens. Set the same \`dpop\` in both.",
        "/oauth2/authorize",
        "/oauth2/authorize",
      ]
    `)
  })
  test("behavior: ends a session for an instance whose DPoP key differs from the DPoP key of the object's `config`", async () => {
    const key = await jwk()

    const result = await run([
      'const scoped = Accounts.create({',
      '  chain: 42431,',
      "  clientId: 'app',",
      "  clientSecret: 'secret',",
      `  dpop: await dpop(${JSON.stringify(key)}),`,
      '  plugins: [backend({ sessions: Sessions.durableObject(namespace) })],',
      "  url: 'http://127.0.0.1:9',",
      '})',
      "const ended = await scoped.backend.end({ id: 'session' }).then(() => 'ended', (e) => e.reason)",
      "const discarded = await scoped.backend.end({ id: 'session', revoke: false }).then(() => 'ended', (e) => e.reason)",
      'return Response.json([ended, discarded])',
    ])

    expect(result).toMatchInlineSnapshot(`
      [
        "ended",
        "ended",
      ]
    `)
  })

  test("behavior: an end ends a SIWE sign-in in its object, also through a Worker of another Tempo ID, or a sign-out through a Worker of another DPoP key than the object's `config`", async () => {
    const key = await jwk()

    const result = await run([
      "const sessions = (url) => Sessions.durableObject(namespace)({ clientId: 'app', scope: 'openid', url })",
      "const [own, other] = [sessions('http://127.0.0.1:9'), sessions('http://127.0.0.1:10')]",
      'const scoped = Accounts.create({',
      '  chain: 42431,',
      "  clientId: 'app',",
      "  clientSecret: 'secret',",
      `  dpop: await dpop(${JSON.stringify(key)}),`,
      '  plugins: [backend({ sessions: Sessions.durableObject(namespace) })],',
      "  redirectUri: 'https://app.example.com/callback',",
      "  url: 'http://127.0.0.1:9',",
      '})',
      'const now = Date.now()',
      "const session = { address: '0x0000000000000000000000000000000000000001', chainId: 42431, expiresAt: now + 3600000, issuedAt: now, message: 'message', method: 'siwe' }",
      "for (const id of ['session_1', 'session_2', 'session_3']) {",
      "  await own.issue({ challenge: { expiresAt: now + 600000, message: 'message' }, id })",
      '  await own.take({ id })',
      '}',
      // The Worker of another Tempo ID ends the first sign-in, and the Worker of another DPoP key signs out of the second.
      "await other.end({ id: 'session_1' })",
      "const origin = 'https://app.example.com'",
      "const logout = await scoped.handler.fetch(new Request(`${origin}/api/auth/logout`, { headers: { cookie: '__Host-tempo-id.siwe=session_2', origin }, method: 'POST' }))",
      // The Worker of another Tempo ID saves the third sign-in, which reaches the object's sessions of that Tempo ID.
      'const save = (sessions, id) => sessions.save({ id, session }).then((saved) => saved.id, (e) => e.name)',
      "return Response.json({ logout: logout.status, saves: [await save(own, 'session_1'), await save(own, 'session_2'), await save(other, 'session_3')] })",
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "logout": 204,
        "saves": [
          "Accounts.PendingNotFoundError",
          "Accounts.PendingNotFoundError",
          "session_3",
        ],
      }
    `)
  })

  test('behavior: keeps a session whose tokens Tempo ID issued after the `issuedAt` of `end` without `sid`', async () => {
    const result = await run([
      'const issuedAt = 1800000000000',
      'const token = (iat) => `e30.${btoa(JSON.stringify({ iat }))}.signature`',
      'const end = async (iat, options) => {',
      '  const session = { accessToken: token(iat), expiresAt: Date.now() + 3600000, refreshToken: "refresh-token", user: { email: "user@example.com", id: "user_1" } }',
      '  const { id } = await accounts.backend.save({ session })',
      '  const ended = await accounts.backend.end({ id, issuedAt, ...options }).then(() => "resolved", (e) => e.name)',
      '  return { ended, kept: !!(await accounts.backend.get({ id })) }',
      '}',
      'return Response.json({',
      '  discardEarlier: await end(issuedAt / 1000 - 60, { revoke: false }),',
      '  discardLater: await end(issuedAt / 1000 + 60, { revoke: false }),',
      '  endLater: await end(issuedAt / 1000 + 60, {}),',
      '})',
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "discardEarlier": {
          "ended": "resolved",
          "kept": false,
        },
        "discardLater": {
          "ended": "resolved",
          "kept": true,
        },
        "endLater": {
          "ended": "resolved",
          "kept": true,
        },
      }
    `)
  })
  test('behavior: a sign-out removes the session ID from the index of its `sid`, as with a `store`, so each sign-in again leaves no entry', async () => {
    const result = await run([
      "const idToken = `e30.${btoa(JSON.stringify({ sid: 'sid_1' }))}.signature`",
      'const session = { accessToken: "access-token", expiresAt: Date.now() + 3600000, idToken, user: { email: "user@example.com", id: "user_1" } }',
      "const index = env.SESSIONS.getByName(JSON.stringify(['app', 'sid_1', 'sid']))",
      'const entries = async () => ((await index.getItem({ key: "tempo-id:sid:sid_1" })).value?.entries ?? []).length',
      'const counts = []',
      'for (const revoke of [true, true, false]) {',
      '  const { id } = await accounts.backend.save({ session })',
      '  names.length = 0',
      '  await accounts.backend.end({ id, revoke })',
      '  counts.push({ entries: await entries(), objects: names.length })',
      '}',
      'return Response.json(counts)',
    ])

    expect(result).toMatchInlineSnapshot(`
      [
        {
          "entries": 0,
          "objects": 2,
        },
        {
          "entries": 0,
          "objects": 2,
        },
        {
          "entries": 0,
          "objects": 2,
        },
      ]
    `)
  })

  test('behavior: a sign-out keeps the entry of a session that a sign-in saves again under the ID before the index drops the ended one', async () => {
    const result = await run([
      "const idToken = `e30.${btoa(JSON.stringify({ sid: 'sid_1' }))}.signature`",
      'const session = { accessToken: "access-token", expiresAt: Date.now() + 3600000, idToken, user: { email: "user@example.com", id: "user_1" } }',
      "const index = env.SESSIONS.getByName(JSON.stringify(['app', 'sid_1', 'sid']))",
      'const entries = async () => ((await index.getItem({ key: "tempo-id:sid:sid_1" })).value?.entries ?? []).length',
      'const { id } = await accounts.backend.save({ session })',
      "const ended = (await env.SESSIONS.getByName(JSON.stringify(['app', id])).end({ id })).value",
      'await accounts.backend.save({ id, session })',
      'await index.unlink({ ids: [id], sid: ended.sid, tag: ended.tag })',
      'return Response.json({ entries: await entries(), sid: ended.sid, tag: typeof ended.tag })',
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "entries": 1,
        "sid": "sid_1",
        "tag": "string",
      }
    `)
  })

  test('behavior: a sign-out ends each of two saves that overlap under one ID, with no entry left in the index of their sid', async () => {
    const result = await run([
      "const idToken = `e30.${btoa(JSON.stringify({ sid: 'sid_1' }))}.signature`",
      'const session = { accessToken: "access-token", expiresAt: Date.now() + 3600000, idToken, user: { email: "user@example.com", id: "user_1" } }',
      "const index = env.SESSIONS.getByName(JSON.stringify(['app', 'sid_1', 'sid']))",
      'const entries = async () => ((await index.getItem({ key: "tempo-id:sid:sid_1" })).value?.entries ?? []).length',
      'const { id } = await accounts.backend.save({ session })',
      'await Promise.all([accounts.backend.save({ id, session }), accounts.backend.save({ id, session })])',
      'const linked = await entries()',
      'await accounts.backend.end({ id })',
      'return Response.json({ ended: await entries(), linked })',
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "ended": 0,
        "linked": 1,
      }
    `)
  })

  test('behavior: an end that overlaps a save of the ID returns the tag of the session that it deletes, which no read returns', async () => {
    const result = await run([
      "const idToken = `e30.${btoa(JSON.stringify({ sid: 'sid_1' }))}.signature`",
      'const session = { accessToken: "access-token", expiresAt: Date.now() + 3600000, idToken, user: { email: "user@example.com", id: "user_1" } }',
      'const { id } = await accounts.backend.save({ session })',
      'const read = await accounts.backend.get({ id })',
      "const object = env.SESSIONS.getByName(JSON.stringify(['app', id]))",
      "await object.save({ id, session, tag: 'first' })",
      "const [, ended] = await Promise.all([object.save({ id, session, tag: 'second' }), object.end({ id })])",
      "return Response.json({ ended: ended.value, read: 'tag' in read })",
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "ended": {
          "sid": "sid_1",
          "tag": "second",
        },
        "read": false,
      }
    `)
  })

  test('behavior: the lock of `store` runs the holds of two instances one at a time, as in two isolates', async () => {
    const result = await run([
      // Each adapter stands for the instance of another isolate, which shares no memory with the first.
      "const stores = [0, 1].map(() => Sessions.durableObject(namespace)({ clientId: 'app', scope: 'openid', url: 'http://127.0.0.1:9' }).store)",
      "const key = 'tempo-id:registration:hold'",
      // Without `lock`, an instance orders only its own holds, as the `viem` plugin does.
      'const lock = (store, fn) => (store.lock ? store.lock(key, fn) : fn())',
      'const log = []',
      'let release',
      'const released = new Promise((resolve) => { release = resolve })',
      'let start',
      'const started = new Promise((resolve) => { start = resolve })',
      "const first = lock(stores[0], async () => { log.push('first:start'); start(); await released; log.push('first:end'); return 'first' })",
      'await started',
      "const second = lock(stores[1], async () => { log.push('second:start'); return 'second' })",
      // One round trip to the object, so the second call reaches it before the first hold ends.
      'await stores[1].getItem(key)',
      'release()',
      'const results = await Promise.all([first, second])',
      "const refused = await lock(stores[1], async () => { throw new TypeError('refused') }).catch((e) => e.name)",
      'return Response.json({ log, refused, results })',
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "log": [
          "first:start",
          "first:end",
          "second:start",
        ],
        "refused": "TypeError",
        "results": [
          "first",
          "second",
        ],
      }
    `)
  })

  test('behavior: the lock of `store` rejects with the error of an `fn` that throws synchronously, which keeps its class', async () => {
    const result = await run([
      "const store = Sessions.durableObject(namespace)({ clientId: 'app', scope: 'openid', url: 'http://127.0.0.1:9' }).store",
      "class Refused extends Error { name = 'Refused' }",
      "const refused = await store.lock('tempo-id:registration:hold', () => { throw new Refused('refused') }).catch((e) => e)",
      "const next = await store.lock('tempo-id:registration:hold', async () => 'next')",
      'return Response.json({ instance: refused instanceof Refused, message: refused.message, name: refused.name, next })',
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "instance": true,
        "message": "refused",
        "name": "Refused",
        "next": "next",
      }
    `)
  })

  test('behavior: an abort ends the wait for the lock of `store`, which runs no `fn` of the waiter', async () => {
    const result = await run([
      "const stores = [0, 1].map(() => Sessions.durableObject(namespace)({ clientId: 'app', scope: 'openid', url: 'http://127.0.0.1:9' }).store)",
      "const key = 'tempo-id:registration:hold'",
      'const log = []',
      'let release',
      'const released = new Promise((resolve) => { release = resolve })',
      'let start',
      'const started = new Promise((resolve) => { start = resolve })',
      "const first = stores[0].lock(key, async () => { log.push('first'); start(); await released })",
      'await started',
      'const controller = new AbortController()',
      "const waiter = stores[1].lock(key, async () => { log.push('waiter') }, { signal: controller.signal })",
      'await stores[1].getItem(key)',
      "controller.abort(new Error('gave up'))",
      'const aborted = await waiter.catch((e) => e.message)',
      'release()',
      'await first',
      "await stores[1].lock(key, async () => { log.push('next') })",
      'return Response.json({ aborted, log })',
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "aborted": "gave up",
        "log": [
          "first",
          "next",
        ],
      }
    `)
  })

  test('behavior: `backend.fetch` of a new instance sends the DPoP nonce that an earlier instance learned in its first proof', async () => {
    const key = await jwk()
    const jkt = Dpop.thumbprint(await Dpop.fromJwk(key))
    const encode = (value: unknown) =>
      Buffer.from(JSON.stringify(value)).toString('base64url')
    const accessToken = `${encode({ alg: 'none' })}.${encode({ cnf: { jkt } })}.signature`

    // The API accepts only a proof of its current nonce (RFC 9449 §9). `/last` changes the nonce
    // without a notice, and `/rolls` names the next one in its response (RFC 9449 §8.2).
    let current = 'nonce-1'
    const nonces: unknown[] = []
    const server = Http.createServer((request, response) => {
      const proof = String(request.headers.dpop).split('.')[1]!
      const { nonce } = JSON.parse(
        Buffer.from(proof, 'base64url').toString(),
      ) as { nonce?: string | undefined }
      nonces.push(nonce ?? null)
      if (nonce === current) {
        if (request.url === '/last') current = 'nonce-2'
        if (request.url === '/rolls') {
          current = 'nonce-3'
          response.setHeader('dpop-nonce', current)
        }
        response.end('{}')
        return
      }
      response.writeHead(401, {
        'dpop-nonce': current,
        'www-authenticate': 'DPoP error="use_dpop_nonce"',
      })
      response.end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    )
    const { port } = server.address() as AddressInfo

    const result = await run(
      [
        // A Worker creates an instance in each request.
        `const key = await dpop(${JSON.stringify(key)})`,
        'const create = () => Accounts.create({',
        "  clientId: 'app',",
        "  clientSecret: 'secret',",
        '  dpop: key,',
        '  plugins: [backend({ sessions: Sessions.durableObject(namespace) })],',
        "  url: 'http://127.0.0.1:9',",
        '})',
        `const session = { accessToken: '${accessToken}', expiresAt: Date.now() + 3600000, user: { email: 'user@example.com', id: 'user_1' } }`,
        'const { id } = await create().backend.save({ session })',
        'names.length = 0',
        'const statuses = []',
        "for (const paths of [['/first'], ['/second'], ['/last'], ['/changed'], ['/rolls', '/after']]) {",
        '  const instance = create()',
        '  for (const path of paths) {',
        `    const response = await instance.backend.fetch({ id, url: 'http://127.0.0.1:${port}' + path })`,
        '    statuses.push(response.status)',
        '  }',
        '}',
        'return Response.json({ calls: names.length, statuses })',
      ],
      {
        config: `async () => ({ clientSecret: 'secret', dpop: await dpop(${JSON.stringify(key)}) })`,
      },
    )

    expect({ nonces, result }).toMatchInlineSnapshot(`
      {
        "nonces": [
          null,
          "nonce-1",
          "nonce-1",
          "nonce-1",
          "nonce-1",
          "nonce-2",
          "nonce-2",
          "nonce-3",
        ],
        "result": {
          "calls": 8,
          "statuses": [
            200,
            200,
            200,
            200,
            200,
            200,
          ],
        },
      }
    `)
  })

  test('returns the rotated tokens from a resend in the object after an unanswered refresh', async () => {
    const sent: string[] = []
    const server = Http.createServer((request, response) => {
      void Consumers.text(request).then((body) => {
        sent.push(String(new URLSearchParams(body).get('refresh_token')))
        response.writeHead(sent.length === 1 ? 503 : 200, {
          'content-type': 'application/json',
        })
        response.end(
          JSON.stringify(
            sent.length === 1
              ? { error: 'server_error' }
              : {
                  access_token: 'access-token-2',
                  expires_in: 3600,
                  refresh_token: 'refresh-token-2',
                  token_type: 'Bearer',
                },
          ),
        )
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    )
    const { port } = server.address() as AddressInfo
    const result = await run([
      'const worker = Accounts.create({',
      "  clientId: 'app',",
      "  clientSecret: 'secret',",
      '  plugins: [backend({ sessions: Sessions.durableObject(namespace) })],',
      `  url: 'http://127.0.0.1:${port}',`,
      '})',
      'const session = { accessToken: "access-token", expiresAt: Date.now(), refreshToken: "refresh-token", user: { email: "user@example.com", id: "user_1" } }',
      'const { id } = await worker.backend.save({ session })',
      'const read = () => worker.backend.get({ id }).then((s) => s?.accessToken ?? null, (e) => e.status)',
      'return Response.json([await read(), await read()])',
    ])

    expect({ result, sent }).toMatchInlineSnapshot(`
      {
        "result": [
          "access-token-2",
          "access-token-2",
        ],
        "sent": [
          "refresh-token",
          "refresh-token",
        ],
      }
    `)
  })

  test('behavior: ends the session without a revocation after its object resets during the end, and revokes a refresh token once, such as at a deployment', async () => {
    const received = new Map(
      ['refresh', 'sign-out'].map((token) => [
        token,
        Promise.withResolvers<void>(),
      ]),
    )
    const sent: string[] = []
    const server = Http.createServer((request, response) => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      if (url.pathname === '/received') {
        void received
          .get(String(url.searchParams.get('token')))
          ?.promise.then(() => response.end())
        return
      }
      void Consumers.text(request).then((body) => {
        const form = new URLSearchParams(body)
        const token = String(form.get('token') ?? form.get('refresh_token'))
        const entry = `${url.pathname} ${token}`
        sent.push(entry)
        received.get(token)?.resolve()
        // The first request of each session stays unanswered, so the reset ends it. A sign-out
        // sends its revocation once, since a second one counts as a reuse.
        if (sent.filter((other) => other === entry).length === 1) return
        response.setHeader('content-type', 'application/json')
        response.end('{}')
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(() => {
      server.closeAllConnections()
      return new Promise<void>((resolve) => server.close(() => resolve()))
    })
    const { port } = server.address() as AddressInfo

    const result = await run([
      `const url = 'http://127.0.0.1:${port}'`,
      'const worker = Accounts.create({',
      "  clientId: 'app',",
      "  clientSecret: 'secret',",
      '  plugins: [backend({ sessions: Sessions.durableObject(namespace) })],',
      '  url,',
      '})',
      'const object = (id) => env.SESSIONS.getByName(JSON.stringify(["app", id]))',
      'const interrupted = async (refreshToken, options) => {',
      '  const session = { accessToken: "access-token", expiresAt: Date.now() + options.lifetime, refreshToken, user: { email: "user@example.com", id: "user_1" } }',
      '  const { id } = await worker.backend.save({ session })',
      '  const ending = options.end(id).catch((e) => `${e.name}: ${e.message}`)',
      '  await fetch(`${url}/received?token=${refreshToken}`)',
      '  await object(id).reset().catch(() => undefined)',
      '  const result = await ending',
      '  const key = `tempo-id:session:${id}`',
      '  return { result, stored: (await object(id).getItem({ key })).value !== undefined }',
      '}',
      'const signOut = async (id) => {',
      '  const headers = { cookie: `__Host-tempo-id.sid=${id}`, origin: "https://app.example.com" }',
      '  const response = await worker.handler.fetch(new Request("https://app.example.com/api/auth/logout", { headers, method: "POST" }))',
      '  return response.status',
      '}',
      // The end without a revocation waits for the refresh that the reset interrupts.
      'const discard = async (id) => {',
      '  void object(id).get({ id, tempoIdUrl: url }).catch(() => undefined)',
      '  await worker.backend.end({ id, revoke: false })',
      '  return "ended"',
      '}',
      'return Response.json({',
      '  discard: await interrupted("refresh", { end: discard, lifetime: 0 }),',
      '  signOut: await interrupted("sign-out", { end: signOut, lifetime: 3600000 }),',
      '})',
    ])

    expect({ result, sent }).toMatchInlineSnapshot(`
      {
        "result": {
          "discard": {
            "result": "ended",
            "stored": false,
          },
          "signOut": {
            "result": 503,
            "stored": true,
          },
        },
        "sent": [
          "/oauth2/token refresh",
          "/oauth2/revoke sign-out",
        ],
      }
    `)
  })

  test('behavior: reads the session again after its object resets during the read, such as at a deployment', async () => {
    const sent: string[] = []
    const received = new Map(
      ['fetch', 'get', 'overlap'].map((token) => [
        token,
        Promise.withResolvers<void>(),
      ]),
    )
    const server = Http.createServer((request, response) => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      if (url.pathname === '/me') {
        response.end(request.headers.authorization)
        return
      }
      if (url.pathname === '/received') {
        void received
          .get(String(url.searchParams.get('token')))
          ?.promise.then(() => response.end())
        return
      }
      void Consumers.text(request).then((body) => {
        const token = String(new URLSearchParams(body).get('refresh_token'))
        sent.push(token)
        const sends = sent.filter((entry) => entry === token)
        received.get(token)?.resolve()
        // The first refresh of each session stays unanswered, so the reset ends it.
        if (sends.length === 1) return
        response.setHeader('content-type', 'application/json')
        // The rotation of the first refresh still runs, which refuses the token.
        if (sends.length === 2) {
          response.statusCode = 400
          response.end(JSON.stringify({ error: 'invalid_grant' }))
          return
        }
        response.end(
          JSON.stringify({
            access_token: `${token}-renewed`,
            expires_in: 3600,
            refresh_token: `${token}-rotated`,
            token_type: 'Bearer',
          }),
        )
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(() => {
      server.closeAllConnections()
      return new Promise<void>((resolve) => server.close(() => resolve()))
    })
    const { port } = server.address() as AddressInfo
    const result = await run([
      `const url = 'http://127.0.0.1:${port}'`,
      'const worker = Accounts.create({',
      "  clientId: 'app',",
      "  clientSecret: 'secret',",
      '  plugins: [backend({ sessions: Sessions.durableObject(namespace) })],',
      '  url,',
      '})',
      'const read = async (refreshToken, fn, during) => {',
      '  const session = { accessToken: "access-token", expiresAt: Date.now(), refreshToken, user: { email: "user@example.com", id: "user_1" } }',
      '  const { id } = await worker.backend.save({ session })',
      '  const result = fn(id).catch((e) => `${e.name}: ${e.message}`)',
      '  await fetch(`${url}/received?token=${refreshToken}`)',
      "  await env.SESSIONS.getByName(JSON.stringify(['app', id])).reset().catch(() => undefined)",
      '  return during ? Promise.all([result, during(id)]) : result',
      '}',
      'const get = async (id) => (await worker.session.get(new Request("https://app.example.com/", { headers: { cookie: `__Host-tempo-id.sid=${id}` } }))).accessToken',
      'return Response.json({',
      "  fetch: await read('fetch', async (id) => (await worker.backend.fetch({ id, url: `${url}/me` })).text()),",
      "  get: await read('get', get),",
      // Another request reads the session before the interrupted read calls the object again.
      "  overlap: await read('overlap', get, get),",
      '})',
    ])

    expect({ result, sent }).toMatchInlineSnapshot(`
      {
        "result": {
          "fetch": "Bearer fetch-renewed",
          "get": "get-renewed",
          "overlap": [
            "overlap-renewed",
            "overlap-renewed",
          ],
        },
        "sent": [
          "fetch",
          "fetch",
          "fetch",
          "get",
          "get",
          "get",
          "overlap",
          "overlap",
          "overlap",
        ],
      }
    `)
  })
})

/** Returns a new P-256 private key as a JWK, which a test Worker imports as a DPoP key. */
async function jwk() {
  const pair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  )
  return crypto.subtle.exportKey('jwk', pair.privateKey)
}
