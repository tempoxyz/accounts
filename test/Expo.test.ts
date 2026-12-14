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
                    'export const snapshot = () => [...items]',
                    'export const restore = saved => { for (const [key, item] of saved) items.set(key, item) }',
                    'const refuse = (accessible) => { if (globalThis.locked && accessible !== AFTER_FIRST_UNLOCK) throw new Error("User interaction is not allowed.") }',
                    'export async function getItemAsync(key) { globalThis.onRead?.(key); const item = items.get(key); if (item) refuse(item.accessible); return item?.value ?? null }',
                    'export async function setItemAsync(key, value, options) { await globalThis.beforeWrite?.(key, value); const item = items.get(key); if (item) refuse(item.accessible); const accessible = item ? item.accessible : options?.keychainAccessible ?? WHEN_UNLOCKED; refuse(accessible); items.set(key, { accessible, value }) }',
                    'export async function deleteItemAsync(key) { items.delete(key) }',
                  ].join('\n')
                : args.path === 'react-native'
                  ? [
                      // `globalThis.activate()` brings the app to the foreground.
                      'const listeners = new Set()',
                      'export const AppState = { addEventListener(type, listener) { listeners.add(listener); return { remove: () => listeners.delete(listener) } } }',
                      'globalThis.activate = () => { for (const listener of listeners) listener("active"); return listeners.size }',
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
    [
      '--expose-gc',
      '--input-type=module',
      '--no-experimental-global-navigator',
    ],
    { encoding: 'utf8', input: output.outputFiles[0]!.text },
  )
  if (result.status !== 0) throw new Error(result.stderr)
  return JSON.parse(result.stdout)
}

describe('expo', () => {
  test('drops foreground subscriptions for discarded instances and keeps the active instance', async () => {
    const result = await run(`
      import * as Accounts from './Accounts.ts'
      import * as DeviceStore from './internal/DeviceStore.ts'
      import { expo } from './plugins/expo.ts'
      let discarded
      const create = id => Accounts.create({
        chain:1337, clientId:id, url:'https://id.example',
        plugins:[expo({redirectUri:'app:/return'}), {id:'observer',setup(context) {
          if (id === 'discarded') discarded = new WeakRef(context.session)
        }}],
      })
      const live = create('live')
      await create('discarded').session.get()
      await live.session.get()
      for (let i = 0; i < 10 && discarded.deref(); ++i) {
        await new Promise(setImmediate)
        globalThis.gc()
      }
      const reads = new Set()
      globalThis.onRead = key => reads.add(key)
      const subscriptions = globalThis.activate()
      await new Promise(setImmediate)
      const read = id => reads.has(DeviceStore.encode('tempo-id:session:' + JSON.stringify(['https://id.example', id, 1337]) + ':rotated') + '__journal')
      console.log(JSON.stringify({collected:!discarded.deref(), discarded:read('discarded'), live:read('live'), subscriptions}))
      await live.session.get()
    `)
    expect(result).toMatchInlineSnapshot(`
      {
        "collected": true,
        "discarded": false,
        "live": true,
        "subscriptions": 1,
      }
    `)
  })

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

  test('never dispatches without a durable pending journal and never replays a sealed rotation', async () => {
    const output = await run(`
      import * as Accounts from './Accounts.ts'
      import * as Session from './Session.ts'
      import { Bytes, Hash } from 'ox'
      import { expo } from './plugins/expo.ts'
      const name = 'tempo-id:session:' + JSON.stringify(['https://id.example', 'client', 1337])
      const digest = value => Hash.sha256(Bytes.fromString(value), {as: 'Hex'})
      const calls = []
      const create = () => Accounts.create({
        chain: 1337, clientId: 'client', url: 'https://id.example',
        plugins: [expo({ redirectUri: 'app:/return' })],
        async fetch(input, init) {
          const token = new URLSearchParams(init.body).get('refresh_token')
          const row = (await store.getItem(name + ':rotated')).find(row => row.from === digest(token))
          calls.push([token, !!row?.id && !!row?.sentAt && !row?.toDigest])
          return Response.json({access_token: 'issued', expires_in: 3600, refresh_token: 'successor', token_type: 'Bearer'})
        },
      })
      const accounts = create()
      const store = accounts.config.store
      const saved = { version: 0, state: { session: Session.from({
        accessToken: 'access', expiresAt: Date.now() - 1, refreshToken: 'predecessor', user: {id: 'user'},
      })}}
      await store.setItem(name, saved)
      await accounts.session.get()
      globalThis.locked = true
      Object.defineProperty(crypto, 'randomUUID', {value: undefined})
      globalThis.beforeWrite = key => { if (key.endsWith('__journal')) { globalThis.beforeWrite = undefined; throw new Error('journal refused') } }
      const refused = await accounts.session.refresh().catch(error => error.message)
      globalThis.beforeWrite = undefined
      await accounts.session.refresh()
      const locked = await store.getItem(name + ':rotated')
      await store.setItem(name, saved)
      const replay = await create().session.refresh().then(() => 'sent', () => 'blocked')
      globalThis.locked = false
      const opened = await store.getItem(name + ':rotated')
      const recovered = await create().session.refresh()
      console.log(JSON.stringify({calls, recovered: recovered.refreshToken, completed: locked[0].toDigest === digest('successor'), hidden: !locked[0].to, opened: opened[0].to, refused, replay}))
    `)
    expect(output).toMatchInlineSnapshot(`
      {
        "calls": [
          [
            "predecessor",
            true,
          ],
          [
            "successor",
            true,
          ],
        ],
        "completed": true,
        "hidden": true,
        "opened": "successor",
        "recovered": "successor",
        "refused": "journal refused",
        "replay": "blocked",
      }
    `)
  }, 20_000)

  test('recovers the interrupted send of an opened successor only within its original replay window', async () => {
    const result = await run(`
      import * as Accounts from './Accounts.ts'
      import * as Session from './Session.ts'
      import { Bytes, Hash } from 'ox'
      import { expo } from './plugins/expo.ts'
      const name = 'tempo-id:session:' + JSON.stringify(['https://id.example', 'client', 1337])
      const digest = token => Hash.sha256(Bytes.fromString(token), {as:'Hex'})
      const store = expo({redirectUri:'app:/return'})[0].config().store
      const journal = name + ':rotated'
      const requests = []
      const create = () => Accounts.create({
        chain:1337,clientId:'client',url:'https://id.example',plugins:[expo({redirectUri:'app:/return'})],
        async fetch(input, init) {
          requests.push(new URLSearchParams(init.body).get('refresh_token'))
          return Response.json({access_token:'issued',expires_in:3600,refresh_token:'next',token_type:'Bearer'})
        },
      })
      await store.setItem(name,{version:0,state:{session:Session.from({accessToken:'access',expiresAt:Date.now()+3600000,refreshToken:'spent',user:{id:'old'}})}})
      const chain = [{at:Date.now(),from:digest('spent'),to:'middle'}, {at:Date.now(),from:digest('middle'),to:'current'}]
      const attempt = async (pending, locked) => {
        await store.setItem(journal, [...chain, {at:Date.now(),from:digest('current'),...pending}])
        globalThis.locked = locked
        const outcome = await create().session.refresh().then(s => s.refreshToken, () => 'blocked')
        globalThis.locked = false
        return outcome
      }
      const locked = await attempt({sentAt:Date.now()}, true)
      const expired = await attempt({sentAt:Date.now()-60000}, false)
      const marked = await attempt({}, false)
      const recovered = await attempt({sentAt:Date.now()}, false)
      console.log(JSON.stringify({expired,locked,marked,recovered,requests}))
    `)
    expect(result).toEqual({
      expired: 'blocked',
      locked: 'blocked',
      marked: 'blocked',
      recovered: 'next',
      requests: ['current'],
    })
  }, 20_000)

  test('keeps a completed rotation when the first history read transiently fails before dispatch', async () => {
    const result = await run(`
      import * as Accounts from './Accounts.ts'
      import * as Session from './Session.ts'
      import { Bytes, Hash } from 'ox'
      import { expo } from './plugins/expo.ts'
      const name = 'tempo-id:session:' + JSON.stringify(['https://id.example', 'client', 1337])
      const journal = name + ':rotated'
      const digest = value => Hash.sha256(Bytes.fromString(value), {as: 'Hex'})
      const requests = []
      const accounts = Accounts.create({
        chain: 1337, clientId: 'client', url: 'https://id.example',
        plugins: [expo({redirectUri: 'app:/return'})],
        async fetch(input, init) {
          requests.push(new URLSearchParams(init.body).get('refresh_token'))
          return Response.json({access_token: 'issued', expires_in: 3600, refresh_token: 'unexpected', token_type: 'Bearer'})
        },
      })
      const store = accounts.config.store
      await store.setItem(name, {version: 0, state: {session: Session.from({
        accessToken: 'access', expiresAt: Date.now() + 3600000, refreshToken: 'spent', user: {id:'old'},
      })}})
      await accounts.session.get()
      await store.setItem(journal, [{at: Date.now(), from: digest('spent'), to: 'terminal'}])
      globalThis.locked = true
      let refused = false
      globalThis.onRead = key => {
        if (!refused && key.endsWith('__journal')) { refused = true; throw new Error('transient') }
      }
      const result = await accounts.session.refresh().then(() => 'sent', () => 'blocked')
      const [row] = await store.getItem(journal)
      console.log(JSON.stringify({kept: row.toDigest === digest('terminal'), refused, requests, result}))
    `)
    expect(result).toEqual({
      kept: true,
      refused: true,
      requests: [],
      result: 'blocked',
    })
  }, 20_000)

  test('records a fresh dispatch when the previous response kept the same refresh token', async () => {
    const result = await run(`
      import * as Accounts from './Accounts.ts'
      import * as Session from './Session.ts'
      import { expo } from './plugins/expo.ts'
      const name = 'tempo-id:session:' + JSON.stringify(['https://id.example', 'client', 1337])
      const recorded = []
      const accounts = Accounts.create({
        chain: 1337, clientId: 'client', url: 'https://id.example',
        plugins: [expo({redirectUri: 'app:/return'})],
        async fetch(input, init) {
          const [row] = await store.getItem(name + ':rotated')
          recorded.push(!!row?.id && !!row?.sentAt && !row?.toDigest)
          return Response.json({access_token: 'issued', expires_in: 3600, refresh_token: 'same', token_type: 'Bearer'})
        },
      })
      const store = accounts.config.store
      await store.setItem(name, { version: 0, state: { session: Session.from({
        accessToken: 'access', expiresAt: Date.now() + 3600000, refreshToken: 'same', user: {id: 'old'},
      })}})
      await accounts.session.get()
      await accounts.session.refresh()
      await accounts.session.refresh()
      console.log(JSON.stringify(recorded))
    `)
    expect(result).toEqual([true, true])
  }, 20_000)

  test('defers just the completed successor until unlock, across instances and multiple rotations', async () => {
    const output = await run(`
      import * as Accounts from './Accounts.ts'
      import * as Session from './Session.ts'
      import { Bytes, Hash } from 'ox'
      import { expo } from './plugins/expo.ts'
      const name = 'tempo-id:session:' + JSON.stringify(['https://id.example', 'client', 1337])
      const journal = name + ':rotated'
      const digest = value => Hash.sha256(Bytes.fromString(value), {as: 'Hex'})
      const requests = []
      let context
      const create = () => Accounts.create({
        chain: 1337, clientId: 'client', url: 'https://id.example',
        plugins: [expo({redirectUri: 'app:/return'}), {id:'observer', setup(current) { context = current }}],
        async fetch(input, init) {
          requests.push([new URL(input).pathname, new URLSearchParams(init.body).get('token')])
          return new Response(null, {status: 200})
        },
      })
      const accounts = create()
      const store = accounts.config.store
      const save = (token, user) => store.setItem(name, { version: 0, state: { session: Session.from({
        accessToken: 'access', expiresAt: Date.now() + 3600000, refreshToken: token, user: {id: user},
      })}})
      await save('first', 'old')
      await accounts.session.get()
      globalThis.locked = true
      await store.setItem(journal, [
        {at: Date.now(), expiresAt: Date.now() + 3600000, from: digest('first'), to: 'second'},
        {at: Date.now(), expiresAt: Date.now() + 3600000, from: digest('second'), to: 'third'},
        {at: Date.now(), from: digest('pending'), sentAt: Date.now()},
      ])
      await save('replacement', 'new')
      await context.session.reload()
      await context.session.exclusive(async () => {})
      const entries = await store.getItem(journal)
      const before = [...requests]
      globalThis.locked = false
      create()
      globalThis.activate()
      await context.session.resumeRevocations()
      await context.session.resumeRevocations()
      console.log(JSON.stringify({before, deferred: entries.map(row => !!row.deferred), requests, hidden: entries.every(row => !row.to)}))
    `)
    expect(output).toMatchInlineSnapshot(`
      {
        "before": [],
        "deferred": [
          false,
          true,
          false,
        ],
        "hidden": true,
        "requests": [
          [
            "/oauth2/revoke",
            "third",
          ],
        ],
      }
    `)
  }, 20_000)

  test.each(['locked', 'open', 'pending', 'unchanged'] as const)(
    'sign-out follows the recorded terminal token after a restart: %s',
    async (mode) => {
      const result = await run(`
      import * as Accounts from './Accounts.ts'
      import * as Session from './Session.ts'
      import { Bytes, Hash } from 'ox'
      import { expo } from './plugins/expo.ts'
      const mode = ${JSON.stringify(mode)}
      const name = 'tempo-id:session:' + JSON.stringify(['https://id.example', 'client', 1337])
      const digest = value => Hash.sha256(Bytes.fromString(value), {as: 'Hex'})
      const requests = []
      let context
      const create = () => Accounts.create({
        chain: 1337, clientId: 'client', url: 'https://id.example',
        plugins: [expo({redirectUri: 'app:/return'}), {id:'observer', setup(current) { context = current }}],
        async fetch(input, init) {
          requests.push([new URL(input).pathname, new URLSearchParams(init.body).get('token')])
          return new Response(null, {status: 200})
        },
      })
      const store = expo({redirectUri: 'app:/return'})[0].config().store
      await store.setItem(name, { version: 0, state: { session: Session.from({
        accessToken: 'access', expiresAt: Date.now() + 3600000, refreshToken: 'spent', user: {id: 'old'},
      })}})
      await store.setItem(name + ':rotated', [
        {at: Date.now(), from: digest('spent'), to: 'intermediate'},
        {at: Date.now(), from: digest('intermediate'), ...(mode === 'pending' ? {sentAt: Date.now()} : {to: mode === 'unchanged' ? 'intermediate' : 'terminal'})},
      ])
      globalThis.locked = mode !== 'open'
      const accounts = create()
      await accounts.session.get()
      const unconfirmed = await accounts.signOut().then(() => false, error => error instanceof Accounts.RequestError && error.status === 0)
      const erased = !(await store.getItem(name))?.state?.session
      const before = requests.length
      globalThis.locked = false
      create()
      globalThis.activate()
      await context.session.resumeRevocations()
      await context.session.resumeRevocations()
      console.log(JSON.stringify({before, erased, requests, unconfirmed}))
    `)
      expect(result).toEqual({
        before: mode === 'open' ? 1 : 0,
        unconfirmed: mode === 'pending',
        erased: true,
        requests:
          mode === 'pending'
            ? []
            : [
                [
                  '/oauth2/revoke',
                  mode === 'unchanged' ? 'intermediate' : 'terminal',
                ],
              ],
      })
    },
    20_000,
  )

  test.each(['sign-out', 'expired key'] as const)(
    'retains an unanswered refresh through %s and restarts until a completed rotation proves its target',
    async (mode) => {
      const result = await run(`
      import * as Accounts from './Accounts.ts'
      import * as Session from './Session.ts'
      import * as Store from './Store.ts'
      import { Bytes, Hash } from 'ox'
      import { expo } from './plugins/expo.ts'
      const mode = ${JSON.stringify(mode)}
      const name = 'tempo-id:session:' + JSON.stringify(['https://id.example', 'client', 1337])
      const journal = name + ':rotated'
      const queue = name + ':unchecked'
      const digest = token => Hash.sha256(Bytes.fromString(token), {as:'Hex'})
      const store = expo({redirectUri:'app:/return'})[0].config().store
      let context, sent, online = false, familyLive = true
      const requests = []
      const config = {
        chain:1337, clientId:'client', url:'https://id.example',
        async fetch(input, init) {
          const path = new URL(input).pathname
          const form = new URLSearchParams(init.body)
          const token = form.get('refresh_token') ?? form.get('token')
          requests.push([path,token])
          if (path === '/oauth2/token') {
            if (token === 'other-device')
              return familyLive ? Response.json({access_token:'other-access',expires_in:3600,refresh_token:'other-successor',token_type:'Bearer'}) : Response.json({error:'invalid_grant'},{status:400})
            if (sent) familyLive = false
            sent = await store.getItem(journal)
            return Response.json({access_token:'issued',expires_in:3600,refresh_token:'successor',token_type:'Bearer'})
          }
          if (online && token !== 'successor') familyLive = false
          return new Response(null,{status:online?200:503})
        },
      }
      const create = () => Accounts.create({...config, plugins:[expo({redirectUri:'app:/return'}), {id:'observer',setup(current){context=current}}]})
      const saved = {version:0,state:{session:Session.from({accessToken:'access',expiresAt:Date.now()+3600000,refreshToken:'predecessor',user:{id:'old'}})}}
      await store.setItem(name,saved)
      await create().session.refresh()
      const completed = await store.getItem(journal)
      // Restore the on-disk state at dispatch, as if the response never reached the device.
      if (mode === 'expired key') {
        saved.state.session.accessKey = {account:'0x0000000000000000000000000000000000000002',chainId:1337,keyAuthorization:{keyId:'0x0000000000000000000000000000000000000001',expiry:1,chainId:'0x539',signature:{type:'secp256k1'}},privateKey:'0x01'}
        sent[0].sentAt -= 60000
      }
      await store.setItem(name,saved)
      await store.setItem(journal,sent)
      const accounts = create()
      let unconfirmed = false
      if (mode === 'expired key') { await context.session.load(); await context.session.exclusive(async()=>{}) }
      else unconfirmed = await accounts.signOut().then(() => false, error => error instanceof Accounts.RequestError && error.status === 0 && error.code === 'server_error')
      const erased = !(await store.getItem(name))?.state?.session
      const [pending] = await store.getItem(queue) ?? []
      const keptSend = !!sent[0].id && pending?.id === sent[0].id && pending?.sentAt === sent[0].sentAt &&
        pending.from === digest('predecessor') && !pending.to && !pending.toDigest
      await store.setItem(journal,[{at:Date.now(),from:digest('unrelated'),to:'other-device'}])
      create()
      await context.session.resumeRevocations()
      const outstanding = (await store.getItem(queue))?.some(row => row.id === sent[0].id)
      const beforeProof = requests.slice()
      await store.setItem(journal,completed)
      await context.session.resumeRevocations()
      create()
      online=true
      await context.session.resumeRevocations()
      await context.session.resumeRevocations()
      const afterProof = requests.slice(beforeProof.length)
      const sibling = Store.memory()
      await sibling.setItem(name,{version:0,state:{session:Session.from({accessToken:'other-access',expiresAt:Date.now()+3600000,refreshToken:'other-device',user:{id:'old'}})}})
      const other = await Accounts.create({...config,store:sibling}).session.refresh()
      console.log(JSON.stringify({beforeProof,erased,keptSend,outstanding,afterProof,unconfirmed,other:other.refreshToken,remaining:(await store.getItem(queue))?.length}))
    `)
      expect(result).toEqual({
        afterProof: [
          ['/oauth2/revoke', 'successor'],
          ['/oauth2/revoke', 'successor'],
        ],
        beforeProof: [['/oauth2/token', 'predecessor']],
        erased: true,
        keptSend: true,
        other: 'other-successor',
        outstanding: true,
        remaining: 0,
        unconfirmed: mode === 'sign-out',
      })
    },
    20_000,
  )

  test.each(['completed', 'pending', 'queue refused'] as const)(
    'releases only the ended lineage after a successor refresh: %s',
    async (mode) => {
      const result = await run(`
      import * as Accounts from './Accounts.ts'
      import * as Session from './Session.ts'
      import { Bytes, Hash } from 'ox'
      import { expo } from './plugins/expo.ts'
      const mode = ${JSON.stringify(mode)}
      const name = 'tempo-id:session:' + JSON.stringify(['https://id.example', 'client', 1337])
      const journal = name + ':rotated'
      const queue = name + ':unchecked'
      const digest = token => Hash.sha256(Bytes.fromString(token), {as:'Hex'})
      const store = expo({redirectUri:'app:/return'})[0].config().store
      const requests = []
      let context, dispatched
      const create = () => Accounts.create({
        chain:1337, clientId:'client', url:'https://id.example',
        plugins:[expo({redirectUri:'app:/return'}), {id:'observer',setup(current){context=current}}],
        async fetch(input,init) {
          const path = new URL(input).pathname
          const form = new URLSearchParams(init.body)
          const token = form.get('refresh_token') ?? form.get('token')
          requests.push([path,token])
          if (path === '/oauth2/token') {
            dispatched = await store.getItem(journal)
            return Response.json({access_token:'issued',expires_in:3600,refresh_token:token === 'original' ? 'successor' : 'next',token_type:'Bearer'})
          }
          return new Response(null,{status:200})
        },
      })
      const accounts = create()
      const saved = {version:0,state:{session:Session.from({accessToken:'access',expiresAt:Date.now()+3600000,refreshToken:'original',user:{id:'user'}})}}
      await store.setItem(name,saved)
      await accounts.session.get()
      await store.setItem(journal,[
        {at:Date.now(),from:digest('previous'),to:'prior-terminal',deferred:digest('original')},
        {at:Date.now(),from:digest('unrelated'),to:'other-terminal',deferred:digest('other-owner')},
      ])
      globalThis.locked = true
      await accounts.session.refresh()
      if (mode !== 'completed') {
        await accounts.session.refresh()
        // Restart from the journal at dispatch, before the response reached the device.
        await store.setItem(journal,dispatched)
      }
      // The primary write did not survive. Only the journal identifies the new owner.
      await store.setItem(name,saved)
      const restarted = create()
      if (mode === 'queue refused')
        globalThis.beforeWrite = key => { if (key.endsWith('unchecked__journal')) throw new Error('queue unavailable') }
      const outcome = await restarted.signOut().then(() => 'confirmed', error => error instanceof Accounts.RequestError && error.status === 0 ? 'unconfirmed' : error.message)
      globalThis.locked = false
      await context.session.resumeRevocations()
      const recovered = requests.filter(([path]) => path === '/oauth2/revoke').map(([,token]) => token)
      globalThis.beforeWrite = undefined
      await context.session.resumeRevocations()
      create()
      await context.session.resumeRevocations()
      const outstanding = (await store.getItem(queue)).filter(row => row.id)
      console.log(JSON.stringify({outcome,recovered,revokes:requests.filter(([path])=>path === '/oauth2/revoke').length,kept:outstanding.length === 1 && outstanding[0].id === dispatched.find(row => row.from === digest('successor'))?.id}))
    `)
      expect(result).toEqual({
        kept: mode !== 'completed',
        outcome: {
          completed: 'confirmed',
          pending: 'unconfirmed',
          'queue refused': 'queue unavailable',
        }[mode],
        recovered:
          mode === 'completed'
            ? ['prior-terminal', 'successor']
            : ['prior-terminal'],
        revokes: mode === 'completed' ? 2 : 1,
      })
    },
    20_000,
  )

  test.each(['unspent', 'sent', 'late completion'] as const)(
    'retains the queued sign-out target and its later sends while another session fills the journal: %s',
    async (mode) => {
      const result = await run(`
      import * as Accounts from './Accounts.ts'
      import * as Session from './Session.ts'
      import { createServer } from 'node:http'
      import { Bytes, Hash } from 'ox'
      import { expo } from './plugins/expo.ts'
      const name = 'tempo-id:session:' + JSON.stringify(['https://id.example', 'client', 1337])
      const digest = token => Hash.sha256(Bytes.fromString(token), {as:'Hex'})
      const requests = []
      let next = 0, context
      const issuer = createServer(async (request, response) => {
        let body = ''
        for await (const chunk of request) body += chunk
        const form = new URLSearchParams(body)
        requests.push([request.url, form.get('refresh_token') ?? form.get('token')])
        response.setHeader('content-type', 'application/json')
        response.end(request.url === '/oauth2/token'
          ? JSON.stringify({access_token:'access',expires_in:3600,refresh_token:'new-'+(++next),token_type:'Bearer'})
          : '{}')
      })
      await new Promise(resolve => issuer.listen(0, '127.0.0.1', resolve))
      const create = () => Accounts.create({
        chain:1337, clientId:'client', url:'https://id.example',
        fetch:(input,init) => fetch('http://127.0.0.1:'+issuer.address().port+new URL(input).pathname,init),
        plugins:[expo({redirectUri:'app:/return'}), {id:'observer',setup(current){context=current}}],
      })
      const first = create(), store = first.config.store
      const save = token => store.setItem(name,{version:0,state:{session:Session.from({
        accessToken:'access',expiresAt:Date.now()+3600000,refreshToken:token,user:{id:token},
      })}})
      await save('spent')
      await first.session.get()
      const late = ${JSON.stringify(mode)} === 'late completion'
      const send = {at:Date.now(),from:digest('spent'),id:crypto.randomUUID(),sentAt:Date.now()}
      const link = {at:Date.now(),from:digest('spent'),to:'terminal'}
      await store.setItem(name+':rotated',[late ? send : link])
      globalThis.locked = true
      globalThis.beforeWrite = key => { if (key.endsWith('rotated__journal')) throw new Error('journal unavailable') }
      if (late) {
        await first.signOut().then(() => { throw new Error('Unexpected confirmation') }, error => {
          if (!(error instanceof Accounts.RequestError) || error.status !== 0) throw error
        })
        const [queued] = await store.getItem(name+':unchecked')
        if (queued.id !== send.id || queued.deferred) throw new Error('Missing unanswered send')
      } else await first.signOut()
      globalThis.beforeWrite = undefined
      if (late) {
        // Another runtime finishes the send and rotates its successor after the sign-out.
        await store.setItem(name+':rotated',[link,{at:Date.now(),from:digest('terminal'),to:'later'}])
      }
      if (${JSON.stringify(mode)} === 'sent') {
        // The queue still names the original successor, but another context has since sent its replacement.
        await store.update(name+':rotated', rows => ({result:undefined,value:[
          ...rows,{at:Date.now(),from:digest('terminal'),to:'later'},
          {at:Date.now(),from:digest('later'),id:crypto.randomUUID(),sentAt:Date.now()},
        ]}))
      }
      await save('new-0')
      const second = create()
      await second.session.get()
      for (let i = 0; i < 10; ++i) await second.session.refresh()
      const rows = await store.getItem(name+':rotated')
      const retained = rows.filter(row => row.from === digest('spent') && row.toDigest === digest('terminal') && !row.to).length
      globalThis.locked = false
      await context.session.resumeRevocations()
      const early = requests.filter(([path]) => path === '/oauth2/revoke')
      await second.signOut()
      create()
      await context.session.resumeRevocations()
      await context.session.resumeRevocations()
      const queue = await store.getItem(name+':unchecked')
      const pending = queue.map(row => [row.from === digest('later'), !!row.id])
      issuer.close()
      console.log(JSON.stringify({early,pending,retained,rows:rows.length,requests}))
    `)
      expect(result).toEqual({
        early: [],
        pending: mode === 'sent' ? [[true, true]] : [],
        requests: [
          ...Array.from({ length: 10 }, (_, index) => [
            '/oauth2/token',
            'new-' + index,
          ]),
          ['/oauth2/revoke', 'new-10'],
          ...(mode === 'sent'
            ? []
            : [
                [
                  '/oauth2/revoke',
                  mode === 'late completion' ? 'later' : 'terminal',
                ],
              ]),
        ],
        retained: 1,
        rows: { 'late completion': 10, sent: 11, unspent: 9 }[mode],
      })
    },
    20_000,
  )

  test.each(['writable', 'refused'] as const)(
    'recovers an opened successor when the process stops before revocation dispatch with journal writes %s',
    async (writes) => {
      const boot = `
      import * as Accounts from './Accounts.ts'
      import * as Session from './Session.ts'
      import * as SecureStore from 'expo-secure-store'
      import { Bytes, Hash } from 'ox'
      import { expo } from './plugins/expo.ts'
      const name = 'tempo-id:session:' + JSON.stringify(['https://id.example', 'client', 1337])
      const digest = token => Hash.sha256(Bytes.fromString(token), {as:'Hex'})
      let context
      const create = fetch => Accounts.create({
        chain:1337, clientId:'client', url:'https://id.example', fetch,
        plugins:[expo({redirectUri:'app:/return'}), {id:'observer',setup(current){context=current}}],
      })
    `
      const saved = await run(
        boot +
          `
      const accounts = create(async () => {
        // Stop before the issuer receives anything. Only the keychain crosses the process boundary.
        await new Promise(resolve => process.stdout.write(JSON.stringify(SecureStore.snapshot()), resolve))
        process.exit(0)
      })
      const store = accounts.config.store
      await store.setItem(name, {version:0, state:{session:Session.from({
        accessToken:'access',expiresAt:Date.now()+3600000,refreshToken:'original',user:{id:'user'},
      })}})
      await store.setItem(name + ':rotated', [
        {at:Date.now(),from:digest('original'),to:'successor'},
        {at:Date.now(),from:digest('other'),to:'other-terminal',deferred:digest('other-owner')},
      ])
      await accounts.session.get()
      if (${JSON.stringify(writes)} === 'refused')
        globalThis.beforeWrite = key => { if (key.endsWith('rotated__journal')) throw new Error('journal unavailable') }
      await accounts.signOut()
      throw new Error('No revocation attempted')
    `,
      )
      const result = await run(
        boot +
          `
      import { createServer } from 'node:http'
      SecureStore.restore(${JSON.stringify(saved)})
      if (${JSON.stringify(writes)} === 'refused')
        globalThis.beforeWrite = key => { if (key.endsWith('rotated__journal')) throw new Error('journal unavailable') }
      const requests = []
      const issuer = createServer(async (request, response) => {
        let body = ''
        for await (const chunk of request) body += chunk
        requests.push([request.url, new URLSearchParams(body).get('token')])
        response.writeHead(200).end()
      })
      await new Promise(resolve => issuer.listen(0, '127.0.0.1', resolve))
      const accounts = create((input, init) => fetch('http://127.0.0.1:' + issuer.address().port + new URL(input).pathname, init))
      await context.session.resumeRevocations()
      await context.session.resumeRevocations()
      console.log(JSON.stringify({empty: !await accounts.session.get(), requests}))
      issuer.close()
    `,
      )
      expect(result).toEqual({
        empty: true,
        requests: [['/oauth2/revoke', 'successor']],
      })
    },
    20_000,
  )

  test('recovers independent queued tokens while the retry queue refuses writes', async () => {
    const result = await run(`
      import * as Accounts from './Accounts.ts'
      import * as Session from './Session.ts'
      import { Bytes, Hash } from 'ox'
      import { expo } from './plugins/expo.ts'
      const name = 'tempo-id:session:' + JSON.stringify(['https://id.example', 'client', 1337])
      const journal = name + ':rotated'
      const queue = name + ':unchecked'
      const digest = token => Hash.sha256(Bytes.fromString(token), {as:'Hex'})
      const at = Date.now()
      const current = crypto.randomUUID(), earlier = crypto.randomUUID()
      const requests = []
      let context
      const accounts = Accounts.create({
        chain:1337,clientId:'client',url:'https://id.example',
        plugins:[expo({redirectUri:'app:/return'}),{id:'observer',setup(current){context=current}}],
        async fetch(input, init) {
          requests.push([new URL(input).pathname,new URLSearchParams(init.body).get('token')])
          return new Response(null,{status:200})
        },
      })
      const store = accounts.config.store
      await store.setItem(name,{version:0,state:{session:Session.from({
        accessToken:'access',expiresAt:at+3600000,refreshToken:'pending',user:{id:'user'},
      })}})
      await accounts.session.get()
      await store.setItem(journal,[
        {at,from:digest('prior'),to:'terminal',deferred:digest('previous-owner')},
        {at,from:digest('pending'),id:current,sentAt:at},
        {at,from:digest('unknown'),id:earlier,sentAt:at},
      ])
      await store.setItem(queue,[
        {at,from:digest('previous-owner'),deferred:'signedOut'},
        {at,from:digest('unknown'),to:'unknown'},
      ])
      globalThis.beforeWrite = key => { if (key.endsWith('unchecked__journal')) throw new Error('queue unavailable') }
      const outcome = await accounts.signOut().then(() => 'confirmed', error => error.message)
      await context.session.resumeRevocations()
      const before = requests.slice()
      // A failed replacement still supersedes the old token check if the journal subsequently loses the send.
      await store.update(journal, rows => ({result:undefined,value:rows.filter(row => row.from !== digest('unknown'))}))
      await context.session.resumeRevocations()
      globalThis.beforeWrite = undefined
      await context.session.resumeRevocations()
      const pending = (await store.getItem(queue)).map(row => row.id === current ? 'current' : row.id === earlier ? 'earlier' : 'unexpected').sort()
      console.log(JSON.stringify({before,outcome,pending,requests}))
    `)
    expect(result).toEqual({
      before: [['/oauth2/revoke', 'terminal']],
      outcome: 'queue unavailable',
      pending: ['current', 'earlier'],
      requests: [['/oauth2/revoke', 'terminal']],
    })
  }, 20_000)

  test('dispatches recorded sign-outs while the rotation journal refuses writes', async () => {
    const result = await run(`
      import * as Accounts from './Accounts.ts'
      import { Bytes, Hash } from 'ox'
      import { createServer } from 'node:http'
      import { expo } from './plugins/expo.ts'
      const name = 'tempo-id:session:' + JSON.stringify(['https://id.example', 'client', 1337])
      const journal = name + ':rotated', queue = name + ':unchecked'
      const digest = token => Hash.sha256(Bytes.fromString(token), {as:'Hex'})
      const requests = []
      const issuer = createServer(async (request, response) => {
        let body = ''
        for await (const chunk of request) body += chunk
        requests.push([request.url, new URLSearchParams(body).get('token')])
        response.writeHead(200).end()
      })
      await new Promise(resolve => issuer.listen(0, '127.0.0.1', resolve))
      let context
      const accounts = Accounts.create({
        chain:1337, clientId:'client', url:'https://id.example',
        fetch: (input, init) => fetch('http://127.0.0.1:' + issuer.address().port + new URL(input).pathname, init),
        plugins:[expo({redirectUri:'app:/return'}), {id:'observer',setup(current){context=current}}],
      })
      const store = accounts.config.store
      const at = Date.now()
      await context.session.exclusive(async()=>{})
      await store.setItem(journal,[
        {at,from:digest('old-a'),to:'a',deferred:'signedOut'},
        {at,from:digest('old-b'),to:'b',deferred:'signedOut'},
        {at,from:digest('old-c'),to:'c',deferred:digest('owner')},
      ])
      await store.setItem(queue,[
        {at,from:digest('owner'),deferred:'signedOut'},
        {at,from:digest('d'),to:'d'},
      ])
      globalThis.beforeWrite = key => { if (key.endsWith('rotated__journal')) throw new Error('journal unavailable') }
      await context.session.resumeRevocations()
      await context.session.resumeRevocations()
      const first = requests.slice()
      const queued = (await store.getItem(queue)).length
      globalThis.beforeWrite = undefined
      await context.session.resumeRevocations()
      await context.session.resumeRevocations()
      console.log(JSON.stringify({first, queued, requests, remaining:(await store.getItem(queue)).length}))
      issuer.close()
    `)
    const revoke = '/oauth2/revoke'
    expect(result).toEqual({
      first: [
        [revoke, 'a'],
        [revoke, 'b'],
      ],
      queued: 2,
      remaining: 0,
      requests: [
        [revoke, 'a'],
        [revoke, 'b'],
        [revoke, 'c'],
        [revoke, 'd'],
      ],
    })
  }, 20_000)

  test('reports a failed sign-out if neither the journal nor the retry queue can verify it', async () => {
    const result = await run(`
      import * as Accounts from './Accounts.ts'
      import * as Session from './Session.ts'
      import { Bytes, Hash } from 'ox'
      import { expo } from './plugins/expo.ts'
      const name = 'tempo-id:session:' + JSON.stringify(['https://id.example', 'client', 1337])
      const digest = token => Hash.sha256(Bytes.fromString(token), {as:'Hex'})
      const requests = []
      let context
      const accounts = Accounts.create({
        chain:1337,clientId:'client',url:'https://id.example',
        plugins:[expo({redirectUri:'app:/return'}),{id:'observer',setup(current){context=current}}],
        async fetch(input, init) {
          requests.push([new URL(input).pathname,new URLSearchParams(init.body).get('token')])
          return new Response(null,{status:200})
        },
      })
      const store = accounts.config.store
      await store.setItem(name,{version:0,state:{session:Session.from({
        accessToken:'access',expiresAt:Date.now()+3600000,refreshToken:'spent',user:{id:'user'},
      })}})
      await accounts.session.get()
      await store.setItem(name+':rotated',[{at:Date.now(),from:digest('spent'),to:'current'}])
      globalThis.onRead = key => { if (key.endsWith('rotated__journal')) throw new Error('journal unavailable') }
      globalThis.beforeWrite = key => { if (key.endsWith('unchecked__journal')) throw new Error('queue unavailable') }
      const outcome = await accounts.signOut().then(() => 'confirmed', error => error.message)
      const before = requests.slice()
      const empty = !(await store.getItem(name))?.state?.session
      globalThis.onRead = undefined
      globalThis.beforeWrite = undefined
      await context.session.resumeRevocations()
      await context.session.resumeRevocations()
      console.log(JSON.stringify({before,empty,outcome,requests}))
    `)
    expect(result).toEqual({
      before: [],
      empty: true,
      outcome: 'queue unavailable',
      requests: [['/oauth2/revoke', 'current']],
    })
  }, 20_000)

  test('keeps the revocation queued through dispatch and finishes it from the saved state on restart', async () => {
    const result = await run(`
      import * as Accounts from './Accounts.ts'
      import { Bytes, Hash } from 'ox'
      import { expo } from './plugins/expo.ts'
      const name = 'tempo-id:session:' + JSON.stringify(['https://id.example', 'client', 1337])
      const journal = name + ':rotated'
      const digest = token => Hash.sha256(Bytes.fromString(token), {as: 'Hex'})
      const store = expo({redirectUri:'app:/return'})[0].config().store
      const requests = []
      let context, snapshot
      const create = () => Accounts.create({
        chain:1337, clientId:'client', url:'https://id.example',
        plugins:[expo({redirectUri:'app:/return'}), {id:'observer',setup(current){context=current}}],
        async fetch(input, init) {
          snapshot ??= await store.getItem(journal)
          requests.push(new URLSearchParams(init.body).get('token'))
          return new Response(null, {status:200})
        },
      })
      await store.setItem(journal,[{at:Date.now(), from:digest('predecessor'), to:'terminal', deferred:'signedOut'}])
      create()
      await context.session.resumeRevocations()
      // Restore the durable state at dispatch, without an acknowledgement, as after a process stop.
      await store.removeItem(name + ':revoked')
      await store.setItem(journal,snapshot)
      create()
      await context.session.resumeRevocations()
      await context.session.resumeRevocations()
      console.log(JSON.stringify(requests))
    `)
    expect(result).toEqual(['terminal', 'terminal'])
  }, 20_000)

  test.each([
    'refusal',
    'unread',
    'unread-rotated',
    'expired-unread',
    'owner-write-refused',
    'sealed-link-write-refused',
    'open-link-write-refused',
    'successor-owned',
    'logout-refused',
    'logout-confirmed',
  ] as const)(
    'finishes Expo revocation after %s without sending a spent token',
    async (mode) => {
      const result = await run(`
      import * as Accounts from './Accounts.ts'
      import * as Session from './Session.ts'
      import { Bytes, Hash } from 'ox'
      import { expo } from './plugins/expo.ts'
      const mode = ${JSON.stringify(mode)}
      const name = 'tempo-id:session:' + JSON.stringify(['https://id.example', 'client', 1337])
      const journal = name + ':rotated'
      const digest = token => Hash.sha256(Bytes.fromString(token), {as:'Hex'})
      const requests = []
      let context
      const create = () => Accounts.create({
        chain:1337, clientId:'client', url:'https://id.example',
        plugins:[expo({redirectUri:'app:/return'}),{id:'observer',setup(current){context=current}}],
        async fetch(input,init) {
          const path = new URL(input).pathname
          const form = new URLSearchParams(init.body)
          requests.push([path,form.get('token') ?? form.get('refresh_token')])
          if (path === '/oauth2/token' || (path.endsWith('/logout') && mode !== 'logout-confirmed'))
            return Response.json({error:'invalid_client'}, {status:400})
          return Response.json({})
        }
      })
      const accounts = create()
      const store = accounts.config.store
      await store.setItem(name,{version:0,state:{session:Session.from({accessToken:'access',expiresAt:Date.now()+3600000,refreshToken:'original',user:{id:'old'}})}})
      if(mode === 'expired-unread') {
        const value = await store.getItem(name)
        value.state.session.accessKey = {account:'0x0000000000000000000000000000000000000002',chainId:1337,keyAuthorization:{keyId:'0x0000000000000000000000000000000000000001',expiry:1,chainId:'0x539',signature:{type:'secp256k1'}},privateKey:'0x01'}
        await store.setItem(name,value)
        globalThis.onRead = key => {if(key.endsWith('rotated__journal')) throw new Error('journal unavailable')}
      }
      await accounts.session.get()
      if(mode === 'refusal') await accounts.session.refresh().catch(() => {})
      if (mode === 'unread-rotated' || mode.startsWith('logout') || mode.endsWith('link-write-refused')) {
        await store.setItem(journal,[
          {at:Date.now(),from:digest('original'),to:'terminal'},
          ...(mode.startsWith('logout') ? [{at:Date.now(),from:digest('previous'),to:'prior-terminal',deferred:digest('original')}] : []),
        ])
      }
      if (mode === 'owner-write-refused' || mode === 'successor-owned') {
        await store.setItem(journal,[
          ...(mode === 'successor-owned' ? [{at:Date.now(),from:digest('original'),to:'terminal'}] : []),
          {at:Date.now(),from:digest('previous'),to:'prior-terminal',deferred:digest(mode === 'successor-owned' ? 'terminal' : 'original')},
          {at:Date.now(),from:digest('other'),to:'other-terminal',deferred:digest('other-owner')},
        ])
        if (mode === 'owner-write-refused')
          globalThis.beforeWrite = key => {if(key.endsWith('rotated__journal')) throw new Error('journal write refused')}
      }
      if (mode.startsWith('unread')) {
        await store.setItem(name+':unanswered',['unrelated'])
        globalThis.onRead = key => {if(key.endsWith('rotated__journal')) throw new Error('journal unavailable')}
      }
      if (mode.endsWith('link-write-refused')) {
        if (mode.startsWith('open')) await store.setItem(name + ':unanswered',['unrelated'])
        globalThis.beforeWrite = key => {if(key.endsWith('rotated__journal')) throw new Error('journal write refused')}
      }
      if (mode.startsWith('logout') || mode.startsWith('sealed')) globalThis.locked=true
      if(mode === 'expired-unread') { await context.session.load(); await context.session.exclusive(async()=>{}) }
      else await accounts.signOut({everywhere:mode.startsWith('logout')}).catch(() => {})
      const before = requests.slice()
      globalThis.beforeWrite = undefined
      if(mode.startsWith('unread') || mode === 'expired-unread') {
        globalThis.locked=true
        const queue = await store.getItem(name + ':unchecked')
        if (!queue.some(row => row.toDigest === digest('original')) || queue.some(row => row.to))
          throw new Error('Expected only the digest of the sealed token')
      }
      globalThis.locked=false
      globalThis.onRead=undefined
      create()
      await context.session.resumeRevocations()
      await context.session.resumeRevocations()
      console.log(JSON.stringify({before,after:requests.slice(before.length)}))
    `)
      const revoke = '/oauth2/revoke'
      if (mode === 'refusal')
        expect(result).toEqual({
          before: [
            ['/oauth2/token', 'original'],
            [revoke, 'original'],
          ],
          after: [],
        })
      else if (mode === 'owner-write-refused' || mode === 'successor-owned')
        expect(result).toEqual({
          before: [
            [revoke, mode === 'successor-owned' ? 'terminal' : 'original'],
          ],
          after: [[revoke, 'prior-terminal']],
        })
      else if (mode === 'open-link-write-refused') {
        expect(result.before).toHaveLength(2)
        expect(result).toEqual({
          before: expect.arrayContaining([
            [revoke, 'terminal'],
            [revoke, 'unrelated'],
          ]),
          after: [],
        })
      } else if (mode === 'sealed-link-write-refused')
        expect(result).toEqual({ before: [], after: [[revoke, 'terminal']] })
      else if (mode === 'expired-unread')
        expect(result).toEqual({ before: [], after: [[revoke, 'original']] })
      else if (mode.startsWith('unread'))
        expect(result).toEqual({
          before: [[revoke, 'unrelated']],
          after: [[revoke, mode === 'unread' ? 'original' : 'terminal']],
        })
      else
        expect(result).toEqual({
          before: [['/v1/auth/logout', null]],
          after: [
            [revoke, 'terminal'],
            [revoke, 'prior-terminal'],
          ],
        })
    },
    20_000,
  )

  test('migrates auxiliary and split entries without returning historical values on a locked first launch', async () => {
    const result = await run(`
      import * as DeviceStore from './internal/DeviceStore.ts'
      import * as SecureStore from 'expo-secure-store'
      import { secureStore } from './plugins/expo.ts'
      const store = secureStore()
      const name = 'tempo-id:session:' + JSON.stringify(['https://id.example', 'client', 1337])
      const key = DeviceStore.encode(name)
      const firstUnlock = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK }
      await SecureStore.setItemAsync(key, JSON.stringify({state:{session:{accessKey:{keyAuthorization:{keyId:'0x01'}}}}}), firstUnlock)
      await SecureStore.setItemAsync(key + '.keys', JSON.stringify({'0x01':'0x23'}))
      const unanswered = DeviceStore.encode(name + ':unanswered')
      const rotated = DeviceStore.encode(name + ':rotated')
      await SecureStore.setItemAsync(unanswered, JSON.stringify(['retry']), firstUnlock)
      await SecureStore.setItemAsync(rotated, JSON.stringify([{at:1, from:'0x'+'0'.repeat(64), to:'terminal'}]), firstUnlock)
      globalThis.locked = true
      const denied = await Promise.all([':unanswered', ':rotated'].map(suffix => store.getItem(name + suffix).then(() => false, () => true)))
      globalThis.locked = false
      const signing = (await store.getItem(name)).state.session.accessKey.privateKey
      const retry = await store.getItem(name + ':unanswered')
      const history = (await store.getItem(name + ':rotated'))[0].to
      const originals = await Promise.all([key, key+'.keys', unanswered, rotated].map(k => SecureStore.getItemAsync(k)))
      globalThis.locked = true
      const sealed = (await store.getItem(name + ':rotated'))[0]
      console.log(JSON.stringify({denied, signing, retry, history, originals, hidden: !!sealed.toDigest && !sealed.to}))
    `)
    expect(result).toEqual({
      denied: [true, true],
      signing: '0x23',
      retry: ['retry'],
      history: 'terminal',
      originals: [null, null, null, null],
      hidden: true,
    })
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

  test('moves a session entry that an earlier version wrote readable after the first unlock, at its first unlocked read', async () => {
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
        "  state: { session: Session.from({ accessKey: { chainId: 1337, keyAuthorization: { keyId: '0x01' }, privateKey: '0x02' }, accessToken: 'access-token', expiresAt: Date.now() + 3600000, refreshToken: 'refresh-token', user: { email: 'user@example.com', id: 'user_1' } }) },",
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
        'globalThis.locked = true',
        'const stored = await accounts.config.store.getItem(name).then((value) => value?.state.session.refreshToken, (error) => error.message)',
        'const locked = (await accounts.config.store.getItem(name)).state.session.accessKey.privateKey ?? null',
        'globalThis.locked = false',
        'const unlocked = (await accounts.config.store.getItem(name)).state.session.accessKey.privateKey',
        'console.log(JSON.stringify({ locked, stored, unlocked }))',
      ].join('\n'),
    )

    expect(output).toMatchInlineSnapshot(`
      {
        "locked": null,
        "stored": "refresh-token",
        "unlocked": "0x02",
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
        'const raw = await SecureStore.getItemAsync(DeviceStore.encode(name) + "__session")',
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

  test('restores signing material after an in-flight refresh commits its rotated token', async () => {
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
        'const started = Promise.withResolvers()',
        'const release = Promise.withResolvers()',
        'const requests = []',
        'const accounts = Accounts.create({',
        '  async fetch(input) {',
        '    requests.push(new URL(String(input)).pathname)',
        '    started.resolve()',
        '    await release.promise',
        "    return Response.json({access_token: 'next-access', expires_in: 7200, refresh_token: 'next-refresh', token_type: 'Bearer'})",
        '  },',
        '  chain: 1337,',
        "  clientId: 'client_1',",
        "  plugins: [expo({ redirectUri: 'com.example.app:/callback' })],",
        "  url: 'http://127.0.0.1:9',",
        '})',
        'globalThis.locked = true',
        'const locked = (await accounts.session.get())?.accessKey?.privateKey ?? null',
        'globalThis.locked = false',
        'const refresh = accounts.session.refresh()',
        'await started.promise',
        'globalThis.activate()',
        'await new Promise(resolve => setImmediate(resolve))',
        'release.resolve()',
        'await refresh',
        'for (let i = 0; i < 100 && !(await accounts.session.get())?.accessKey?.privateKey; i++) await new Promise(resolve => setTimeout(resolve, 10))',
        'const current = await accounts.session.get()',
        'console.log(JSON.stringify({locked, material: current?.accessKey?.privateKey, requests, token: current?.refreshToken}))',
      ].join('\n'),
    )

    expect(output).toEqual({
      locked: null,
      material: '0x01',
      requests: ['/oauth2/token'],
      token: 'next-refresh',
    })
  }, 20_000)

  test('removes locked signing material on sign-out without relaxing auxiliary entries', async () => {
    const output = await run(
      [
        "import { expo } from './plugins/expo.ts'",
        "import * as DeviceStore from './internal/DeviceStore.ts'",
        "import * as SecureStore from 'expo-secure-store'",
        "const name = 'tempo-id:session:' + JSON.stringify(['https://id.example', 'client_1', 1337])",
        "const store = expo({ redirectUri: 'app:/callback' })[0].config().store",
        "const key = { keyAuthorization: { keyId: '0x01' }, privateKey: '0x02' }",
        'await store.setItem(name, {state: {session: {accessKey: key}}})',
        "await store.setItem(name + ':rotated', [{at: Date.now(), from: '0x' + '1'.repeat(64), to: 'historical-token'}])",
        "await store.setItem(name + ':unanswered', ['token'])",
        'globalThis.locked = true',
        "const raw = await SecureStore.getItemAsync(DeviceStore.encode(name + ':rotated') + '__journal')",
        "const denied = [!(await store.getItem(name + ':rotated'))[0].to && !raw.includes('historical-token'), await store.getItem(name + ':unanswered').then(() => false, () => true)]",
        'const before = (await store.getItem(name)).state.session.accessKey.privateKey ?? null',
        'await store.setItem(name, {state: {}})',
        'globalThis.locked = false',
        "const material = await SecureStore.getItemAsync(DeviceStore.encode(name) + '__keys.0x01')",
        'console.log(JSON.stringify({before, denied, material, state: (await store.getItem(name)).state}))',
      ].join('\n'),
    )
    expect(output).toEqual({
      before: null,
      denied: [true, true],
      material: null,
      state: {},
    })
  }, 20_000)

  test.each(['empty', 'existing', 'legacy'] as const)(
    'recovers an interrupted signing-key installation before sign-out: %s',
    async (mode) => {
      const result = await run(`
        import * as Accounts from './Accounts.ts'
        import * as DeviceStore from './internal/DeviceStore.ts'
        import * as SecureStore from 'expo-secure-store'
        import { expo, secureStore } from './plugins/expo.ts'
        import * as Session from './Session.ts'
        const name = 'tempo-id:session:' + JSON.stringify(['https://id.example', 'client', 1337])
        const key = DeviceStore.encode(name)
        const mode = ${JSON.stringify(mode)}
        const entry = (id) => ({account: '0x0000000000000000000000000000000000000001', chainId: 1337, keyAuthorization: {keyId: id, chainId: '0x539', signature: {type: 'secp256k1'}}, privateKey: id})
        const value = (id) => ({version: 0, state: {session: {...Session.from({accessToken: 'access', expiresAt: Date.now()+3600000, refreshToken: 'refresh', user: {id: 'user'}}), accessKey: entry(id)}}})
        const store = secureStore()
        if (mode === 'existing') await store.setItem(name, value('0x01'))
        if (mode === 'legacy') await SecureStore.setItemAsync(key, JSON.stringify(value('0x02')))
        // Lose the process after installation, at the atomic publication of its new references.
        globalThis.beforeWrite = (k, v) => { if (k === key + '__session' && JSON.parse(v).state?.session?.accessKey?.keyAuthorization.keyId === '0x02') throw new Error('interrupted') }
        const failed = await (mode === 'legacy' ? store.getItem(name) : store.setItem(name, value('0x02'))).then(() => false, () => true)
        globalThis.beforeWrite = undefined
        const installed = await SecureStore.getItemAsync(key+'__keys.0x02')
        const accounts = Accounts.create({chain:1337, clientId:'client', url:'https://id.example', plugins:[expo({redirectUri:'app:/return'})], fetch:async () => new Response(null,{status:200})})
        const before = (await accounts.session.get())?.accessKey?.privateKey ?? null
        await accounts.signOut()
        const after = await Promise.all(['__keys.0x01','__keys.0x02'].map(k => SecureStore.getItemAsync(key+k)))
        console.log(JSON.stringify({failed, installed: installed !== null, before, after}))
      `)
      expect(result).toEqual({
        after: [null, null],
        before:
          mode === 'existing' ? '0x01' : mode === 'legacy' ? '0x02' : null,
        failed: true,
        installed: true,
      })
    },
    20_000,
  )

  test('holds readers until every write of an interrupted installation settles', async () => {
    const result = await run(`
      import * as DeviceStore from './internal/DeviceStore.ts'
      import * as SecureStore from 'expo-secure-store'
      import { secureStore } from './plugins/expo.ts'
      const name = 'tempo-id:session:' + JSON.stringify(['https://id.example', 'client', 1337])
      const key = DeviceStore.encode(name)
      const value = ids => ({state:{session:{accessKeys:ids.map(id => ({keyAuthorization:{keyId:id}, privateKey:id}))}}})
      await secureStore().setItem(name, value(['0x01']))
      const started = Promise.withResolvers()
      const release = Promise.withResolvers()
      globalThis.beforeWrite = async k => {
        if (k === key + '__keys.0x02') throw new Error('interrupted')
        if (k === key + '__keys.0x03') { started.resolve(); await release.promise }
      }
      const failed = secureStore().setItem(name, value(['0x02','0x03'])).then(() => false, () => true)
      await started.promise
      const reads = []
      globalThis.onRead = k => reads.push(k)
      const reader = secureStore().getItem(name)
      await new Promise(resolve => setImmediate(resolve))
      const during = reads.length
      release.resolve()
      const remaining = (await reader).state.session.accessKeys.map(entry => entry.privateKey)
      const after = await Promise.all(['0x02','0x03'].map(id => SecureStore.getItemAsync(key+'__keys.'+id)))
      console.log(JSON.stringify({after, during, failed: await failed, remaining}))
    `)
    expect(result).toMatchInlineSnapshot(`
      {
        "after": [
          null,
          null,
        ],
        "during": 0,
        "failed": true,
        "remaining": [
          "0x01",
        ],
      }
    `)
  }, 20_000)

  test('reads only the primary for access keys supplied by the app', async () => {
    const result = await run(`
      import { secureStore } from './plugins/expo.ts'
      import * as DeviceStore from './internal/DeviceStore.ts'
      const name = 'tempo-id:session:' + JSON.stringify(['https://id.example', 'client', 1337])
      await secureStore().setItem(name, {state:{session:{accessKey:{keyAuthorization:{keyId:'0x01'}}}}})
      const reads = []
      globalThis.onRead = key => reads.push(key === DeviceStore.encode(name) + '__session' ? 'primary' : 'other')
      await secureStore().getItem(name)
      console.log(JSON.stringify(reads))
    `)
    expect(result).toMatchInlineSnapshot(`
      [
        "primary",
      ]
    `)
  }, 20_000)

  test('keeps other omitted keys when adding a new key or revoking a locked key', async () => {
    const output = await run(
      [
        "import { expo } from './plugins/expo.ts'",
        "const name = 'tempo-id:session:' + JSON.stringify(['https://id.example', 'client_1', 1337])",
        "const store = expo({ redirectUri: 'app:/callback' })[0].config().store",
        'const key = id => ({ keyAuthorization: { keyId: id }, privateKey: id })',
        "await store.setItem(name, {state: {session: {accessKeys: [key('0x01'), key('0x02')]}}})",
        'globalThis.locked = true',
        'const value = await store.getItem(name)',
        'const [first, second] = value.state.session.accessKeys',
        'const { deviceKey, ...revoked } = first',
        'globalThis.locked = false',
        "await store.setItem(name, {state: {session: {accessKeys: [revoked, second, key('0x03')]}}})",
        'console.log(JSON.stringify((await store.getItem(name)).state.session.accessKeys.map(entry => entry.privateKey ?? null)))',
      ].join('\n'),
    )
    expect(output).toEqual([null, '0x02', '0x03'])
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
        "await SecureStore.setItemAsync(DeviceStore.encode(name) + '__keys.' + keyId, '{\"0x01\": \"0xsecret')",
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
