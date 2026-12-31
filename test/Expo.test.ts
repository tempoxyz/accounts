/**
 * Tests the `expo` preset in Node, on an in-memory stand-in for the device's secure store, since
 * Expo's native modules load only in an app.
 * @module
 */
import * as Esbuild from 'esbuild'
import * as ChildProcess from 'node:child_process'
import * as Path from 'node:path'
import { describe, expect, test } from 'vite-plus/test'

/** The folder of the library's source. */
const src = Path.resolve(import.meta.dirname, '../src')

/** Bundles `contents` with the secure store and the system browser of a device in memory, and runs it in Node without Web Locks, as React Native. */
async function run(contents: string) {
  const output = await Esbuild.build({
    bundle: true,
    format: 'esm',
    logLevel: 'silent',
    platform: 'node',
    plugins: [
      {
        name: 'device',
        setup(build) {
          build.onResolve(
            { filter: /^expo-(secure-store|web-browser)$/ },
            (args) => ({ namespace: 'device', path: args.path }),
          )
          build.onLoad({ filter: /.*/, namespace: 'device' }, (args) => ({
            contents:
              args.path === 'expo-secure-store'
                ? [
                    // One keychain on the device. The bundle holds the module once, so every import shares it.
                    'const items = new Map()',
                    // The iOS keychain refuses each read while the device is locked.
                    'export async function getItemAsync(key) { if (globalThis.locked) throw new Error("User interaction is not allowed."); return items.get(key) ?? null }',
                    'export async function setItemAsync(key, value) { items.set(key, value) }',
                    'export async function deleteItemAsync(key) { items.delete(key) }',
                  ].join('\n')
                : 'export async function openAuthSessionAsync() { return { type: "cancel" } }',
            loader: 'js',
          }))
        },
      },
    ],
    stdin: { contents, loader: 'ts', resolveDir: src },
    write: false,
  })
  const result = ChildProcess.spawnSync(
    process.execPath,
    ['--input-type=module', '--no-experimental-global-navigator'],
    { encoding: 'utf8', input: output.outputFiles[0]!.text },
  )
  if (result.status !== 0) throw new Error(result.stderr)
  return JSON.parse(result.stdout)
}

describe('expo', () => {
  test('sends one refresh for two instances of two presets, which share the secure store of the device', async () => {
    // Two instances on one `url`, `clientId`, and chain hold one session, such as a config that
    // two modules create, or that Fast Refresh runs again while the old instance lives. Each has its
    // own `expo()`, and both read the device's one secure store.
    const output = await run(
      [
        "import * as Accounts from './Accounts.ts'",
        "import * as Session from './Session.ts'",
        "import { expo } from './plugins/expo.ts'",
        'const requests = []',
        'const create = () => Accounts.create({',
        '  chain: 1337,',
        "  clientId: 'client_1',",
        '  async fetch(input, init) {',
        "    const token = new URLSearchParams(String(init?.body)).get('refresh_token')",
        '    requests.push(new URL(String(input)).pathname + " " + token)',
        "    return Response.json({ access_token: 'access-token-1', expires_in: 3600, refresh_token: 'refresh-token-1', token_type: 'Bearer' })",
        '  },',
        "  plugins: [expo({ redirectUri: 'com.example.app:/callback' })],",
        "  url: 'http://127.0.0.1:9',",
        '})',
        'await expo({ redirectUri: \'com.example.app:/callback\' })[0].config().store.setItem(\'tempo-id:session:["http://127.0.0.1:9","client_1",1337]\', {',
        "  state: { session: Session.from({ accessToken: 'access-token', expiresAt: Date.now() + 3600000, refreshToken: 'refresh-token', user: { email: 'user@example.com', id: 'user_1' } }) },",
        '  version: 0,',
        '})',
        'const instances = [create(), create()]',
        'await Promise.all(instances.map((accounts) => accounts.session.get()))',
        'const sessions = await Promise.all(instances.map((accounts) => accounts.session.refresh()))',
        'console.log(JSON.stringify({ refreshTokens: sessions.map((session) => session?.refreshToken), requests }))',
      ].join('\n'),
    )

    expect(output).toMatchInlineSnapshot(`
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
  test('throws the first invalid_grant of a refresh on Store.memory without Web Locks, as React Native, with one request', async () => {
    // Without Web Locks, the store's lock serializes every refresh in the process. Only this process
    // holds a `Store.memory`, so no other process can rotate its token, and Tempo ID's refusal is final.
    const output = await run(
      [
        "import * as Accounts from './Accounts.ts'",
        "import * as Session from './Session.ts'",
        "import * as Store from './Store.ts'",
        "import { expo } from './plugins/expo.ts'",
        'const requests = []',
        'const store = Store.memory()',
        'const accounts = Accounts.create({',
        '  chain: 1337,',
        "  clientId: 'client_1',",
        '  async fetch(input, init) {',
        "    const token = new URLSearchParams(String(init?.body)).get('refresh_token')",
        '    requests.push(new URL(String(input)).pathname + " " + token)',
        "    return Response.json({ error: 'invalid_grant', error_description: 'The refresh token is revoked.' }, { status: 400 })",
        '  },',
        "  plugins: [expo({ redirectUri: 'com.example.app:/callback' })],",
        '  store,',
        "  url: 'http://127.0.0.1:9',",
        '})',
        'await store.setItem(\'tempo-id:session:["http://127.0.0.1:9","client_1",1337]\', {',
        "  state: { session: Session.from({ accessToken: 'access-token', expiresAt: Date.now() + 3600000, refreshToken: 'refresh-token', user: { email: 'user@example.com', id: 'user_1' } }) },",
        '  version: 0,',
        '})',
        'await accounts.session.get()',
        'const started = Date.now()',
        'const error = await accounts.session.refresh().then(() => undefined, (error) => error)',
        'console.log(JSON.stringify({ code: error?.code, fast: Date.now() - started < 500, requests, session: await accounts.session.get() ?? null }))',
      ].join('\n'),
    )

    expect(output).toMatchInlineSnapshot(`
      {
        "code": "invalid_grant",
        "fast": true,
        "requests": [
          "/oauth2/token refresh-token",
        ],
        "session": null,
      }
    `)
  }, 20_000)

  test('keeps the DPoP key in the secure store beside the session, so a session that the app restores after a relaunch refreshes', async () => {
    // Tempo ID binds the tokens to the DPoP key of the sign-in, and refuses a refresh with a proof of
    // another DPoP key. Each `dpop` call is a launch of the app, which reads the secure store again.
    const output = await run(
      [
        "import * as Accounts from './Accounts.ts'",
        "import * as Session from './Session.ts'",
        "import { dpop } from './plugins/dpop.ts'",
        "import { expo, secureStore } from './plugins/expo.ts'",
        'const requests = []',
        'let bound',
        'const launch = async () => Accounts.create({',
        '  chain: 1337,',
        "  clientId: 'client_1',",
        '  async fetch(input, init) {',
        "    const proof = new Headers(init?.headers).get('dpop')",
        "    const { jwk } = JSON.parse(Buffer.from(proof.split('.')[0], 'base64url').toString())",
        '    bound ??= jwk.x',
        "    requests.push(new URL(String(input)).pathname + (jwk.x === bound ? ' bound' : ' other'))",
        "    if (jwk.x !== bound) return Response.json({ error: 'invalid_dpop_proof' }, { status: 400 })",
        "    return Response.json({ access_token: 'access-token-1', expires_in: 3600, refresh_token: 'refresh-token-' + requests.length, token_type: 'DPoP' })",
        '  },',
        "  plugins: [expo({ redirectUri: 'com.example.app:/callback' }), await dpop({ store: secureStore() })],",
        "  url: 'http://127.0.0.1:9',",
        '})',
        'const first = await launch()',
        'await first.config.store.setItem(\'tempo-id:session:["http://127.0.0.1:9","client_1",1337]\', {',
        "  state: { session: Session.from({ accessToken: 'access-token', expiresAt: Date.now() + 3600000, refreshToken: 'refresh-token', user: { email: 'user@example.com', id: 'user_1' } }) },",
        '  version: 0,',
        '})',
        'await first.session.refresh()',
        'const second = await launch()',
        'await second.session.get()',
        'const refreshed = await second.session.refresh().then((session) => session.refreshToken, (error) => error.message)',
        'console.log(JSON.stringify({ refreshed, requests }))',
      ].join('\n'),
    )

    expect(output).toMatchInlineSnapshot(`
      {
        "refreshed": "refresh-token-2",
        "requests": [
          "/oauth2/token bound",
          "/oauth2/token bound",
        ],
      }
    `)
  }, 20_000)

  test('sends a request with the stored DPoP key after a launch while the device is locked, such as in the background', async () => {
    // The system launches the app while the secure store refuses each read. The user then unlocks
    // the device, and opens the app in the same process.
    const output = await run(
      [
        "import * as Accounts from './Accounts.ts'",
        "import * as Dpop from './internal/Dpop.ts'",
        "import * as Session from './Session.ts'",
        "import { dpop } from './plugins/dpop.ts'",
        "import { expo, secureStore } from './plugins/expo.ts'",
        'const requests = []',
        'const thumbprint = (init) => {',
        "  const { jwk } = JSON.parse(Buffer.from(new Headers(init?.headers).get('dpop').split('.')[0], 'base64url').toString())",
        '  return Dpop.thumbprint({ jwk })',
        '}',
        'const token = (jkt) => [{ alg: "ES256" }, { cnf: { jkt } }].map((part) => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".") + ".signature"',
        'const launch = async () => Accounts.create({',
        '  chain: 1337,',
        "  clientId: 'client_1',",
        '  async fetch(input, init) {',
        '    const jkt = thumbprint(init)',
        "    requests.push(new URL(String(input)).pathname + (jkt === bound ? ' bound' : ' other'))",
        "    return Response.json({ access_token: token(jkt), expires_in: 3600, refresh_token: 'refresh-token-1', token_type: 'DPoP' })",
        '  },',
        "  plugins: [expo({ redirectUri: 'com.example.app:/callback' }), await dpop({ store: secureStore() })],",
        "  url: 'http://127.0.0.1:9',",
        '})',
        'const first = await launch()',
        'const bound = Dpop.thumbprint(first.config.dpop)',
        'await first.config.store.setItem(\'tempo-id:session:["http://127.0.0.1:9","client_1",1337]\', {',
        "  state: { session: Session.from({ accessToken: token(bound), expiresAt: Date.now() + 3600000, refreshToken: 'refresh-token', user: { email: 'user@example.com', id: 'user_1' } }) },",
        '  version: 0,',
        '})',
        'globalThis.locked = true',
        'const second = await launch()',
        'const settle = (promise) => promise.then((value) => value.status ?? value.user.id, (error) => error.message)',
        'const locked = await settle(second.session.get())',
        'globalThis.locked = false',
        'const restored = await settle(second.session.get())',
        "const fetched = await settle(second.session.fetch({ url: 'https://api.example/me' }))",
        'const refreshed = await settle(second.session.refresh())',
        'console.log(JSON.stringify({ fetched, locked, refreshed, requests, restored }))',
      ].join('\n'),
    )

    expect(output).toMatchInlineSnapshot(`
      {
        "fetched": 200,
        "locked": "User interaction is not allowed.",
        "refreshed": "user_1",
        "requests": [
          "/me bound",
          "/oauth2/token bound",
        ],
        "restored": "user_1",
      }
    `)
  }, 20_000)

  test('restores the session, sends a Bearer request, and signs with a DPoP key of the process, while the secure store refuses only the entry of the DPoP key', async () => {
    // The entry fails at each read, such as one that the device can no longer decrypt.
    const output = await run(
      [
        "import * as Accounts from './Accounts.ts'",
        "import * as Dpop from './internal/Dpop.ts'",
        "import * as Session from './Session.ts'",
        "import * as Store from './Store.ts'",
        "import { dpop } from './plugins/dpop.ts'",
        "import { expo, secureStore } from './plugins/expo.ts'",
        'const device = secureStore()',
        'const store = Store.from({',
        '  ...device,',
        '  async getItem(key) {',
        "    if (key === 'tempo-id:dpop') throw new Error('Could not decrypt the value.')",
        '    return await device.getItem(key)',
        '  },',
        '})',
        'const accounts = Accounts.create({',
        '  chain: 1337,',
        "  clientId: 'client_1',",
        '  fetch: async () => Response.json({}),',
        "  plugins: [expo({ redirectUri: 'com.example.app:/callback' }), await dpop({ store })],",
        '  store,',
        "  url: 'http://127.0.0.1:9',",
        '})',
        'await device.setItem(\'tempo-id:session:["http://127.0.0.1:9","client_1",1337]\', {',
        "  state: { session: Session.from({ accessToken: 'access-token', expiresAt: Date.now() + 3600000, refreshToken: 'refresh-token', user: { email: 'user@example.com', id: 'user_1' } }) },",
        '  version: 0,',
        '})',
        'const session = await accounts.session.get()',
        "const { status } = await accounts.session.fetch({ url: 'https://api.example/me' })",
        "const proof = await Dpop.proof(accounts.config.dpop, { method: 'POST', url: 'https://api.example/token' })",
        'console.log(JSON.stringify({ proof: proof.split(".").length, status, user: session?.user.id }))',
      ].join('\n'),
    )

    expect(output).toMatchInlineSnapshot(`
      {
        "proof": 3,
        "status": 200,
        "user": "user_1",
      }
    `)
  }, 20_000)

  test('replaces a DPoP key without valid JSON in the secure store, such as after a partial write, at the first proof', async () => {
    const output = await run(
      [
        "import * as SecureStore from 'expo-secure-store'",
        "import * as Dpop from './internal/Dpop.ts'",
        "import { dpop } from './plugins/dpop.ts'",
        "import { secureStore } from './plugins/expo.ts'",
        "await SecureStore.setItemAsync('tempo-id_003adpop', '{')",
        'const keyOf = async () => (await dpop({ store: secureStore() })).config().dpop',
        'const first = await keyOf()',
        "await Dpop.proof(first, { method: 'GET', url: 'https://api.example/me' })",
        'console.log(JSON.stringify({ same: Dpop.thumbprint(await keyOf()) === Dpop.thumbprint(first) }))',
      ].join('\n'),
    )

    expect(output).toMatchInlineSnapshot(`
      {
        "same": true,
      }
    `)
  }, 20_000)

  test('throws for the `dpop` plugin with the secure store under a WebCrypto polyfill without a global CryptoKey, before any write, and holds a DPoP key of the process without a store', async () => {
    // A WebCrypto polyfill of React Native can define no global `CryptoKey`, so no stored DPoP key
    // would pass as one at the next launch.
    const output = await run(
      [
        "import { dpop } from './plugins/dpop.ts'",
        "import { secureStore } from './plugins/expo.ts'",
        'delete globalThis.CryptoKey',
        'const store = secureStore()',
        'const error = await dpop({ store }).then(() => null, (error) => error.message)',
        // Without a store, the plugin keeps no DPoP key, so it holds one for the process.
        'const lifetime = await dpop().then((plugin) => plugin.config().dpop.lifetime, (error) => error.message)',
        "console.log(JSON.stringify({ error, lifetime, stored: await store.getItem('tempo-id:dpop') ?? null }))",
      ].join('\n'),
    )

    expect(output).toMatchInlineSnapshot(`
      {
        "error": "Invalid DPoP key: the runtime has no global \`CryptoKey\`, which identifies a stored DPoP key. Install a WebCrypto polyfill that defines it, or create the instance without \`dpop\`.",
        "lifetime": "process",
        "stored": null,
      }
    `)
  }, 20_000)

  test('throws for the `dpop` plugin without a store beside the preset, whose next launch could not refresh the session', async () => {
    const output = await run(
      [
        "import * as Accounts from './Accounts.ts'",
        "import { dpop } from './plugins/dpop.ts'",
        "import { expo } from './plugins/expo.ts'",
        'const plugin = await dpop()',
        'const error = (() => {',
        '  try {',
        "    Accounts.create({ chain: 1337, clientId: 'client_1', plugins: [expo({ redirectUri: 'com.example.app:/callback' }), plugin], url: 'http://127.0.0.1:9' })",
        '  } catch (error) {',
        '    return error.name',
        '  }',
        '})()',
        'console.log(JSON.stringify({ error: error ?? null }))',
      ].join('\n'),
    )

    expect(output).toMatchInlineSnapshot(`
      {
        "error": "TypeError",
      }
    `)
  }, 20_000)
})
