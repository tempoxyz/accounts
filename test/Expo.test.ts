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
            { filter: /^(expo-(secure-store|web-browser)|react-native)$/ },
            (args) => ({ namespace: 'device', path: args.path }),
          )
          build.onLoad({ filter: /.*/, namespace: 'device' }, (args) => ({
            contents:
              args.path === 'expo-secure-store'
                ? [
                    // One keychain on the device. The bundle holds the module once, so every import shares it.
                    // As iOS does, while `globalThis.locked` holds, the keychain refuses each read and
                    // write of an entry that only an unlocked device reads, its default accessibility.
                    // As `expo-secure-store` before 58 does, an overwrite keeps the entry's accessibility.
                    'export const AFTER_FIRST_UNLOCK = 0',
                    'export const WHEN_UNLOCKED = 5',
                    'const items = new Map()',
                    'const refuse = (accessible) => { if (globalThis.locked && accessible !== AFTER_FIRST_UNLOCK) throw new Error("User interaction is not allowed.") }',
                    'export async function getItemAsync(key) { const item = items.get(key); if (item) refuse(item.accessible); return item?.value ?? null }',
                    'export async function setItemAsync(key, value, options) { const item = items.get(key); if (item) refuse(item.accessible); const accessible = item ? item.accessible : options?.keychainAccessible ?? WHEN_UNLOCKED; refuse(accessible); items.set(key, { accessible, value }) }',
                    'export async function deleteItemAsync(key) { items.delete(key) }',
                  ].join('\n')
                : args.path === 'react-native'
                  ? [
                      // `globalThis.activate()` brings the app to the foreground.
                      'const listeners = new Set()',
                      'export const AppState = { addEventListener(type, listener) { listeners.add(listener); return { remove: () => listeners.delete(listener) } } }',
                      'globalThis.activate = () => { for (const listener of listeners) listener("active") }',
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

  test('sends a request that needs a refresh while the device is locked, and saves the rotated refresh token', async () => {
    // An app can send a request after the user locks the device, such as a sync in the background.
    // The keychain refuses an entry that only an unlocked device reads, so the request fails. A lock
    // during a refresh loses the refresh token that Tempo ID rotates, and the next launch sends the
    // old refresh token again as a reuse. Every other entry, such as the guest account's private
    // key, stays readable only while the device is unlocked.
    const output = await run(
      [
        "import * as Accounts from './Accounts.ts'",
        "import * as Session from './Session.ts'",
        "import { expo } from './plugins/expo.ts'",
        'const requests = []',
        'const name = \'tempo-id:session:["http://127.0.0.1:9","client_1",1337]\'',
        "const store = expo({ redirectUri: 'com.example.app:/callback' })[0].config().store",
        'const accounts = Accounts.create({',
        '  chain: 1337,',
        "  clientId: 'client_1',",
        '  async fetch(input, init) {',
        '    const url = new URL(String(input))',
        "    requests.push(url.pathname + ' ' + (new URLSearchParams(String(init?.body)).get('refresh_token') ?? new Headers(init?.headers).get('authorization')))",
        "    if (url.pathname !== '/oauth2/token') return Response.json({ ok: true })",
        "    return Response.json({ access_token: 'access-token-1', expires_in: 3600, refresh_token: 'refresh-token-1', token_type: 'Bearer' })",
        '  },',
        "  plugins: [expo({ redirectUri: 'com.example.app:/callback' })],",
        "  url: 'http://127.0.0.1:9',",
        '})',
        'await store.setItem(name, {',
        "  state: { session: Session.from({ accessToken: 'access-token', expiresAt: Date.now() - 1000, refreshToken: 'refresh-token', user: { email: 'user@example.com', id: 'user_1' } }) },",
        '  version: 0,',
        '})',
        "await store.setItem('tempo-id:guest:client_1', { privateKey: '0x01' })",
        'await accounts.session.get()',
        'globalThis.locked = true',
        "const status = await accounts.session.fetch({ url: 'https://api.example/me' }).then((response) => response.status, (error) => error.message)",
        "const guest = await store.getItem('tempo-id:guest:client_1').then(() => 'read', (error) => error.message)",
        'globalThis.locked = false',
        'const stored = await store.getItem(name)',
        'console.log(JSON.stringify({ guest, requests, status, stored: stored?.state.session.refreshToken }))',
      ].join('\n'),
    )

    expect(output).toMatchInlineSnapshot(`
      {
        "guest": "User interaction is not allowed.",
        "requests": [
          "/oauth2/token refresh-token",
          "/me Bearer access-token-1",
        ],
        "status": 200,
        "stored": "refresh-token-1",
      }
    `)
  }, 20_000)

  test('moves a session entry that an earlier version wrote readable after the first unlock, at its next write', async () => {
    // `expo-secure-store` before 58 keeps an entry's accessibility when it overwrites the entry, so
    // an entry that an earlier version wrote would stay readable only while the device is unlocked.
    const output = await run(
      [
        "import * as SecureStore from 'expo-secure-store'",
        "import * as Accounts from './Accounts.ts'",
        "import * as DeviceStore from './internal/DeviceStore.ts'",
        "import * as Session from './Session.ts'",
        "import { expo } from './plugins/expo.ts'",
        'const name = \'tempo-id:session:["http://127.0.0.1:9","client_1",1337]\'',
        'await DeviceStore.create(SecureStore).setItem(name, {',
        "  state: { session: Session.from({ accessToken: 'access-token', expiresAt: Date.now() + 3600000, refreshToken: 'refresh-token', user: { email: 'user@example.com', id: 'user_1' } }) },",
        '  version: 0,',
        '})',
        'const accounts = Accounts.create({',
        '  chain: 1337,',
        "  clientId: 'client_1',",
        "  fetch: async () => Response.json({ access_token: 'access-token-1', expires_in: 3600, refresh_token: 'refresh-token-1', token_type: 'Bearer' }),",
        "  plugins: [expo({ redirectUri: 'com.example.app:/callback' })],",
        "  url: 'http://127.0.0.1:9',",
        '})',
        'await accounts.session.get()',
        'await accounts.session.refresh()',
        'globalThis.locked = true',
        'const stored = await accounts.config.store.getItem(name).then((value) => value?.state.session.refreshToken, (error) => error.message)',
        'console.log(JSON.stringify({ stored }))',
      ].join('\n'),
    )

    expect(output).toMatchInlineSnapshot(`
      {
        "stored": "refresh-token-1",
      }
    `)
  }, 20_000)

  test('keeps the private keys of the access keys readable only while the device is unlocked, and refreshes the session while locked', async () => {
    // The private key of an access key signs transactions on the user's Tempo Account, so a locked
    // device keeps it, while the session's tokens refresh.
    const output = await run(
      [
        "import * as SecureStore from 'expo-secure-store'",
        "import * as Accounts from './Accounts.ts'",
        "import * as DeviceStore from './internal/DeviceStore.ts'",
        "import * as Session from './Session.ts'",
        "import { expo } from './plugins/expo.ts'",
        'const name = \'tempo-id:session:["http://127.0.0.1:9","client_1",1337]\'',
        "const keyId = '0x0000000000000000000000000000000000000001'",
        "const accessKey = { account: '0x0000000000000000000000000000000000000002', chainId: 1337, keyAuthorization: { chainId: '0x539', expiry: null, keyId, signature: { type: 'secp256k1' } }, privateKey: '0x01' }",
        "const store = expo({ redirectUri: 'com.example.app:/callback' })[0].config().store",
        'const accounts = Accounts.create({',
        '  chain: 1337,',
        "  clientId: 'client_1',",
        "  fetch: async (input) => new URL(String(input)).pathname === '/oauth2/token' ? Response.json({ access_token: 'access-token-1', expires_in: 3600, refresh_token: 'refresh-token-1', token_type: 'Bearer' }) : Response.json({ ok: true }),",
        "  plugins: [expo({ redirectUri: 'com.example.app:/callback' })],",
        "  url: 'http://127.0.0.1:9',",
        '})',
        'await store.setItem(name, {',
        "  state: { session: { ...Session.from({ accessToken: 'access-token', expiresAt: Date.now() - 1000, refreshToken: 'refresh-token', user: { email: 'user@example.com', id: 'user_1' } }), accessKey } },",
        '  version: 0,',
        '})',
        'const raw = await SecureStore.getItemAsync(DeviceStore.encode(name))',
        'await accounts.session.get()',
        'globalThis.locked = true',
        "const status = await accounts.session.fetch({ url: 'https://api.example/me' }).then((response) => response.status, (error) => error.message)",
        'const locked = (await store.getItem(name))?.state.session',
        'globalThis.locked = false',
        'const unlocked = (await store.getItem(name))?.state.session',
        'console.log(JSON.stringify({',
        "  entry: raw.includes('privateKey'),",
        '  locked: { privateKey: locked?.accessKey?.privateKey ?? null, refreshToken: locked?.refreshToken },',
        '  status,',
        '  unlocked: { privateKey: unlocked?.accessKey?.privateKey ?? null, refreshToken: unlocked?.refreshToken },',
        '}))',
      ].join('\n'),
    )

    expect(output).toMatchInlineSnapshot(`
      {
        "entry": false,
        "locked": {
          "privateKey": null,
          "refreshToken": "refresh-token-1",
        },
        "status": 200,
        "unlocked": {
          "privateKey": "0x01",
          "refreshToken": "refresh-token-1",
        },
      }
    `)
  }, 20_000)
  test('restores the private keys of the access keys when the app comes to the foreground after a locked launch', async () => {
    // A sync launches the app while the device is locked, so the session loads without the private
    // keys. The user then unlocks the device and opens the app.
    const output = await run(
      [
        "import * as Session from './Session.ts'",
        "import { expo } from './plugins/expo.ts'",
        "import * as Accounts from './Accounts.ts'",
        'const name = \'tempo-id:session:["http://127.0.0.1:9","client_1",1337]\'',
        "const keyId = '0x0000000000000000000000000000000000000001'",
        "const accessKey = { account: '0x0000000000000000000000000000000000000002', chainId: 1337, keyAuthorization: { chainId: '0x539', expiry: null, keyId, signature: { type: 'secp256k1' } }, privateKey: '0x01' }",
        "const store = expo({ redirectUri: 'com.example.app:/callback' })[0].config().store",
        'await store.setItem(name, {',
        "  state: { session: { ...Session.from({ accessToken: 'access-token', expiresAt: Date.now() + 3_600_000, refreshToken: 'refresh-token', user: { email: 'user@example.com', id: 'user_1' } }), accessKey } },",
        '  version: 0,',
        '})',
        'const accounts = Accounts.create({',
        '  chain: 1337,',
        "  clientId: 'client_1',",
        "  plugins: [expo({ redirectUri: 'com.example.app:/callback' })],",
        "  url: 'http://127.0.0.1:9',",
        '})',
        'globalThis.locked = true',
        'const locked = (await accounts.session.get())?.accessKey?.privateKey ?? null',
        'const changes = []',
        'accounts.session.subscribe((session) => changes.push(session?.accessKey?.privateKey ?? null))',
        'globalThis.activate()',
        'globalThis.locked = false',
        'globalThis.activate()',
        'for (let attempt = 0; attempt < 100 && changes.length === 0; attempt++) await new Promise((resolve) => setTimeout(resolve, 20))',
        'const unlocked = (await accounts.session.get())?.accessKey?.privateKey ?? null',
        'console.log(JSON.stringify({ changes, locked, unlocked }))',
      ].join('\n'),
    )

    expect(output).toMatchInlineSnapshot(`
      {
        "changes": [
          "0x01",
        ],
        "locked": null,
        "unlocked": "0x01",
      }
    `)
  }, 20_000)

  test('removes the private key of a revoked access key from its entry', async () => {
    // A revocation drops the private key from the session, so a later read never restores it.
    const output = await run(
      [
        "import * as Session from './Session.ts'",
        "import { expo } from './plugins/expo.ts'",
        'const name = \'tempo-id:session:["http://127.0.0.1:9","client_1",1337]\'',
        "const keyId = '0x0000000000000000000000000000000000000001'",
        "const accessKey = { account: '0x0000000000000000000000000000000000000002', chainId: 1337, keyAuthorization: { chainId: '0x539', expiry: null, keyId, signature: { type: 'secp256k1' } }, privateKey: '0x01' }",
        "const store = expo({ redirectUri: 'com.example.app:/callback' })[0].config().store",
        'await store.setItem(name, {',
        "  state: { session: { ...Session.from({ accessToken: 'access-token', expiresAt: Date.now() + 3_600_000, refreshToken: 'refresh-token', user: { email: 'user@example.com', id: 'user_1' } }), accessKey } },",
        '  version: 0,',
        '})',
        "const reader = expo({ redirectUri: 'com.example.app:/callback' })[0].config().store",
        'const current = (await reader.getItem(name)).state.session',
        'const before = current.accessKey.privateKey ?? null',
        'const { privateKey: _, ...revoked } = current.accessKey',
        'await reader.setItem(name, { state: { session: { ...current, accessKey: revoked } }, version: 0 })',
        "const after = (await expo({ redirectUri: 'com.example.app:/callback' })[0].config().store.getItem(name))?.state.session?.accessKey?.privateKey ?? null",
        'console.log(JSON.stringify({ after, before }))',
      ].join('\n'),
    )

    expect(output).toMatchInlineSnapshot(`
      {
        "after": null,
        "before": "0x01",
      }
    `)
  }, 20_000)

  test('throws Store.InvalidValueError for an entry of private keys that holds no valid JSON, and quotes none of it', async () => {
    const output = await run(
      [
        "import * as Session from './Session.ts'",
        "import { expo } from './plugins/expo.ts'",
        "import * as SecureStore from 'expo-secure-store'",
        "import * as DeviceStore from './internal/DeviceStore.ts'",
        'const name = \'tempo-id:session:["http://127.0.0.1:9","client_1",1337]\'',
        "const keyId = '0x0000000000000000000000000000000000000001'",
        "const accessKey = { account: '0x0000000000000000000000000000000000000002', chainId: 1337, keyAuthorization: { chainId: '0x539', expiry: null, keyId, signature: { type: 'secp256k1' } }, privateKey: '0x01' }",
        "const store = expo({ redirectUri: 'com.example.app:/callback' })[0].config().store",
        'await store.setItem(name, {',
        "  state: { session: { ...Session.from({ accessToken: 'access-token', expiresAt: Date.now() + 3_600_000, refreshToken: 'refresh-token', user: { email: 'user@example.com', id: 'user_1' } }), accessKey } },",
        '  version: 0,',
        '})',
        "await SecureStore.setItemAsync(DeviceStore.encode(name) + '.keys', '{\"0x01\": \"0xsecret')",
        "const error = await expo({ redirectUri: 'com.example.app:/callback' })[0].config().store.getItem(name).catch((error) => error)",
        "console.log(JSON.stringify({ message: error.message, name: error.name, secret: String(error.message).includes('secret') }))",
      ].join('\n'),
    )

    expect(output).toMatchInlineSnapshot(`
      {
        "message": "Invalid value: the stored entry holds no valid JSON. Remove the entry, and sign in again.",
        "name": "Store.InvalidValueError",
        "secret": false,
      }
    `)
  }, 20_000)
})
