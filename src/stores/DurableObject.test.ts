/**
 * Tests of `Store.durableObject` against a Durable Object of Miniflare, which runs workerd's
 * storage.
 * @module
 */
import * as Esbuild from 'esbuild'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { describe, expect, onTestFinished, test } from 'vite-plus/test'

/**
 * Runs `contents` in the `fetch` of a Durable Object, with `store`, the object's
 * `Store.durableObject`. Returns the JSON that it returns, and `read`, which returns the JSON of
 * the object's `this.read()`.
 */
async function run(contents: readonly string[], options: run.Options = {}) {
  const { compatibilityDate = '2026-01-01' } = options

  const output = await Esbuild.build({
    bundle: true,
    conditions: ['workerd', 'worker', 'browser'],
    external: ['cloudflare:workers'],
    format: 'esm',
    logLevel: 'silent',
    platform: 'browser',
    stdin: {
      contents: [
        "import { DurableObject } from 'cloudflare:workers'",
        "import { Bytes, Hash } from 'ox'",
        "import * as Accounts from '../Accounts.ts'",
        "import * as Session from '../Session.ts'",
        "import * as DurableObjectStore from './DurableObject.ts'",
        'export class STORE extends DurableObject {',
        '  store = DurableObjectStore.create(this.ctx.storage)',
        '  alarm() { return this.store.alarm() }',
        '  async fetch(request) {',
        "    if (new URL(request.url).pathname === '/read') return Response.json(this.read())",
        '    const store = this.store',
        ...contents,
        '  }',
        '}',
        'export default {',
        "  fetch: (request, env) => env.STORE.get(env.STORE.idFromName('store')).fetch(request),",
        '}',
      ].join('\n'),
      loader: 'ts',
      resolveDir: import.meta.dirname,
    },
    write: false,
  })
  const miniflare = new Miniflare(
    convertV4MiniflareOptions({
      compatibilityDate,
      compatibilityFlags: ['nodejs_compat'],
      durableObjects: { STORE: { className: 'STORE', useSQLite: true } },
      modules: true,
      script: output.outputFiles[0]!.text,
    }),
  )
  onTestFinished(() => miniflare.dispose())
  const response = await miniflare.dispatchFetch('http://localhost/')
  const read = async () =>
    (await (
      await miniflare.dispatchFetch('http://localhost/read')
    ).json()) as unknown
  return { read, result: (await response.json()) as unknown }
}

declare namespace run {
  type Options = {
    /** The compatibility date of the Worker. Defaults to `2026-01-01`. */
    compatibilityDate?: string | undefined
  }
}

describe('Store.durableObject', () => {
  test('behavior: keeps a value that a write sets while the alarm runs', async () => {
    const { result } = await run([
      "await store.setItem('key', 'old', { expiresAt: Date.now() - 1 })",
      "await Promise.all([store.alarm(), store.setItem('key', 'new', { expiresAt: Date.now() + 60_000 })])",
      "return Response.json({ value: (await store.getItem('key')) ?? null })",
    ])
    expect(result).toMatchInlineSnapshot(`
      {
        "value": "new",
      }
    `)
  })

  test('behavior: keeps a value without an expiry that a write sets while the alarm runs', async () => {
    const { result } = await run([
      "await store.setItem('key', 'old', { expiresAt: Date.now() - 1 })",
      "await Promise.all([store.alarm(), store.setItem('key', 'new')])",
      "return Response.json({ value: (await store.getItem('key')) ?? null })",
    ])
    expect(result).toMatchInlineSnapshot(`
      {
        "value": "new",
      }
    `)
  })

  test('behavior: restores a session in a Worker without `WeakRef`', async () => {
    const { result } = await run(
      [
        'const accounts = Accounts.create({',
        '  chain: 1337,',
        "  clientId: 'https://app.example.com',",
        '  store,',
        "  url: 'http://127.0.0.1:9',",
        '})',
        'await store.setItem(\'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]\', {',
        "  state: { session: Session.from({ accessToken: 'access-token', expiresAt: Date.now() + 3600000, refreshToken: 'refresh-token', user: { email: 'user@example.com', id: 'user_1' } }) },",
        '  version: 0,',
        '})',
        'const session = await accounts.session.get()',
        'return Response.json({ status: accounts.session.status.get().status, user: session?.user.id, weakRef: typeof WeakRef })',
      ],
      { compatibilityDate: '2025-01-01' },
    )

    expect(result).toMatchInlineSnapshot(`
      {
        "status": "signedIn",
        "user": "user_1",
        "weakRef": "undefined",
      }
    `)
  }, 30_000)

  test('behavior: the first guest session creates the guest account, whose key pair the store keeps and signs with', async () => {
    const { result } = await run([
      "const Guest = await import('../actions/guest.ts')",
      'const accounts = Accounts.create({',
      '  chain: 4217,',
      "  clientId: 'cli:guest-example',",
      '  store,',
      "  url: 'http://127.0.0.1:9',",
      '})',
      'const session = await Guest.session(accounts.config).catch((error) => error)',
      "if (session instanceof Error) return Response.json({ error: session.name + ': ' + session.message })",
      'const restored = await Guest.session(accounts.config)',
      "const signature = await Guest.account(accounts.config, { session }).sign({ hash: '0x' + '11'.repeat(32) })",
      'return Response.json({ restored: restored.address === session.address, signature: typeof signature })',
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "restored": true,
        "signature": "string",
      }
    `)
  }, 30_000)

  test('behavior: a guest session on the storage of a store that other parties read rejects with `DataCloneError`, and keeps no P256 private key', async () => {
    const { result } = await run([
      "const Guest = await import('../actions/guest.ts')",
      "const Store = await import('../Store.ts')",
      'const shared = Store.from({ ...store, local: false })',
      'const accounts = Accounts.create({',
      '  chain: 4217,',
      "  clientId: 'cli:guest-example',",
      '  store: shared,',
      "  url: 'http://127.0.0.1:9',",
      '})',
      'const error = await Guest.session(accounts.config).then(() => undefined, (error) => error)',
      'const entries = [...(await this.ctx.storage.list()).values()]',
      'return Response.json({ error: error?.name, p256: JSON.stringify(entries).includes("p256") })',
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "error": "DataCloneError",
        "p256": false,
      }
    `)
  }, 30_000)

  test('behavior: lock runs a second call of a key after the first settles, in a runtime without Web Locks', async () => {
    const { result } = await run([
      'const order = []',
      'let release',
      'const held = new Promise((resolve) => { release = resolve })',
      "const first = store.lock('session', async () => { order.push('first.start'); await held; order.push('first.end') })",
      "const second = store.lock('session', async () => { order.push('second') })",
      "const other = store.lock('other', async () => { order.push('other') })",
      'release()',
      'await Promise.all([first, second, other])',
      'return Response.json({ locks: typeof navigator.locks, order })',
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "locks": "undefined",
        "order": [
          "first.start",
          "other",
          "first.end",
          "second",
        ],
      }
    `)
  }, 30_000)

  test('behavior: connect delivers a post to the other listeners of its key only', async () => {
    const { result } = await run([
      'const received = []',
      "const first = (message) => received.push(['first', message])",
      "const second = (message) => received.push(['second', message])",
      "const other = (message) => received.push(['other', message])",
      "const post = store.connect('session', first)",
      "store.connect('session', second)",
      "store.connect('other', other)",
      "post('signedOut')",
      'await new Promise((resolve) => queueMicrotask(resolve))',
      'return Response.json({ received })',
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "received": [
          [
            "second",
            "signedOut",
          ],
        ],
      }
    `)
  }, 30_000)

  test('perf: setItem writes the value and its expiry in one round, and sets the alarm in a second', async () => {
    const { result } = await run([
      'const storage = this.ctx.storage',
      // A round starts when a call starts while no other call runs.
      'let running = 0',
      'let rounds = 0',
      'const count = (fn) => (...args) => {',
      '  if (running === 0) rounds++',
      '  running++',
      '  return fn(...args).finally(() => running--)',
      '}',
      'const counted = DurableObjectStore.create({',
      '  delete: count((keys) => storage.delete(keys)),',
      '  get: count((key) => storage.get(key)),',
      '  getAlarm: count(() => storage.getAlarm()),',
      '  list: count((options) => storage.list(options)),',
      '  put: count((...args) => storage.put(...args)),',
      '  setAlarm: count((time) => storage.setAlarm(time)),',
      '})',
      'const expiresAt = Date.now() + 3_600_000',
      "await counted.setItem('a', 'expiring', { expiresAt })",
      'const expiring = rounds',
      'rounds = 0',
      "await counted.setItem('a', 'kept')",
      'const kept = rounds',
      'const keys = [...(await storage.list()).keys()]',
      'return Response.json({',
      '  alarm: (await storage.getAlarm()) === expiresAt,',
      '  keys,',
      '  rounds: { expiring, kept },',
      "  value: await counted.getItem('a'),",
      '})',
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "alarm": true,
        "keys": [
          "value:a",
        ],
        "rounds": {
          "expiring": 2,
          "kept": 2,
        },
        "value": "kept",
      }
    `)
  }, 30_000)

  test('behavior: setItem of a value that the storage refuses keeps the earlier value and its expiry', async () => {
    const { result } = await run([
      'const expiresAt = Date.now() + 3_600_000',
      "await store.setItem('a', 'first', { expiresAt })",
      'const refused = async (options) => {',
      "  try { await store.setItem('a', () => {}, options) } catch (error) { return error.name }",
      '}',
      'const errors = [await refused({ expiresAt: expiresAt + 1 }), await refused(undefined)]',
      'return Response.json({',
      '  errors,',
      "  expiry: (await this.ctx.storage.get('expires:a')) === expiresAt,",
      "  value: await store.getItem('a'),",
      '})',
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "errors": [
          "DataCloneError",
          "DataCloneError",
        ],
        "expiry": true,
        "value": "first",
      }
    `)
  }, 30_000)

  test('behavior: setItem of an earlier expiry whose value the storage refuses keeps the alarm', async () => {
    const { result } = await run([
      'const expiresAt = Date.now() + 3_600_000',
      "await store.setItem('a', 'first', { expiresAt })",
      'let error',
      "try { await store.setItem('b', () => {}, { expiresAt: expiresAt - 60_000 }) } catch (e) { error = e.name }",
      'return Response.json({',
      '  alarm: (await this.ctx.storage.getAlarm()) === expiresAt,',
      '  error,',
      '})',
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "alarm": true,
        "error": "DataCloneError",
      }
    `)
  }, 30_000)

  test('behavior: overlapping setItem calls of a key keep the expiry of the last value', async () => {
    const { result } = await run([
      'const expiresAt = Date.now() + 3_600_000',
      'await Promise.all([',
      "  store.setItem('a', 'kept'),",
      "  store.setItem('a', 'expiring', { expiresAt }),",
      '])',
      'return Response.json({',
      "  expiry: (await this.ctx.storage.get('expires:a')) === expiresAt,",
      "  value: await store.getItem('a'),",
      '})',
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "expiry": true,
        "value": "expiring",
      }
    `)
  }, 30_000)

  test('behavior: removeItem after an overlapping setItem of a key removes the value', async () => {
    const { result } = await run([
      "const pending = store.setItem('a', 'value')",
      "await store.removeItem('a')",
      'await pending',
      "return Response.json({ value: (await store.getItem('a')) ?? null })",
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "value": null,
      }
    `)
  }, 30_000)

  test('behavior: overlapping setItem calls of two keys keep the alarm at the earlier expiry', async () => {
    const { result } = await run([
      'const early = Date.now() + 3_600_000',
      'const late = early + 86_400_000',
      'const pending = [',
      "  store.setItem('early', 'early', { expiresAt: early }),",
      "  store.setItem('late', 'late', { expiresAt: late }),",
      ']',
      'await Promise.all(pending)',
      'return Response.json({ alarm: (await this.ctx.storage.getAlarm()) === early })',
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "alarm": true,
      }
    `)
  }, 30_000)

  test('behavior: alarm deletes every expired entry in one call to the storage, and keeps the alarm of the live one', async () => {
    const { result } = await run([
      'const deletes = []',
      'const storage = this.ctx.storage',
      'const counted = DurableObjectStore.create({',
      '  delete: (keys) => (deletes.push(keys.length), storage.delete(keys)),',
      '  get: (key) => storage.get(key),',
      '  getAlarm: () => storage.getAlarm(),',
      '  list: (options) => storage.list(options),',
      '  put: (...args) => storage.put(...args),',
      '  setAlarm: (time) => storage.setAlarm(time),',
      '})',
      'const expiresAt = Date.now() - 1',
      // The entries are written without an alarm, so only this call of `alarm` deletes them.
      "for (const key of ['a', 'b', 'c']) {",
      "  await storage.put('value:' + key, { expiresAt, value: key })",
      "  await storage.put('expires:' + key, expiresAt)",
      '}',
      'const live = Date.now() + 3_600_000',
      "await storage.put('value:live', { expiresAt: live, value: 'live' })",
      "await storage.put('expires:live', live)",
      'await counted.alarm()',
      'const keys = [...(await storage.list()).keys()]',
      'return Response.json({ alarm: (await storage.getAlarm()) === live, deletes, keys })',
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "alarm": true,
        "deletes": [
          6,
        ],
        "keys": [
          "expires:live",
          "value:live",
        ],
      }
    `)
  }, 30_000)

  test('behavior: alarm whose deletion fails throws without setting the alarm of the live entry', async () => {
    const { result } = await run([
      'const storage = this.ctx.storage',
      'const failing = DurableObjectStore.create({',
      "  delete: () => Promise.reject(new Error('delete failed')),",
      '  get: (key) => storage.get(key),',
      '  getAlarm: () => storage.getAlarm(),',
      '  list: (options) => storage.list(options),',
      '  put: (...args) => storage.put(...args),',
      '  setAlarm: (time) => storage.setAlarm(time),',
      '})',
      'const expiresAt = Date.now() - 1',
      // The entries are written without an alarm, so only this call of `alarm` sets one.
      "await storage.put('value:expired', { expiresAt, value: 'expired' })",
      "await storage.put('expires:expired', expiresAt)",
      'const live = Date.now() + 3_600_000',
      "await storage.put('value:live', { expiresAt: live, value: 'live' })",
      "await storage.put('expires:live', live)",
      'const error = await failing.alarm().then(',
      '  () => undefined,',
      '  (error) => error.message,',
      ')',
      'const keys = [...(await storage.list()).keys()]',
      'return Response.json({ alarm: await storage.getAlarm(), error, keys })',
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "alarm": null,
        "error": "delete failed",
        "keys": [
          "expires:expired",
          "expires:live",
          "value:expired",
          "value:live",
        ],
      }
    `)
  }, 30_000)

  test('behavior: takeItem returns a value to one of concurrent calls, and no expired value', async () => {
    const { result } = await run([
      "await store.setItem('challenge', 'value')",
      "await store.setItem('expired', 'value', { expiresAt: Date.now() - 1 })",
      "const taken = await Promise.all([store.takeItem('challenge'), store.takeItem('challenge'), store.takeItem('challenge')])",
      "const expired = await store.takeItem('expired')",
      "const after = await store.getItem('challenge')",
      'return Response.json({ after: after ?? null, expired: expired ?? null, taken: taken.map((value) => value ?? null) })',
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "after": null,
        "expired": null,
        "taken": [
          "value",
          null,
          null,
        ],
      }
    `)
  }, 30_000)

  test('behavior: dpop with the store keeps one DPoP key across instances of the object, so a session that it bound refreshes after a restart', async () => {
    const { result } = await run([
      "const { dpop } = await import('../plugins/dpop.ts')",
      "const Dpop = await import('../internal/Dpop.ts')",
      "const { Base64 } = await import('ox')",
      'const name = \'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]\'',
      'const requests = []',
      '/** Returns an instance of the object on its storage, as each start of the object creates one. */',
      'const start = async () => {',
      '  const store = DurableObjectStore.create(this.ctx.storage)',
      '  return Accounts.create({',
      '    chain: 1337,',
      "    clientId: 'https://app.example.com',",
      '    async fetch(input) {',
      '      requests.push(new URL(String(input)).pathname)',
      "      return Response.json({ access_token: 'access-token-1', expires_in: 3600, refresh_token: 'refresh-token-1', token_type: 'DPoP' })",
      '    },',
      '    plugins: [await dpop({ store })],',
      '    store,',
      "    url: 'http://127.0.0.1:9',",
      '  })',
      '}',
      'const first = await start()',
      'const jkt = Dpop.thumbprint(first.config.dpop)',
      'const payload = Base64.fromString(JSON.stringify({ cnf: { jkt }, exp: Math.floor(Date.now() / 1000) + 3600 }), { pad: false, url: true })',
      'await first.config.store.setItem(name, {',
      "  state: { session: Session.from({ accessToken: 'header.' + payload + '.signature', expiresAt: Date.now() + 3600000, refreshToken: 'refresh-token', user: { email: 'user@example.com', id: 'user_1' } }) },",
      '  version: 0,',
      '})',
      'const restarted = await start()',
      'await restarted.session.get()',
      'const refreshed = await restarted.session.refresh().then((session) => session?.refreshToken, (error) => error?.reason)',
      'return Response.json({ lifetime: restarted.config.dpop.lifetime ?? null, refreshed, requests, same: Dpop.thumbprint(restarted.config.dpop) === jkt })',
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "lifetime": null,
        "refreshed": "refresh-token-1",
        "requests": [
          "/oauth2/token",
        ],
        "same": true,
      }
    `)
  }, 30_000)

  test('behavior: the first dpop with the store writes the DPoP key once, as a JWK, without a write of a `CryptoKey` that the storage refuses', async () => {
    const { result } = await run([
      "const { dpop } = await import('../plugins/dpop.ts')",
      'const puts = []',
      'const storage = this.ctx.storage',
      '// Records the outcome of each write, and passes each call to the storage.',
      'const recorded = {',
      '  delete: (keys) => storage.delete(keys),',
      '  get: (key) => storage.get(key),',
      '  getAlarm: () => storage.getAlarm(),',
      '  list: (options) => storage.list(options),',
      '  put: (...args) => storage.put(...args).then(',
      "    () => { puts.push('fulfilled') },",
      '    (error) => { puts.push(error.name); throw error },',
      '  ),',
      '  setAlarm: (time) => storage.setAlarm(time),',
      '}',
      'await dpop({ store: DurableObjectStore.create(recorded) })',
      'return Response.json({ puts })',
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "puts": [
          "fulfilled",
        ],
      }
    `)
  }, 30_000)

  test('behavior: concurrent first calls of dpop with the store keep one DPoP key, which the next start of the object restores', async () => {
    const { result } = await run([
      "const { dpop } = await import('../plugins/dpop.ts')",
      "const Dpop = await import('../internal/Dpop.ts')",
      'const plugins = await Promise.all([dpop({ store }), dpop({ store })])',
      'const [first, second] = plugins.map((plugin) => Dpop.thumbprint(plugin.config().dpop))',
      'const restarted = await dpop({ store: DurableObjectStore.create(this.ctx.storage) })',
      'return Response.json({ restored: Dpop.thumbprint(restarted.config().dpop) === first, same: second === first })',
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "restored": true,
        "same": true,
      }
    `)
  }, 30_000)

  test('behavior: instances on two stores of one storage send one refresh, and a sign-out of one empties the session of the other at once', async () => {
    const { result } = await run([
      'const name = \'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]\'',
      'const requests = []',
      // Each instance creates its own store on the object's storage, as a handler of each request does.
      'const create = () => Accounts.create({',
      '  chain: 1337,',
      "  clientId: 'https://app.example.com',",
      '  async fetch(input, init) {',
      '    const body = new URLSearchParams(String(init?.body))',
      "    requests.push(new URL(String(input)).pathname + ' ' + (body.get('refresh_token') ?? body.get('token')))",
      "    if (new URL(String(input)).pathname !== '/oauth2/token') return new Response(null, { status: 200 })",
      "    return Response.json({ access_token: 'access-token-1', expires_in: 3600, refresh_token: 'refresh-token-1', token_type: 'Bearer' })",
      '  },',
      '  store: DurableObjectStore.create(this.ctx.storage),',
      "  url: 'http://127.0.0.1:9',",
      '})',
      'await store.setItem(name, {',
      "  state: { session: Session.from({ accessToken: 'access-token', expiresAt: Date.now() - 1, refreshToken: 'refresh-token', user: { email: 'user@example.com', id: 'user_1' } }) },",
      '  version: 0,',
      '})',
      'const first = create()',
      'const second = create()',
      'const tokens = await Promise.all([first.session.accessToken(), second.session.accessToken()])',
      'await first.signOut()',
      // The message reaches the other instance in a later microtask.
      'await new Promise((resolve) => queueMicrotask(resolve))',
      'return Response.json({ requests, status: second.session.status.get().status, tokens })',
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "requests": [
          "/oauth2/token refresh-token",
          "/oauth2/revoke refresh-token-1",
        ],
        "status": "signedOut",
        "tokens": [
          "access-token-1",
          "access-token-1",
        ],
      }
    `)
  }, 30_000)

  test('behavior: session.refresh that Tempo ID refuses throws after one request', async () => {
    const { result } = await run([
      'const requests = []',
      'const accounts = Accounts.create({',
      '  chain: 1337,',
      "  clientId: 'https://app.example.com',",
      '  async fetch(input, init) {',
      "    const token = new URLSearchParams(String(init?.body)).get('refresh_token')",
      "    requests.push(new URL(String(input)).pathname + ' ' + token)",
      "    return Response.json({ error: 'invalid_grant' }, { status: 400 })",
      '  },',
      '  store,',
      "  url: 'http://127.0.0.1:9',",
      '})',
      'await store.setItem(\'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]\', {',
      "  state: { session: Session.from({ accessToken: 'access-token', expiresAt: Date.now() + 3600000, refreshToken: 'refresh-token', user: { email: 'user@example.com', id: 'user_1' } }) },",
      '  version: 0,',
      '})',
      'await accounts.session.get()',
      'const error = await accounts.session.refresh().then(() => undefined, (error) => error)',
      'return Response.json({ error: error?.name + " " + error?.code, requests, status: accounts.session.status.get().status })',
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "error": "Accounts.RequestError invalid_grant",
        "requests": [
          "/oauth2/token refresh-token",
        ],
        "status": "signedOut",
      }
    `)
  }, 30_000)

  test('behavior: session.refresh sends a refused token again once, when the store holds its pending rotation from a run that a restart ended', async () => {
    const { result } = await run([
      'const name = \'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]\'',
      'const requests = []',
      'const accounts = Accounts.create({',
      '  chain: 1337,',
      "  clientId: 'https://app.example.com',",
      '  async fetch(input, init) {',
      "    const token = new URLSearchParams(String(init?.body)).get('refresh_token')",
      "    requests.push(new URL(String(input)).pathname + ' ' + token)",
      "    if (requests.length === 1) return Response.json({ error: 'invalid_grant' }, { status: 400 })",
      "    return Response.json({ access_token: 'access-token-1', expires_in: 3600, refresh_token: 'refresh-token-1', token_type: 'Bearer' })",
      '  },',
      '  store,',
      "  url: 'http://127.0.0.1:9',",
      '})',
      'await store.setItem(name, {',
      "  state: { session: Session.from({ accessToken: 'access-token', expiresAt: Date.now() + 3600000, refreshToken: 'refresh-token', user: { email: 'user@example.com', id: 'user_1' } }) },",
      '  version: 0,',
      '})',
      "await store.setItem(name + ':rotated', [{ at: Date.now(), from: Hash.sha256(Bytes.fromString('refresh-token'), { as: 'Hex' }) }])",
      'await accounts.session.get()',
      'const session = await accounts.session.refresh()',
      'return Response.json({ refreshToken: session?.refreshToken, requests, status: accounts.session.status.get().status })',
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "refreshToken": "refresh-token-1",
        "requests": [
          "/oauth2/token refresh-token",
          "/oauth2/token refresh-token",
        ],
        "status": "signedIn",
      }
    `)
  }, 30_000)
})
