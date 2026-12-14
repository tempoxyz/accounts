/**
 * Runs `backend` with a store, without a server: a returning user's session whose access key
 * expired, as `backend.get` restores it, the refusal of a malformed funding hint before
 * `backend.start` leaves for Tempo ID, and `backend.start` without a redirect URI.
 * @module
 */
import { PGlite } from '@electric-sql/pglite'
import * as Esbuild from 'esbuild'
import {
  calculateJwkThumbprint,
  EmbeddedJWK,
  jwtVerify,
  UnsecuredJWT,
} from 'jose'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import * as Http from 'node:http'
import type { AddressInfo } from 'node:net'
import { Address, Base64, Secp256k1 } from 'ox'
import { KeyAuthorization } from 'ox/tempo'
import { describe, expect, onTestFinished, test } from 'vite-plus/test'
import * as Accounts from '../Accounts.js'
import * as BackendSessions from '../internal/BackendSessions.js'
import * as Dpop from '../internal/Dpop.js'
import * as TempoAccount from '../internal/TempoAccount.js'
import * as Session from '../Session.js'
import * as Store from '../Store.js'
import { backend } from './backend.js'

/** The redirect URI of each sign-in that a test starts. */
const redirectUri = 'https://app.example.com/callback'

describe('backend', () => {
  test('keeps the session another instance saves while a read expires the old session', async () => {
    const store = Store.memory()
    const a = instance({ store })
    const b = instance({ store })
    const { id } = await a.backend.save({
      session: session({ expiresAt: Date.now(), expiry: 3600 }),
    })

    await Promise.all([
      a.backend.get({ id }),
      b.backend.save({ id, session: session({ expiry: 3600 }) }),
    ])

    expect((await a.backend.get({ id }))?.method).toMatchInlineSnapshot(
      '"tempo-id"',
    )
  })

  test('keeps a fresh save between the refresh read and the expiry of its access key', async () => {
    const base = Store.memory()
    const peer = instance({ store: base })
    const id = 'existing_session'
    const store = Store.from({
      ...base,
      async update(key, fn) {
        await peer.backend.save({ id, session: session({ expiry: 3600 }) })
        return base.update!(key, fn)
      },
    })
    const accounts = instance({ store })
    await accounts.backend.save({
      id,
      session: session({ expiry: -60, refreshToken: 'refresh-token' }),
    })

    const read = await accounts.backend.get({ id })
    const saved = await peer.backend.get({ id })

    expect(read?.method).toBe('tempo-id')
    expect(saved?.method).toBe('tempo-id')
  })

  test('stops refresh when the read and the conditional deletion keep finding different expired access keys', async () => {
    const primary = Store.memory()
    const replica = Store.memory()
    const id = 'existing_session'
    let comparisons = 0
    const accounts = instance({
      store: Store.from({
        ...replica,
        update(key, fn) {
          if (++comparisons > 3) throw new Error('Unexpected extra comparison.')
          return primary.update!(key, fn)
        },
      }),
    })
    await Promise.all([
      instance({ store: primary }).backend.save({
        id,
        session: session({ expiry: -60, refreshToken: 'primary-token' }),
      }),
      accounts.backend.save({
        id,
        session: session({ expiry: -60, refreshToken: 'replica-token' }),
      }),
    ])

    await expect(
      accounts.backend.get({ id }),
    ).rejects.toThrowErrorMatchingInlineSnapshot(
      `[Error: Session expiry could not confirm the stored session.]`,
    )
    expect(comparisons).toMatchInlineSnapshot(`3`)
    expect(await primary.getItem(`tempo-id:session:${id}`)).toBeDefined()

    await accounts.backend.save({ id, session: session({ expiry: 3600 }) })
    expect((await accounts.backend.get({ id }))?.method).toMatchInlineSnapshot(
      `"tempo-id"`,
    )
  })

  test('returns undefined for a session whose access key expired, and deletes it', async () => {
    const store = Store.memory()
    const accounts = instance({ store })
    const { id } = await accounts.backend.save({
      session: session({ expiry: -60 }),
    })

    const restored = await accounts.backend.get({ id })

    expect(restored).toMatchInlineSnapshot(`undefined`)
    expect(await store.getItem(`tempo-id:session:${id}`)).toMatchInlineSnapshot(
      `undefined`,
    )
  })

  test('rejects a session grant with invalid_target and status 0, before any request, for an instance with resource', async () => {
    const accounts = Accounts.create({
      clientId: 'https://app.example.com',
      clientSecret: 'secret',
      plugins: [backend({ store: Store.memory() })],
      resource: 'https://api.example.com',
      url: 'http://127.0.0.1:9',
    })

    // Nothing listens at the URL, so a request would reject with a network error instead.
    const error = await accounts.backend
      .exchange({ grant: 'grant' })
      .then(() => undefined)
      .catch((error: Accounts.RequestError) => error)

    expect({
      reason: error?.reason,
      status: error?.status,
    }).toMatchInlineSnapshot(`
      {
        "reason": "invalid_target",
        "status": 0,
      }
    `)
  })

  test('returns a session whose access key holds', async () => {
    const accounts = instance({ store: Store.memory() })
    const { id } = await accounts.backend.save({
      session: session({ expiry: 60 }),
    })

    const restored = await accounts.backend.get({ id })

    expect(
      restored?.method === 'tempo-id' && Session.expired(restored),
    ).toMatchInlineSnapshot(`false`)
  })

  test('serves a session without a refresh token in the last 30 seconds of its access token, without the refresh lock', async () => {
    const memory = Store.memory()
    const calls: string[] = []
    const store = Store.from({
      getItem: (key) => {
        calls.push(`getItem ${key.split(':')[1]}`)
        return memory.getItem(key)
      },
      lock: (key, fn) => {
        calls.push(`lock ${key.split(':')[1]}`)
        return memory.lock!(key, fn)
      },
      removeItem: (key) => memory.removeItem(key),
      setItem: (key, value, options) => memory.setItem(key, value, options),
    })
    const accounts = instance({ store })
    const { id } = await accounts.backend.save({
      session: session({ expiresAt: Date.now() + 10_000, expiry: 60 }),
    })
    calls.length = 0

    const restored = await accounts.backend.get({ id })

    expect(restored?.id === id).toMatchInlineSnapshot(`true`)
    expect(calls).toMatchInlineSnapshot(`
      [
        "getItem session",
      ]
    `)
  })

  test("stores the session of an email sign-in, whose `accounts` hold the user's Tempo Accounts, without them", async () => {
    const store = Store.memory()
    const accounts = instance({ store })
    const signedIn = session({ expiry: 60 })
    const account = TempoAccount.deserialize({
      address: signedIn.accessKey!.account,
      keys: [],
      owner: 'webAuthn',
      realm: { id: 'default', name: 'Tempo' },
    })

    // `email.signIn` returns the session with every Tempo Account of the user, each of which signs.
    const result = { ...signedIn, account, accounts: [account] }

    const { id } = await accounts.backend.save({ session: result })
    const restored = await accounts.backend.get({ id })

    expect({
      account:
        restored?.method === 'tempo-id' &&
        restored.account?.address === account.address,
      accounts: 'accounts' in (restored ?? {}),
    }).toMatchInlineSnapshot(`
      {
        "account": true,
        "accounts": false,
      }
    `)
  })

  test('returns the access keys of a session that an earlier release stored as `key` and `keys`', async () => {
    const store = Store.memory()
    const accounts = instance({ store })
    const saved = session({ expiry: 60 })
    const { id } = await accounts.backend.save({
      session: {
        ...saved,
        accessKeys: [{ ...saved.accessKey!, chainId: 4217 }],
      },
    })
    const { accessKey, accessKeys, ...stored } = (await store.getItem(
      `tempo-id:session:${id}`,
    )) as Session.Any
    await store.setItem(`tempo-id:session:${id}`, {
      ...stored,
      key: accessKey,
      keys: accessKeys,
    })

    const restored = await accounts.backend.get({ id })

    expect({
      accessKey: restored?.method === 'tempo-id' && restored.accessKey?.chainId,
      accessKeys:
        restored?.method === 'tempo-id' &&
        restored.accessKeys?.map((entry) => entry.chainId),
      key: 'key' in (restored ?? {}),
      keys: 'keys' in (restored ?? {}),
    }).toMatchInlineSnapshot(`
      {
        "accessKey": 42431,
        "accessKeys": [
          4217,
        ],
        "key": false,
        "keys": false,
      }
    `)
  })

  test("stores the session until a day after its access key's expiry, so an abandoned session keeps no access key or refresh token", async () => {
    const memory = Store.memory()
    const writes: { expiresAt: number | undefined; value: unknown }[] = []
    const store = Store.from({
      ...memory,
      setItem: (key, value, options) => {
        if (key.startsWith('tempo-id:session:'))
          writes.push({ expiresAt: options?.expiresAt, value })
        return memory.setItem(key, value, options)
      },
    })
    const accounts = instance({ store })

    await accounts.backend.save({
      session: session({ expiry: 60, refreshToken: 'refresh-token' }),
    })
    const write = writes[0]!
    const { expiry } = KeyAuthorization.fromRpc(
      (write.value as Session.Any).accessKey!.keyAuthorization,
    )

    expect((write.expiresAt ?? 0) - expiry! * 1000).toMatchInlineSnapshot(
      `86400000`,
    )
  })

  test("returns the session's sid from save, which a logout token names as sessionId", async () => {
    const accounts = instance({ store: Store.memory() })
    const part = (value: unknown) =>
      Base64.fromString(JSON.stringify(value), { pad: false, url: true })
    const idToken = [
      part({ alg: 'RS256' }),
      part({ sid: 'sid_1' }),
      'signature',
    ].join('.')

    const saved = await accounts.backend.save({
      session: { ...session({ expiry: 60 }), idToken },
    })

    expect(saved).toMatchInlineSnapshot(
      { id: expect.any(String) },
      `
      {
        "id": Any<String>,
        "sid": "sid_1",
      }
    `,
    )
  })

  test("indexes each saved session by its sid until the longest one expires, so a logout token's sid finds both", async () => {
    const store = Store.memory()
    const accounts = instance({ store })
    const part = (value: unknown) =>
      Base64.fromString(JSON.stringify(value), { pad: false, url: true })
    const idToken = [
      part({ alg: 'RS256' }),
      part({ sid: 'sid_1' }),
      'signature',
    ].join('.')

    const first = await accounts.backend.save({
      session: { ...session({ expiry: 60 }), idToken },
    })
    const second = await accounts.backend.save({
      session: { ...session({ expiry: 120 }), idToken },
    })
    const index = (await store.getItem('tempo-id:sid:sid_1')) as {
      entries: { id: string }[]
    }

    expect(index.entries.map((entry) => entry.id)).toEqual([
      first.id,
      second.id,
    ])
  })

  test('removes an ended session from the index of its sid, and the index with its last session', async () => {
    const store = Store.memory()
    const accounts = instance({ store })
    const part = (value: unknown) =>
      Base64.fromString(JSON.stringify(value), { pad: false, url: true })
    const idToken = [
      part({ alg: 'RS256' }),
      part({ sid: 'sid_1' }),
      'signature',
    ].join('.')
    const first = await accounts.backend.save({
      session: { ...session({ expiry: 60 }), idToken },
    })
    const second = await accounts.backend.save({
      session: { ...session({ expiry: 60 }), idToken },
    })

    await accounts.backend.end({ id: first.id, revoke: false })
    const index = (await store.getItem('tempo-id:sid:sid_1')) as {
      entries: { id: string }[]
    }
    await accounts.backend.end({ id: second.id, revoke: false })
    const removed = await store.getItem('tempo-id:sid:sid_1')

    expect({
      index: index.entries.map((entry) => entry.id === second.id),
      removed,
    }).toMatchInlineSnapshot(`
      {
        "index": [
          true,
        ],
        "removed": undefined,
      }
    `)
  })

  test('keeps an ended session in the index of its sid when its deletion fails, so a logout token still finds it', async () => {
    // The database refuses to delete a session while the refusal is on, and writes the index of its `sid`.
    const database = new PGlite()
    await database.exec(
      "create table tempo_id_store (key text primary key, value text not null, expires_at bigint); create table refusal (on_ boolean not null); insert into refusal values (false); create function refuse() returns trigger language plpgsql as $$ begin if (select on_ from refusal) then raise exception 'refused'; end if; return old; end $$; create trigger refuse before delete on tempo_id_store for each row when (old.key like 'tempo-id:session:%') execute function refuse();",
    )
    const store = Store.postgres({
      query: (text, values) => database.query(text, [...values]),
    })
    const sessions = BackendSessions.create(
      Accounts.from({ clientId: 'https://app.example.com' }),
      { store },
    )
    const part = (value: unknown) =>
      Base64.fromString(JSON.stringify(value), { pad: false, url: true })
    const idToken = [
      part({ alg: 'RS256' }),
      part({ sid: 'sid_1' }),
      'signature',
    ].join('.')
    const { id } = await sessions.save({
      session: { ...session({ expiry: 60 }), idToken },
    })
    await sessions.link({ id, sid: 'sid_1' })

    await database.exec('update refusal set on_ = true')
    const failed = await sessions.end({ id, revoke: false }).then(
      () => false,
      () => true,
    )
    await database.exec('update refusal set on_ = false')
    // A logout token closes the index of its `sid` after every update in progress, and ends each session it names.
    const entries = await sessions.close({ sid: 'sid_1' })
    for (const entry of entries)
      await sessions.end({ id: entry.id, revoke: false, sid: 'sid_1' })

    expect({
      ended: await sessions.get({ id }),
      failed,
      found: entries.map((entry) => entry.id).includes(id),
    }).toMatchInlineSnapshot(`
      {
        "ended": undefined,
        "failed": true,
        "found": true,
      }
    `)
  })

  test('resolves an end whose write of the index fails after the session is gone, and a logout token still finds its entry', async () => {
    // The database refuses every write of the index of a `sid` while the refusal is on.
    const database = new PGlite()
    await database.exec(
      "create table tempo_id_store (key text primary key, value text not null, expires_at bigint); create table refusal (on_ boolean not null); insert into refusal values (false); create function refuse() returns trigger language plpgsql as $$ begin if (select on_ from refusal) and (case when tg_op = 'DELETE' then old.key else new.key end) like 'tempo-id:sid:%' then raise exception 'refused'; end if; if tg_op = 'DELETE' then return old; end if; return new; end $$; create trigger refuse before insert or update or delete on tempo_id_store for each row execute function refuse();",
    )
    const store = Store.postgres({
      query: (text, values) => database.query(text, [...values]),
    })
    const sessions = BackendSessions.create(
      Accounts.from({ clientId: 'https://app.example.com' }),
      { store },
    )
    const part = (value: unknown) =>
      Base64.fromString(JSON.stringify(value), { pad: false, url: true })
    const idToken = [
      part({ alg: 'RS256' }),
      part({ sid: 'sid_1' }),
      'signature',
    ].join('.')
    const { id } = await sessions.save({
      session: { ...session({ expiry: 60 }), idToken },
    })
    await sessions.link({ id, sid: 'sid_1' })

    await database.exec('update refusal set on_ = true')
    const failed = await sessions.end({ id, revoke: false }).then(
      () => false,
      () => true,
    )
    await database.exec('update refusal set on_ = false')
    const entries = await sessions.close({ sid: 'sid_1' })

    expect({
      ended: await sessions.get({ id }),
      failed,
      found: entries.map((entry) => entry.id).includes(id),
    }).toMatchInlineSnapshot(`
      {
        "ended": undefined,
        "failed": false,
        "found": true,
      }
    `)
  })

  test.each(['lock', 'update'] as const)(
    'keeps the entry of a session that another instance saves and links under the ID of an ended session of its sid, with tokens of the same second, on a store with %s',
    async (kind) => {
      const base =
        kind === 'lock'
          ? Store.memory()
          : await (async () => {
              const database = new PGlite()
              await database.exec(
                'create table tempo_id_store (key text primary key, value text not null, expires_at bigint)',
              )
              return Store.postgres({
                query: (text, values) => database.query(text, [...values]),
              })
            })()
      const config = Accounts.from({ clientId: 'https://app.example.com' })
      const other = BackendSessions.create(config, { store: base })
      const part = (value: unknown) =>
        Base64.fromString(JSON.stringify(value), { pad: false, url: true })
      const idToken = [
        part({ alg: 'RS256' }),
        part({ sid: 'sid_1' }),
        'signature',
      ].join('.')
      // Both sessions hold tokens that Tempo ID issued in the same second.
      const accessToken = [
        part({ alg: 'RS256' }),
        part({ iat: Math.floor(Date.now() / 1000) }),
        'signature',
      ].join('.')
      const id = 'session_1'
      const replaced: Promise<unknown>[] = []
      // Another instance on the store saves and links a session under the ID once the end deletes the
      // ended one, before the end writes the index.
      const store = Store.from({
        ...base,
        async removeItem(key) {
          await base.removeItem(key)
          if (key !== `tempo-id:session:${id}` || replaced.length > 0) return
          const replacement = {
            ...session({ expiry: 60 }),
            accessToken,
            idToken,
          }
          replaced.push(
            other.save({ id, session: replacement }).then(() =>
              other.link({
                expiresAt: BackendSessions.expiresAt(replacement),
                id,
                issuedAt: BackendSessions.issuedAt(accessToken),
                sid: 'sid_1',
              }),
            ),
          )
          await replaced[0]
        },
      })
      const sessions = BackendSessions.create(config, { store })
      await sessions.save({
        id,
        session: { ...session({ expiry: 60 }), accessToken, idToken },
      })
      await sessions.link({
        id,
        issuedAt: BackendSessions.issuedAt(accessToken),
        sid: 'sid_1',
      })

      await sessions.end({ id, revoke: false })
      const entries = await sessions.close({ sid: 'sid_1' })

      expect({
        found: entries.map((entry) => entry.id).includes(id),
        kept: (await sessions.get({ id }))?.id === id,
        replaced: replaced.length,
      }).toMatchInlineSnapshot(`
      {
        "found": true,
        "kept": true,
        "replaced": 1,
      }
    `)
    },
  )

  test.each(['lock', 'update'] as const)(
    'keeps the replacement entry in the index without a gap, so a logout token right after the end still finds it, on a store with %s',
    async (kind) => {
      const base =
        kind === 'lock'
          ? Store.memory()
          : await (async () => {
              const database = new PGlite()
              onTestFinished(() => database.close())
              await database.exec(
                'create table tempo_id_store (key text primary key, value text not null, expires_at bigint)',
              )
              return Store.postgres({
                query: (text, values) => database.query(text, [...values]),
              })
            })()
      const config = Accounts.from({ clientId: 'https://app.example.com' })
      const other = BackendSessions.create(config, { store: base })
      const third = BackendSessions.create(config, { store: base })
      const part = (value: unknown) =>
        Base64.fromString(JSON.stringify(value), { pad: false, url: true })
      const idToken = [
        part({ alg: 'RS256' }),
        part({ sid: 'sid_1' }),
        'signature',
      ].join('.')
      // Both sessions hold tokens that Tempo ID issued in the same second.
      const accessToken = [
        part({ alg: 'RS256' }),
        part({ iat: Math.floor(Date.now() / 1000) }),
        'signature',
      ].join('.')
      const id = 'session_1'
      const closes: (readonly BackendSessions.Entry[])[] = []
      let replaced = false
      // Another instance saves and links a session under the ID once the end deletes the ended one.
      // A third instance closes the index at a logout token right after the end's index write.
      const store = Store.from({
        ...base,
        async removeItem(key) {
          await base.removeItem(key)
          if (key !== `tempo-id:session:${id}` || replaced) return
          replaced = true
          const replacement = {
            ...session({ expiry: 60 }),
            accessToken,
            idToken,
          }
          await other.save({ id, session: replacement })
          await other.link({
            expiresAt: BackendSessions.expiresAt(replacement),
            id,
            issuedAt: BackendSessions.issuedAt(accessToken),
            sid: 'sid_1',
          })
        },
        ...(base.update
          ? {
              async update(key, fn) {
                const result = await base.update!(key, fn)
                if (
                  key === 'tempo-id:sid:sid_1' &&
                  replaced &&
                  closes.length === 0
                )
                  closes.push(await third.close({ sid: 'sid_1' }))
                return result
              },
            }
          : {
              async lock(key, fn) {
                const result = await base.lock!(key, fn)
                if (
                  key === 'tempo-id:sid:sid_1' &&
                  replaced &&
                  closes.length === 0
                )
                  closes.push(await third.close({ sid: 'sid_1' }))
                return result
              },
            }),
      })
      const sessions = BackendSessions.create(config, { store })
      await sessions.save({
        id,
        session: { ...session({ expiry: 60 }), accessToken, idToken },
      })
      await sessions.link({
        id,
        issuedAt: BackendSessions.issuedAt(accessToken),
        sid: 'sid_1',
      })

      await sessions.end({ id, revoke: false })
      if (closes.length === 0) closes.push(await third.close({ sid: 'sid_1' }))
      for (const entry of closes[0]!)
        await third.end({ id: entry.id, revoke: false, sid: 'sid_1' })

      expect({
        ended: await sessions.get({ id }),
        found: closes[0]?.some((entry) => entry.id === id),
      }).toMatchInlineSnapshot(`
        {
          "ended": undefined,
          "found": true,
        }
      `)
    },
  )

  test('keeps a same-ID replacement in the sid index when the end fails to write the index, so a later logout token still ends it', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    await database.exec(
      "create table tempo_id_store (key text primary key, value text not null, expires_at bigint); create table refusal (on_ boolean not null); insert into refusal values (false); create function refuse() returns trigger language plpgsql as $$ begin if (select on_ from refusal) and (case when tg_op = 'DELETE' then old.key else new.key end) like 'tempo-id:sid:%' then raise exception 'refused'; end if; if tg_op = 'DELETE' then return old; end if; return new; end $$; create trigger refuse before insert or update or delete on tempo_id_store for each row execute function refuse();",
    )
    const base = Store.postgres({
      query: (text, values) => database.query(text, [...values]),
    })
    const config = Accounts.from({ clientId: 'https://app.example.com' })
    const other = BackendSessions.create(config, { store: base })
    const part = (value: unknown) =>
      Base64.fromString(JSON.stringify(value), { pad: false, url: true })
    const idToken = [
      part({ alg: 'RS256' }),
      part({ sid: 'sid_1' }),
      'signature',
    ].join('.')
    const accessToken = [
      part({ alg: 'RS256' }),
      part({ iat: Math.floor(Date.now() / 1000) }),
      'signature',
    ].join('.')
    const id = 'session_1'
    let replaced = false
    // Another instance saves and links a replacement once the end deletes the ended session, and
    // the database then refuses the end's index write.
    const store = Store.from({
      ...base,
      async removeItem(key) {
        await base.removeItem(key)
        if (key !== `tempo-id:session:${id}` || replaced) return
        replaced = true
        const replacement = {
          ...session({ expiry: 60 }),
          accessToken,
          idToken,
        }
        await other.save({ id, session: replacement })
        await other.link({
          expiresAt: BackendSessions.expiresAt(replacement),
          id,
          issuedAt: BackendSessions.issuedAt(accessToken),
          sid: 'sid_1',
        })
        await database.exec('update refusal set on_ = true')
      },
    })
    const sessions = BackendSessions.create(config, { store })
    await sessions.save({
      id,
      session: { ...session({ expiry: 60 }), accessToken, idToken },
    })
    await sessions.link({
      id,
      issuedAt: BackendSessions.issuedAt(accessToken),
      sid: 'sid_1',
    })

    await sessions.end({ id, revoke: false })
    await database.exec('update refusal set on_ = false')
    const entries = await other.close({ sid: 'sid_1' })
    for (const entry of entries)
      await other.end({ id: entry.id, revoke: false, sid: 'sid_1' })

    expect({
      ended: await sessions.get({ id }),
      found: entries.some((entry) => entry.id === id),
    }).toMatchInlineSnapshot(`
      {
        "ended": undefined,
        "found": true,
      }
    `)
  })

  test('keeps a different-sid session written under the same ID on a lock-only store when logout closes the old sid during the end', async () => {
    const base = Store.memory()
    const config = Accounts.from({ clientId: 'https://app.example.com' })
    const other = BackendSessions.create(config, { store: base })
    const third = BackendSessions.create(config, { store: base })
    const part = (value: unknown) =>
      Base64.fromString(JSON.stringify(value), { pad: false, url: true })
    const idToken1 = [
      part({ alg: 'RS256' }),
      part({ sid: 'sid_1' }),
      'signature',
    ].join('.')
    const idToken2 = [
      part({ alg: 'RS256' }),
      part({ sid: 'sid_2' }),
      'signature',
    ].join('.')
    const accessToken = [
      part({ alg: 'RS256' }),
      part({ iat: Math.floor(Date.now() / 1000) }),
      'signature',
    ].join('.')
    const otherAccessToken = [
      part({ alg: 'RS256' }),
      part({ iat: Math.floor(Date.now() / 1000) }),
      'other',
    ].join('.')
    const id = 'session_1'
    let interleaved = false
    let sessionRemovals = 0
    // After the end deletes the ended session, logout closes `sid_1`, a second instance saves a
    // `sid_1` session, and a third instance overwrites the ID with a `sid_2` session before the
    // end updates the index.
    const store = Store.from({
      ...base,
      async removeItem(key) {
        if (key === `tempo-id:session:${id}`) sessionRemovals += 1
        await base.removeItem(key)
        if (key !== `tempo-id:session:${id}` || interleaved) return
        interleaved = true
        await third.close({ sid: 'sid_1' })
        await other.save({
          id,
          session: {
            ...session({ expiry: 60 }),
            accessToken,
            idToken: idToken1,
          },
        })
        await other.link({
          id,
          issuedAt: BackendSessions.issuedAt(accessToken),
          sid: 'sid_1',
        })
        await other.save({
          id,
          session: {
            ...session({ expiry: 60 }),
            accessToken: otherAccessToken,
            idToken: idToken2,
          },
        })
      },
    })
    const sessions = BackendSessions.create(config, { store })
    await sessions.save({
      id,
      session: { ...session({ expiry: 60 }), accessToken, idToken: idToken1 },
    })
    await sessions.link({
      id,
      issuedAt: BackendSessions.issuedAt(accessToken),
      sid: 'sid_1',
    })

    await sessions.end({ id, revoke: false })
    const kept = await sessions.get({ id })

    expect({
      interleaved,
      kept:
        !!kept &&
        kept.method === 'tempo-id' &&
        kept.sid === 'sid_2' &&
        kept.accessToken === otherAccessToken,
      sessionRemovals,
    }).toMatchInlineSnapshot(`
      {
        "interleaved": true,
        "kept": true,
        "sessionRemovals": 1,
      }
    `)
  })

  test('keeps an untagged replacement entry that an earlier release writes under the ID after the end deletes the ended session', async () => {
    const base = Store.memory()
    const config = Accounts.from({ clientId: 'https://app.example.com' })
    const other = BackendSessions.create(config, { store: base })
    const part = (value: unknown) =>
      Base64.fromString(JSON.stringify(value), { pad: false, url: true })
    const idToken = [
      part({ alg: 'RS256' }),
      part({ sid: 'sid_1' }),
      'signature',
    ].join('.')
    const accessToken = [
      part({ alg: 'RS256' }),
      part({ iat: Math.floor(Date.now() / 1000) }),
      'signature',
    ].join('.')
    const id = 'session_1'
    let replaced = false
    const store = Store.from({
      ...base,
      async removeItem(key) {
        await base.removeItem(key)
        if (key !== `tempo-id:session:${id}` || replaced) return
        replaced = true
        const replacement = {
          ...session({ expiry: 60 }),
          accessToken,
          idToken,
        }
        await other.save({ id, session: replacement })
        // An earlier release writes no `tag` on its entry.
        await base.setItem('tempo-id:sid:sid_1', {
          entries: [
            {
              expiresAt: BackendSessions.expiresAt(replacement),
              id,
              issuedAt: BackendSessions.issuedAt(accessToken),
            },
          ],
        })
      },
    })
    const sessions = BackendSessions.create(config, { store })
    await sessions.save({
      id,
      session: { ...session({ expiry: 60 }), accessToken, idToken },
    })
    await sessions.link({
      id,
      issuedAt: BackendSessions.issuedAt(accessToken),
      sid: 'sid_1',
    })

    await sessions.end({ id, revoke: false })
    const entries = await sessions.close({ sid: 'sid_1' })

    expect({
      found: entries.some((entry) => entry.id === id),
      kept: (await sessions.get({ id }))?.id === id,
    }).toMatchInlineSnapshot(`
      {
        "found": true,
        "kept": true,
      }
    `)
  })

  test('writes no index at an end on a store without lock or update, so a link of another instance at the same time stays, and the entry stays for a logout token', async () => {
    const memory = Store.memory()
    const writes: string[] = []
    const store = Store.from({
      getItem: (key) => memory.getItem(key),
      removeItem: (key) => {
        if (key.startsWith('tempo-id:sid:')) writes.push(`removeItem ${key}`)
        return memory.removeItem(key)
      },
      setItem: (key, value, options) => {
        if (key.startsWith('tempo-id:sid:')) writes.push(`setItem ${key}`)
        return memory.setItem(key, value, options)
      },
    })
    const accounts = instance({ store })
    const part = (value: unknown) =>
      Base64.fromString(JSON.stringify(value), { pad: false, url: true })
    const idToken = [
      part({ alg: 'RS256' }),
      part({ sid: 'sid_1' }),
      'signature',
    ].join('.')
    const { id } = await accounts.backend.save({
      session: { ...session({ expiry: 60 }), idToken },
    })
    writes.length = 0

    await accounts.backend.end({ id, revoke: false })
    const index = (await memory.getItem('tempo-id:sid:sid_1')) as {
      entries: { id: string }[]
    }

    expect({
      ended: await accounts.backend.get({ id }),
      entries: index.entries.map((entry) => entry.id === id),
      writes,
    }).toMatchInlineSnapshot(`
      {
        "ended": undefined,
        "entries": [
          true,
        ],
        "writes": [],
      }
    `)
  })

  test("returns the disconnection's remaining access keys when the write of the index fails after the session is gone", async () => {
    const requests: string[] = []
    const server = Http.createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`)
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({
          remaining: [
            {
              address: '0x0000000000000000000000000000000000000002',
              reason: 'webauthn_required',
            },
          ],
        }),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    )
    const { port } = server.address() as AddressInfo
    // The database refuses each write of the index of a `sid` while the refusal is on.
    const database = new PGlite()
    onTestFinished(() => database.close())
    await database.exec(
      "create table tempo_id_store (key text primary key, value text not null, expires_at bigint); create table refusal (on_ boolean not null); insert into refusal values (false); create function refuse() returns trigger language plpgsql as $$ begin if (select on_ from refusal) and (case when tg_op = 'DELETE' then old.key else new.key end) like 'tempo-id:sid:%' then raise exception 'refused'; end if; if tg_op = 'DELETE' then return old; end if; return new; end $$; create trigger refuse before insert or update or delete on tempo_id_store for each row execute function refuse();",
    )
    const store = Store.postgres({
      query: (text, values) => database.query(text, [...values]),
    })
    const accounts = Accounts.create({
      clientId: 'https://app.example.com',
      plugins: [backend({ store })],
      url: `http://127.0.0.1:${port}`,
    })
    const part = (value: unknown) =>
      Base64.fromString(JSON.stringify(value), { pad: false, url: true })
    const idToken = [
      part({ alg: 'RS256' }),
      part({ sid: 'sid_1' }),
      'signature',
    ].join('.')
    const { id } = await accounts.backend.save({
      session: { ...session({ expiry: 60 }), idToken },
    })
    await database.exec('update refusal set on_ = true')

    const report = await accounts.backend.disconnect({ id })
    const index = (await store.getItem('tempo-id:sid:sid_1')) as {
      entries: { id: string }[]
    }

    expect({
      ended: await accounts.backend.get({ id }),
      entries: index.entries.map((entry) => entry.id === id),
      report,
      requests,
    }).toMatchInlineSnapshot(`
      {
        "ended": undefined,
        "entries": [
          true,
        ],
        "report": {
          "remaining": [
            {
              "address": "0x0000000000000000000000000000000000000002",
              "reason": "webauthn_required",
            },
          ],
        },
        "requests": [
          "POST /v1/connection/disconnect",
        ],
      }
    `)
  })

  test('ends a session with sid only while the session names that sid, so a session that replaced it under its ID stays', async () => {
    const accounts = instance({ store: Store.memory() })
    const part = (value: unknown) =>
      Base64.fromString(JSON.stringify(value), { pad: false, url: true })
    const idToken = [
      part({ alg: 'RS256' }),
      part({ sid: 'sid_2' }),
      'signature',
    ].join('.')
    const { id } = await accounts.backend.save({
      session: { ...session({ expiry: 60 }), idToken },
    })

    await accounts.backend.end({ id, revoke: false, sid: 'sid_1' })
    const kept = await accounts.backend.get({ id })
    await accounts.backend.end({ id, revoke: false, sid: 'sid_2' })
    const ended = await accounts.backend.get({ id })

    expect({ ended, kept: kept?.id === id }).toMatchInlineSnapshot(`
      {
        "ended": undefined,
        "kept": true,
      }
    `)
  })

  test("ends a session at concurrent ends with sid, when a later call names the session's sid and an earlier call another", async () => {
    const accounts = instance({ store: Store.memory() })
    const part = (value: unknown) =>
      Base64.fromString(JSON.stringify(value), { pad: false, url: true })
    const idToken = [
      part({ alg: 'RS256' }),
      part({ sid: 'sid_2' }),
      'signature',
    ].join('.')
    const { id } = await accounts.backend.save({
      session: { ...session({ expiry: 60 }), idToken },
    })

    await Promise.all([
      accounts.backend.end({ id, revoke: false, sid: 'sid_1' }),
      accounts.backend.end({ id, revoke: false, sid: 'sid_2' }),
    ])

    expect(await accounts.backend.get({ id })).toMatchInlineSnapshot(
      `undefined`,
    )
  })

  test('sends the revocation of an end without sid that overlaps an end with another sid, and keeps the session when the revocation receives no answer', async () => {
    const accounts = instance({ store: Store.memory() })
    const part = (value: unknown) =>
      Base64.fromString(JSON.stringify(value), { pad: false, url: true })
    const idToken = [
      part({ alg: 'RS256' }),
      part({ sid: 'sid_2' }),
      'signature',
    ].join('.')
    const { id } = await accounts.backend.save({
      session: {
        ...session({ expiry: 60 }),
        idToken,
        refreshToken: 'refresh_2',
      },
    })

    const results = await Promise.allSettled([
      accounts.backend.end({ id }),
      accounts.backend.end({ id, revoke: false, sid: 'sid_1' }),
    ])
    const kept = (await accounts.backend.get({ id }))?.id === id

    expect({
      kept,
      results: results.map((result) => result.status),
    }).toMatchInlineSnapshot(`
      {
        "kept": true,
        "results": [
          "rejected",
          "fulfilled",
        ],
      }
    `)
  })

  test("sends no revocation for an end without sid that overlaps an end with the stored session's sid and revoke: false, and ends the session", async () => {
    const accounts = instance({ store: Store.memory() })
    const part = (value: unknown) =>
      Base64.fromString(JSON.stringify(value), { pad: false, url: true })
    const idToken = [
      part({ alg: 'RS256' }),
      part({ sid: 'sid_2' }),
      'signature',
    ].join('.')
    const { id } = await accounts.backend.save({
      session: {
        ...session({ expiry: 60 }),
        idToken,
        refreshToken: 'refresh_2',
      },
    })

    const results = await Promise.allSettled([
      accounts.backend.end({ id }),
      accounts.backend.end({ id, revoke: false, sid: 'sid_2' }),
    ])
    const ended = await accounts.backend.get({ id })

    expect({
      ended,
      results: results.map((result) => result.status),
    }).toMatchInlineSnapshot(`
      {
        "ended": undefined,
        "results": [
          "fulfilled",
          "fulfilled",
        ],
      }
    `)
  })

  test('sends no revocation for an end of a sid that overlaps a logout token of the sid, and ends the session', async () => {
    const accounts = instance({ store: Store.memory() })
    const part = (value: unknown) =>
      Base64.fromString(JSON.stringify(value), { pad: false, url: true })
    const idToken = [
      part({ alg: 'RS256' }),
      part({ sid: 'sid_2' }),
      'signature',
    ].join('.')
    const { id } = await accounts.backend.save({
      session: {
        ...session({ expiry: 60 }),
        idToken,
        refreshToken: 'refresh_2',
      },
    })

    // Nothing listens at the URL, so a revocation rejects.
    const results = await Promise.allSettled([
      accounts.backend.end({ id, sid: 'sid_2' }),
      accounts.backend.end({
        id,
        issuedAt: 1_800_000_000_000,
        revoke: false,
        sid: 'sid_2',
      }),
    ])
    const ended = await accounts.backend.get({ id })

    expect({
      ended,
      results: results.map((result) => result.status),
    }).toMatchInlineSnapshot(`
      {
        "ended": undefined,
        "results": [
          "fulfilled",
          "fulfilled",
        ],
      }
    `)
  })

  test("sends the revocation of an end without sid for a session that a save replaced, also when a logout token of the replaced session's sid joins it", async () => {
    const sessions = BackendSessions.create(
      Accounts.from({
        clientId: 'https://app.example.com',
        url: 'http://127.0.0.1:9',
      }),
      { store: Store.memory() },
    )
    const part = (value: unknown) =>
      Base64.fromString(JSON.stringify(value), { pad: false, url: true })
    const idToken = (sid: string) =>
      [part({ alg: 'RS256' }), part({ sid }), 'signature'].join('.')
    const { id } = await sessions.save({
      session: {
        ...session({ expiry: 60 }),
        idToken: idToken('sid_1'),
        refreshToken: 'refresh_1',
      },
    })

    const results = await Promise.allSettled([
      sessions.save({
        id,
        session: {
          ...session({ expiry: 60 }),
          idToken: idToken('sid_2'),
          refreshToken: 'refresh_2',
        },
      }),
      sessions.end({ id }),
      sessions.end({ id, revoke: false, sid: 'sid_1' }),
    ])
    const kept = await sessions.get({ id })

    expect({
      kept: kept?.id === id,
      results: results.map((result) => result.status),
    }).toMatchInlineSnapshot(`
      {
        "kept": true,
        "results": [
          "fulfilled",
          "rejected",
          "fulfilled",
        ],
      }
    `)
  })

  test('link keeps the later expiry of a session ID that links twice, also when the earlier expiry arrives last, and no expiry for a session without one', async () => {
    const store = Store.memory()
    const sessions = BackendSessions.create(
      Accounts.from({ clientId: 'https://app.example.com' }),
      { store },
    )
    const later = Date.now() + 120_000

    await sessions.link({ expiresAt: later, id: 'first', sid: 'sid_1' })
    await sessions.link({
      expiresAt: Date.now() + 60_000,
      id: 'first',
      sid: 'sid_1',
    })
    await sessions.link({ id: 'lasting', sid: 'sid_1' })
    const index = (await store.getItem('tempo-id:sid:sid_1')) as {
      entries: { expiresAt?: number; id: string }[]
    }

    expect(
      index.entries.map(({ expiresAt, id }) => ({ expiresAt, id })),
    ).toEqual([
      { expiresAt: later, id: 'first' },
      { expiresAt: undefined, id: 'lasting' },
    ])
  })

  test('get returns the session that an end with another sid keeps, when the end starts during the read', async () => {
    const sessions = BackendSessions.create(
      Accounts.from({ clientId: 'https://app.example.com' }),
      { store: Store.memory() },
    )
    const part = (value: unknown) =>
      Base64.fromString(JSON.stringify(value), { pad: false, url: true })
    const idToken = [
      part({ alg: 'RS256' }),
      part({ sid: 'sid_2' }),
      'signature',
    ].join('.')
    const { id } = await sessions.save({
      session: { ...session({ expiry: 60 }), idToken },
    })

    const read = sessions.get({ id })
    await Promise.resolve()
    const ended = sessions.end({ id, revoke: false, sid: 'sid_1' })

    expect((await read)?.id === id).toBe(true)
    await ended
  })

  test('close keeps each session ID of a sid until unlink removes it, and a later link finds the index closed and stays in it until unlink', async () => {
    const sessions = BackendSessions.create(
      Accounts.from({ clientId: 'https://app.example.com' }),
      { store: Store.memory() },
    )
    const expiresAt = Date.now() + 60_000

    await sessions.link({ expiresAt, id: 'first', sid: 'sid_1' })
    await sessions.link({ expiresAt, id: 'second', sid: 'sid_1' })
    const closed = await sessions.close({ sid: 'sid_1' })
    await sessions.unlink({ ids: ['second'], sid: 'sid_1' })
    const retry = await sessions.close({ sid: 'sid_1' })
    const late = await sessions.link({ expiresAt, id: 'third', sid: 'sid_1' })
    const after = await sessions.close({ sid: 'sid_1' })

    expect({
      after: after.map((entry) => entry.id),
      closed: closed.map((entry) => entry.id),
      late,
      retry: retry.map((entry) => entry.id),
    }).toMatchInlineSnapshot(`
      {
        "after": [
          "first",
          "third",
        ],
        "closed": [
          "first",
          "second",
        ],
        "late": {
          "closed": true,
        },
        "retry": [
          "first",
        ],
      }
    `)
  })

  test('end at a logout token keeps a session of its sid whose tokens Tempo ID issued after the token', async () => {
    const store = Store.memory()
    const accounts = instance({ store })
    const sessions = BackendSessions.create(
      Accounts.from({ clientId: 'https://app.example.com' }),
      { store },
    )
    const part = (value: unknown) =>
      Base64.fromString(JSON.stringify(value), { pad: false, url: true })
    const token = (claims: object) =>
      [part({ alg: 'RS256' }), part(claims), 'signature'].join('.')
    const issuedAt = 1_800_000_000_000
    const save = (iat: number) =>
      accounts.backend.save({
        session: {
          ...session({ expiry: 60 }),
          accessToken: token({ iat }),
          idToken: token({ sid: 'sid_1' }),
          refreshToken: 'refresh_1',
        },
      })
    const [earlier, later] = await Promise.all([
      save(issuedAt / 1000 - 1),
      save(issuedAt / 1000 + 1),
    ])

    await Promise.all(
      [earlier, later].map((saved) =>
        sessions.end({ id: saved.id, issuedAt, revoke: false, sid: 'sid_1' }),
      ),
    )

    expect({
      earlier: !!(await accounts.backend.get({ id: earlier.id })),
      later: !!(await accounts.backend.get({ id: later.id })),
    }).toMatchInlineSnapshot(`
      {
        "earlier": false,
        "later": true,
      }
    `)
  })

  test('end at a later logout token, during an end at an earlier one, ends a session issued between them', async () => {
    const store = Store.memory()
    const accounts = instance({ store })
    const sessions = BackendSessions.create(
      Accounts.from({ clientId: 'https://app.example.com' }),
      { store },
    )
    const part = (value: unknown) =>
      Base64.fromString(JSON.stringify(value), { pad: false, url: true })
    const token = (claims: object) =>
      [part({ alg: 'RS256' }), part(claims), 'signature'].join('.')
    const issuedAt = 1_800_000_000_000
    const { id } = await accounts.backend.save({
      session: {
        ...session({ expiry: 60 }),
        accessToken: token({ iat: issuedAt / 1000 }),
        idToken: token({ sid: 'sid_1' }),
        refreshToken: 'refresh_1',
      },
    })

    await Promise.all([
      sessions.end({
        id,
        issuedAt: issuedAt - 60_000,
        revoke: false,
        sid: 'sid_1',
      }),
      sessions.end({
        id,
        issuedAt: issuedAt + 60_000,
        revoke: false,
        sid: 'sid_1',
      }),
    ])

    expect(!!(await accounts.backend.get({ id }))).toMatchInlineSnapshot(
      `false`,
    )
  })

  test('logout keeps the index entry of a session that a sign-in linked again under its ID after the token', async () => {
    const store = Store.memory()
    const sessions = BackendSessions.create(
      Accounts.from({ clientId: 'https://app.example.com' }),
      { store },
    )
    const expiresAt = Date.now() + 3_600_000
    const issuedAt = 1_800_000_000_000

    await sessions.link({
      expiresAt,
      id: 'id_1',
      issuedAt: issuedAt - 1_000,
      sid: 'sid_1',
    })
    await sessions.close({ issuedAt, sid: 'sid_1' })
    await sessions.link({
      expiresAt,
      id: 'id_1',
      issuedAt: issuedAt + 1_000,
      sid: 'sid_1',
    })
    await sessions.unlink({ ids: ['id_1'], issuedAt, sid: 'sid_1' })
    const retried = await sessions.close({
      issuedAt: issuedAt + 60_000,
      sid: 'sid_1',
    })

    expect(retried.map((entry) => entry.id)).toMatchInlineSnapshot(`
      [
        "id_1",
      ]
    `)
  })

  test('save ends a session at once whose sid a logout token already closed, without a revocation', async () => {
    const store = Store.memory()
    const accounts = instance({ store })
    await BackendSessions.create(
      Accounts.from({ clientId: 'https://app.example.com' }),
      { store },
    ).close({ sid: 'sid_1' })
    const part = (value: unknown) =>
      Base64.fromString(JSON.stringify(value), { pad: false, url: true })
    const idToken = [
      part({ alg: 'RS256' }),
      part({ sid: 'sid_1' }),
      'signature',
    ].join('.')

    const { id } = await accounts.backend.save({
      session: {
        ...session({ expiry: 60 }),
        idToken,
        refreshToken: 'refresh_1',
      },
    })

    expect({
      index: await store.getItem('tempo-id:sid:sid_1'),
      logout: await store.getItem('tempo-id:logout:sid_1'),
      session: await accounts.backend.get({ id }),
    }).toMatchInlineSnapshot(
      { index: { closedUntil: expect.any(Number) } },
      `
      {
        "index": {
          "closed": true,
          "closedUntil": Any<Number>,
          "entries": [],
        },
        "logout": true,
        "session": undefined,
      }
    `,
    )
  })

  test('get during an end with another sid waits for it, and returns the session that the end keeps', async () => {
    const sessions = BackendSessions.create(
      Accounts.from({ clientId: 'https://app.example.com' }),
      { store: Store.memory() },
    )
    const part = (value: unknown) =>
      Base64.fromString(JSON.stringify(value), { pad: false, url: true })
    const idToken = [
      part({ alg: 'RS256' }),
      part({ sid: 'sid_2' }),
      'signature',
    ].join('.')
    const { id } = await sessions.save({
      session: { ...session({ expiry: 60 }), idToken },
    })

    const ended = sessions.end({ id, revoke: false, sid: 'sid_1' })
    const read = await sessions.get({ id })
    await ended

    expect(read?.id === id).toBe(true)
  })

  test('signs in through an adapter of sessions without link and unlink, and indexes nothing', async () => {
    const store = Store.memory()
    const accounts = Accounts.create({
      clientId: 'https://app.example.com',
      plugins: [
        backend({
          sessions: () => {
            const {
              close: _,
              link: __,
              unlink: ___,
              ...sessions
            } = BackendSessions.create(
              Accounts.from({ clientId: 'https://app.example.com' }),
              { store },
            )
            return sessions
          },
        }),
      ],
      url: 'http://127.0.0.1:9',
    })
    const part = (value: unknown) =>
      Base64.fromString(JSON.stringify(value), { pad: false, url: true })
    const idToken = [
      part({ alg: 'RS256' }),
      part({ sid: 'sid_1' }),
      'signature',
    ].join('.')

    const { id, sid } = await accounts.backend.save({
      session: { ...session({ expiry: 60 }), idToken },
    })

    expect({
      index: await store.getItem('tempo-id:sid:sid_1'),
      session: (await accounts.backend.get({ id }))?.id === id,
      sid,
    }).toMatchInlineSnapshot(`
      {
        "index": undefined,
        "session": true,
        "sid": "sid_1",
      }
    `)
  })

  test('sends no refresh for a session whose access key expired, and returns undefined', async () => {
    const store = Store.memory()
    const accounts = instance({ store })
    const { id } = await accounts.backend.save({
      session: session({
        expiresAt: 0,
        expiry: -60,
        refreshToken: 'refresh-token',
      }),
    })

    // Nothing listens at the URL, so a refresh rejects, and only the revocation runs, which fails.
    const restored = await accounts.backend
      .get({ id })
      .catch((error: unknown) => error)

    expect(restored).toMatchInlineSnapshot(`undefined`)
    expect(await store.getItem(`tempo-id:session:${id}`)).toMatchInlineSnapshot(
      `undefined`,
    )
  })

  test('drops the access token at a redirect to another origin in a runtime whose fetch keeps it', async () => {
    const requests: string[] = []
    const record = (request: Http.IncomingMessage) =>
      requests.push(
        `${request.method} ${request.url} authorization=${request.headers.authorization ?? '-'}`,
      )
    // Two ports of one host are two origins.
    const other = await listen((request, response) => {
      record(request)
      response.end('other')
    })
    const api = await listen((request, response) => {
      record(request)
      response.writeHead(302, { location: `${other}/other` })
      response.end()
    })
    // Workers before the compatibility date 2025-09-01 keep `Authorization` at another origin.
    const miniflare = await worker([
      "import * as Accounts from '../Accounts.ts'",
      "import * as Store from '../Store.ts'",
      "import { backend } from './backend.ts'",
      'export default {',
      '  async fetch(request) {',
      '    const accounts = Accounts.create({',
      "      clientId: 'https://app.example.com',",
      '      plugins: [backend({ store: Store.memory() })],',
      "      url: 'http://127.0.0.1:9',",
      '    })',
      '    const { session, url } = await request.json()',
      '    const { id } = await accounts.backend.save({ session })',
      '    const response = await accounts.backend.fetch({ id, url })',
      '    return new Response(`${response.status} ${await response.text()}`)',
      '  },',
      '}',
    ])

    const response = await miniflare.dispatchFetch('http://localhost/', {
      body: JSON.stringify({
        session: session({ expiry: 3600 }),
        url: `${api}/me`,
      }),
      method: 'POST',
    })

    expect({
      requests,
      response: await response.text(),
    }).toMatchInlineSnapshot(`
      {
        "requests": [
          "GET /me authorization=Bearer access-token",
          "GET /other authorization=-",
        ],
        "response": "200 other",
      }
    `)
  }, 30_000)

  test('rejects with invalid_dpop_proof, and sends no request, for a session whose tokens another DPoP key binds', async () => {
    const accounts = Accounts.create({
      clientId: 'https://app.example.com',
      dpop: await Dpop.create(),
      plugins: [backend({ store: Store.memory() })],
      url: 'http://127.0.0.1:9',
    })
    const { id } = await accounts.backend.save({
      session: {
        ...session({ expiry: 60 }),
        accessToken: boundToken(await Dpop.create()),
      },
    })

    // Nothing listens at the URL, so a request that the instance sends rejects with a network error.
    const error = await accounts.backend
      .fetch({ id, url: 'http://127.0.0.1:9/me' })
      .catch((error: unknown) => error)

    expect(error).toBeInstanceOf(Accounts.RequestError)
    expect({
      code: (error as Accounts.RequestError).code,
      message: (error as Accounts.RequestError).message,
      reason: (error as Accounts.RequestError).reason,
      status: (error as Accounts.RequestError).status,
    }).toMatchInlineSnapshot(`
      {
        "code": "invalid_dpop_proof",
        "message": "Invalid DPoP key: another DPoP key binds the access token. Set \`dpop\` to the key that bound it, or sign in again.",
        "reason": "invalid_dpop_proof",
        "status": 400,
      }
    `)
  })

  test.for(['a store', 'an adapter'] as const)(
    'sends the request again once with a proof of the nonce, and the next request with it at once, when the API requires a DPoP nonce, with the sessions of %s',
    async (kind) => {
      const dpop = await Dpop.create()
      const accessToken = boundToken(dpop)
      const jkt = Dpop.thumbprint(dpop)
      const requests: string[] = []
      // The API verifies each proof: its signature, the key that the token binds, its method, and its
      // URL. It accepts only a proof with its current nonce (RFC 9449 §9).
      const server = Http.createServer((request, response) => {
        const url = `http://${request.headers.host}${request.url}`
        jwtVerify(String(request.headers.dpop ?? ''), EmbeddedJWK, {
          typ: 'dpop+jwt',
        })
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
            if (bound && request.url === '/me')
              return response
                .writeHead(303, {
                  'dpop-nonce': 'redirect',
                  location: '/final',
                })
                .end()
            if (bound && request.url === '/final' && nonce === 'nonce-1')
              return response.writeHead(303, { location: '/read' }).end()
            if (bound && request.url === '/read' && nonce === 'nonce-2') {
              response.writeHead(200, { 'content-type': 'application/json' })
              return response.end('{"ok":true}')
            }
            response.writeHead(401, {
              'content-encoding': 'gzip',
              'content-type': 'application/json',
              'dpop-nonce': request.url === '/read' ? 'nonce-2' : 'nonce-1',
              'www-authenticate': 'DPoP error="use_dpop_nonce"',
            })
            response.end('{"error":"use_dpop_nonce"}')
          })
          .catch(() => {
            requests.push(`${request.method} ${request.url} invalid proof`)
            response.writeHead(401).end()
          })
      })
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      )
      onTestFinished(
        () => new Promise<void>((resolve) => server.close(() => resolve())),
      )
      const { port } = server.address() as AddressInfo
      const store = Store.memory()
      // An adapter can name its headers in any case, such as `DPoP` and `Authorization`.
      const adapter = () => {
        const sessions = BackendSessions.create(
          Accounts.from({ clientId: 'https://app.example.com', dpop }),
          { store },
        )
        return {
          ...sessions,
          async headers(options: Parameters<typeof sessions.headers>[0]) {
            const headers = await sessions.headers(options)
            if (!headers) return headers
            const { authorization, dpop: proof, ...rest } = headers
            return {
              ...rest,
              ...(authorization ? { Authorization: authorization } : {}),
              ...(proof ? { DPoP: proof } : {}),
            }
          },
        }
      }
      const accounts = Accounts.create({
        clientId: 'https://app.example.com',
        dpop,
        fetch: (async (input, init) => {
          const response = await fetch(input, init)
          if (response.status === 401)
            await expect(
              response.clone().text(),
            ).rejects.toThrowErrorMatchingInlineSnapshot(
              `[TypeError: terminated]`,
            )
          return response
        }) as typeof globalThis.fetch,
        plugins: [
          backend(kind === 'a store' ? { store } : { sessions: adapter }),
        ],
        url: 'http://127.0.0.1:9',
      })
      const { id } = await accounts.backend.save({
        session: { ...session({ expiry: 3600 }), accessToken },
      })

      const first = await accounts.backend.fetch({
        id,
        url: `http://127.0.0.1:${port}/me`,
      })
      const second = await accounts.backend.fetch({
        id,
        url: `http://127.0.0.1:${port}/me`,
      })

      expect({
        requests,
        statuses: [first?.status, second?.status],
      }).toMatchInlineSnapshot(`
      {
        "requests": [
          "GET /me bound=true nonce=undefined",
          "GET /final bound=true nonce=redirect",
          "GET /final bound=true nonce=nonce-1",
          "GET /read bound=true nonce=nonce-1",
          "GET /read bound=true nonce=nonce-2",
          "GET /me bound=true nonce=nonce-2",
          "GET /final bound=true nonce=redirect",
          "GET /final bound=true nonce=nonce-1",
          "GET /read bound=true nonce=nonce-1",
          "GET /read bound=true nonce=nonce-2",
        ],
        "statuses": [
          200,
          200,
        ],
      }
    `)
    },
  )

  test('sends each concurrent request again with a proof of the nonce of its own refusal', async () => {
    const dpop = await Dpop.create()
    const accessToken = boundToken(dpop)
    const requests: string[] = []
    // The API scopes a nonce to each path.
    const server = Http.createServer((request, response) => {
      const expected = `nonce${request.url?.replace('/', '-')}`
      jwtVerify(String(request.headers.dpop ?? ''), EmbeddedJWK, {
        typ: 'dpop+jwt',
      })
        .then(({ payload }) => {
          const { nonce } = payload as { nonce?: string | undefined }
          requests.push(`${request.method} ${request.url} nonce=${nonce}`)
          if (nonce === expected) {
            response.writeHead(200, { 'content-type': 'application/json' })
            return response.end('{"ok":true}')
          }
          response.writeHead(401, {
            'content-type': 'application/json',
            'dpop-nonce': expected,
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
    onTestFinished(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    )
    const { port } = server.address() as AddressInfo
    // The fetch holds both first refusals and returns them together, so the instance records both
    // nonces before either request signs its retry.
    const held: (() => void)[] = []
    const accounts = Accounts.create({
      clientId: 'https://app.example.com',
      dpop,
      async fetch(input, init) {
        const response = await globalThis.fetch(input, init)
        if (response.status !== 401) return response
        await new Promise<void>((resolve) => {
          held.push(resolve)
          if (held.length === 2) for (const release of held) release()
        })
        return response
      },
      plugins: [backend({ store: Store.memory() })],
      url: 'http://127.0.0.1:9',
    })
    const { id } = await accounts.backend.save({
      session: { ...session({ expiry: 3600 }), accessToken },
    })

    const responses = await Promise.all(
      ['a', 'b'].map((path) =>
        accounts.backend.fetch({
          id,
          url: `http://127.0.0.1:${port}/${path}`,
        }),
      ),
    )

    expect({
      requests: requests.toSorted(),
      statuses: responses.map((response) => response?.status),
    }).toMatchInlineSnapshot(`
      {
        "requests": [
          "GET /a nonce=nonce-a",
          "GET /a nonce=undefined",
          "GET /b nonce=nonce-b",
          "GET /b nonce=undefined",
        ],
        "statuses": [
          200,
          200,
        ],
      }
    `)
  })

  test('rejects a malformed URL in fetch with a TypeError that quotes none of the URL, and sends no request', async () => {
    const accounts = instance({ store: Store.memory() })
    const { id } = await accounts.backend.save({
      session: session({ expiry: 3600 }),
    })

    // A request that the instance sends rejects with a network error, not with this `TypeError`.
    const error = await accounts.backend
      .fetch({ id, url: 'https://api.example.com:99999/me?token=secret' })
      .then(
        () => undefined,
        (error: unknown) => error as TypeError,
      )

    expect(error).toBeInstanceOf(TypeError)
    expect({ ...error, message: error?.message }).toMatchInlineSnapshot(`
      {
        "message": "Invalid URL: the URL is malformed. Pass a valid absolute URL.",
      }
    `)
  })

  test('returns the refusal, and does not resend, when backend.fetch sees another resource audience on retry', async () => {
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
    const sent: string[] = []
    let id = ''
    const server = Http.createServer((request, response) => {
      request.resume()
      sent.push(String(request.headers.authorization ?? ''))
      // Overwrite the session ID with a token for another resource while the first request runs.
      accounts.backend
        .save({
          id,
          session: {
            ...session({ expiry: 3600, refreshToken: 'refresh-b' }),
            accessToken: tokenB,
          },
        })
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
    const accounts = Accounts.create({
      clientId: 'https://app.example.com',
      plugins: [backend({ store })],
      url: origin,
    })
    ;({ id } = await accounts.backend.save({
      session: {
        ...session({ expiry: 3600, refreshToken: 'refresh-a' }),
        accessToken: tokenA,
      },
    }))

    try {
      const response = await accounts.backend.fetch({
        id,
        init: { body: '{}', method: 'POST' },
        url: `${origin}/mcp`,
      })

      expect({
        requests: sent.length,
        sentTokenB: sent.some((line) => line.includes(tokenB)),
        status: response?.status,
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

  test.for(['session', 'backend'] as const)(
    '%s.fetch renews only the refused redirect hop without repeating the write',
    async (kind) => {
      const claims = {
        aud: 'resource',
        client_id: 'app',
        iss: 'issuer',
        sid: 'session',
        sub: 'user_1',
      }
      const original = new UnsecuredJWT({ ...claims, jti: 'original' }).encode()
      const renewed = new UnsecuredJWT({ ...claims, jti: 'renewed' }).encode()
      const requests: string[] = []
      const api = await listen((request, response) => {
        requests.push(`${request.method} ${request.url}`)
        if (request.url === '/notes')
          return response.writeHead(303, { location: '/final' }).end()
        if (request.url === '/oauth2/token')
          return response
            .writeHead(200, { 'content-type': 'application/json' })
            .end(
              JSON.stringify({
                access_token: renewed,
                expires_in: 3600,
                refresh_token: 'refresh-2',
                token_type: 'Bearer',
              }),
            )
        if (request.headers.authorization !== `Bearer ${renewed}`)
          return response
            .writeHead(401, {
              'www-authenticate': 'Bearer error="invalid_token"',
            })
            .end()
        response.end('ok')
      })
      const store = Store.memory()
      const clientId = claims.client_id
      const accounts = Accounts.create({
        chain: 42431,
        clientId,
        plugins: [backend({ store })],
        store,
        url: api,
      })
      const saved = {
        ...session({ expiry: 3600, refreshToken: 'refresh-1' }),
        accessToken: original,
        idToken: new UnsecuredJWT({ sid: claims.sid }).encode(),
      }
      const parameters = {
        init: { body: 'note', method: 'POST' },
        url: `${api}/notes`,
      }
      if (kind === 'session') {
        await store.setItem(
          `tempo-id:session:${JSON.stringify([api, clientId, 42431])}`,
          {
            state: { session: saved },
            version: 0,
          },
        )
        await accounts.session.get()
      }
      const response =
        kind === 'backend'
          ? await accounts.backend.fetch({
              ...parameters,
              ...(await accounts.backend.save({ session: saved })),
            })
          : await accounts.session.fetch(parameters)

      expect({
        body: await response?.text(),
        redirected: response?.redirected,
        requests,
      }).toMatchInlineSnapshot(`
        {
          "body": "ok",
          "redirected": true,
          "requests": [
            "POST /notes",
            "GET /final",
            "POST /oauth2/token",
            "GET /final",
          ],
        }
      `)
    },
  )

  test.for([
    ['GET', 'renewal'],
    ['HEAD', 'renewal'],
    ['GET', 'new sign-in'],
    ['GET', 'save during refresh'],
    ['HEAD', 'scope change'],
    ['GET', 'opaque'],
    ['GET', 'no atomic update'],
    ['GET', 'no recorded owner'],
  ] as const)(
    '%s pins an untagged Bearer session before the first hop: %s',
    async ([method, kind]) => {
      const claims = {
        aud: 'resource',
        client_id: 'app',
        iss: 'issuer',
        org_id: 'organization',
        scope: 'notes',
        sid: 'session',
        sub: 'user',
      }
      const original =
        kind === 'opaque' ? 'original' : new UnsecuredJWT(claims).encode()
      const renewed =
        kind === 'opaque'
          ? 'next'
          : new UnsecuredJWT({
              ...claims,
              jti: 'next',
              scope: kind === 'scope change' ? 'files' : claims.scope,
            }).encode()
      const id = 'session'
      const saved = {
        ...session({ expiry: 3600, refreshToken: 'refresh' }),
        accessToken: original,
      }
      const requests: string[] = []
      const api = await listen((request, response) => {
        const handle = async () => {
          if (request.url === '/oauth2/token') {
            requests.push('refresh')
            if (kind === 'save during refresh')
              await replica.backend.save({ id, session: saved })
            return response
              .writeHead(200, { 'content-type': 'application/json' })
              .end(
                JSON.stringify({
                  access_token: renewed,
                  expires_in: 3600,
                  refresh_token: 'next',
                  token_type: 'Bearer',
                }),
              )
          }
          const token = new Map([
            [`Bearer ${original}`, 'original'],
            [`Bearer ${renewed}`, 'next'],
          ]).get(request.headers.authorization ?? '')
          if (!token) return response.writeHead(403).end()
          requests.push(
            `${request.method === method ? 'read' : request.method} ${request.url} ${token}`,
          )
          if (request.url === '/notes')
            return response.writeHead(308, { location: '/notes/' }).end()
          if (token !== 'original') return response.end('ok')
          if (kind === 'new sign-in')
            await replica.backend.save({
              id,
              session: { ...saved, accessToken: renewed },
            })
          return response
            .writeHead(401, {
              'www-authenticate': 'Bearer error="invalid_token"',
            })
            .end('refused')
        }
        handle().catch(() => response.writeHead(500).end())
      })
      const memory = Store.memory()
      const store =
        kind === 'no atomic update' ? { ...memory, update: undefined } : memory
      const config = {
        clientId: 'app',
        plugins: [backend({ store })],
        url: api,
      }
      const accounts = Accounts.create(config)
      const replica = Accounts.create(config)
      await accounts.backend.save({ id, session: saved })
      if (kind === 'no recorded owner')
        await memory.update!(`tempo-id:session:${id}`, (value) => {
          const { owner: _, ...entry } = value as Record<string, unknown>
          return { result: undefined, value: entry }
        })

      const response = await accounts.backend.fetch({
        id,
        init: { method },
        url: `${api}/notes`,
      })

      expect(requests.slice(0, 2)).toMatchInlineSnapshot(`
        [
          "read /notes original",
          "read /notes/ original",
        ]
      `)
      if (kind === 'renewal') {
        expect(response?.status).toMatchInlineSnapshot(`200`)
        expect(requests.slice(2)).toMatchInlineSnapshot(`
          [
            "refresh",
            "read /notes/ next",
          ]
        `)
      } else {
        expect(response?.status).toMatchInlineSnapshot(`401`)
        if (kind === 'new sign-in')
          expect(requests.slice(2)).toMatchInlineSnapshot(`[]`)
        else
          expect(requests.slice(2)).toMatchInlineSnapshot(`
            [
              "refresh",
            ]
          `)
      }
    },
  )

  test.for([
    'new sign-in',
    'changed scope',
    'opaque',
    'untagged after a read',
  ] as const)(
    'returns the refused Bearer write when the target cannot confirm its grant: %s',
    async (kind) => {
      const claims = {
        aud: 'resource',
        client_id: 'app',
        iss: 'issuer',
        scope: 'read write',
        sid: 'session',
        sub: 'user',
      }
      const original =
        kind === 'opaque'
          ? 'original'
          : new UnsecuredJWT({ ...claims, jti: 'original' }).encode()
      const renewed =
        kind === 'opaque'
          ? 'renewed'
          : new UnsecuredJWT({
              ...claims,
              jti: 'renewed',
              scope: kind === 'changed scope' ? 'read' : claims.scope,
            }).encode()
      const saved = {
        ...session({ expiry: 3600, refreshToken: 'refresh' }),
        ...(kind === 'untagged after a read'
          ? {}
          : { idToken: new UnsecuredJWT({ sid: claims.sid }).encode() }),
      }
      const requests: string[] = []
      const id = 'session'
      const api = await listen((request, response) => {
        const handle = async () => {
          if (request.url === '/prime') return response.end()
          if (request.url === '/oauth2/token')
            return response
              .writeHead(200, { 'content-type': 'application/json' })
              .end(
                JSON.stringify({
                  access_token: renewed,
                  expires_in: 3600,
                  refresh_token: 'next',
                  token_type: 'Bearer',
                }),
              )
          const token =
            request.headers.authorization === `Bearer ${original}`
              ? 'original'
              : 'other'
          let body = ''
          for await (const chunk of request) body += chunk
          requests.push(`${request.method} ${request.url} ${body} ${token}`)
          if (request.url === '/start')
            return response.writeHead(307, { location: '/write' }).end()
          if (token === 'original') {
            if (kind === 'new sign-in')
              await accounts.backend.save({
                id,
                session: { ...saved, accessToken: renewed },
              })
            return response
              .writeHead(401, {
                'www-authenticate': 'Bearer error="invalid_token"',
              })
              .end('refused')
          }
          return response.end('ok')
        }
        handle().catch(() => response.writeHead(500).end())
      })
      const accounts = Accounts.create({
        clientId: 'app',
        plugins: [backend({ store: Store.memory() })],
        url: api,
      })
      await accounts.backend.save({
        id,
        session: { ...saved, accessToken: original },
      })

      if (kind === 'untagged after a read')
        await accounts.backend.fetch({ id, url: `${api}/prime` })

      const response = await accounts.backend.fetch({
        id,
        init: { body: 'note', method: 'POST' },
        url: `${api}/start`,
      })

      expect({
        body: await response?.text(),
        requests,
        status: response?.status,
      }).toMatchInlineSnapshot(`
        {
          "body": "refused",
          "requests": [
            "POST /start note original",
            "POST /write note original",
          ],
          "status": 401,
        }
      `)
    },
  )

  test.for([
    'same',
    'sealed callback',
    'sid',
    'sub',
    'aud',
    'client_id',
    'iss',
    'cnf',
    'missing sid',
    'org_id',
    'org_role',
    'scope',
    'saved replacement',
    'saved identical token',
    'saved after refusal',
    'saved during refresh',
    'legacy adapter',
    'untagged retry',
    'replaced after refusal',
    'hidden redirect',
  ] as const)(
    'follows a write across token renewal only with the same binding: %s',
    async (kind) => {
      const dpop = await Dpop.create()
      const claims = {
        aud: ['resource', 'userinfo'],
        client_id: 'app',
        iss: 'issuer',
        org_id: 'organization',
        org_role: 'member',
        scope: 'openid profile',
        sid: 'session',
        sub: 'user',
      }
      const original = boundToken(dpop, claims)
      const other = kind === 'cnf' ? await Dpop.create() : dpop
      const renewed = boundToken(other, {
        ...claims,
        aud: ['userinfo', 'resource'],
        jti: 'next',
        scope: 'profile openid',
        ...([
          'aud',
          'client_id',
          'iss',
          'org_id',
          'org_role',
          'scope',
          'sid',
          'sub',
        ].includes(kind)
          ? { [kind]: 'changed' }
          : {}),
        ...(kind === 'missing sid' ? { sid: undefined } : {}),
      })
      const last = boundToken(dpop, {
        ...claims,
        jti: 'last',
        sub: kind === 'replaced after refusal' ? 'other' : claims.sub,
      })
      let refreshes = 0
      const requests: string[] = []
      const store = Store.memory()
      const api = await listen((request, response) => {
        const handle = async () => {
          if (request.url === '/oauth2/token') {
            if (kind === 'sealed callback') {
              let body = ''
              for await (const chunk of request) body += chunk
              if (
                new URLSearchParams(body).get('grant_type') ===
                'authorization_code'
              ) {
                const payload = Base64.fromString(
                  JSON.stringify({
                    aud: 'app',
                    email: 'user@example.com',
                    exp: Math.floor(Date.now() / 1000) + 3600,
                    iss: api,
                    sid: claims.sid,
                    sub: claims.sub,
                  }),
                  { pad: false, url: true },
                )
                return response
                  .writeHead(200, { 'content-type': 'application/json' })
                  .end(
                    JSON.stringify({
                      access_token: original,
                      expires_in: 3600,
                      id_token: `e30.${payload}.signature`,
                      refresh_token: 'refresh',
                      token_type: 'DPoP',
                    }),
                  )
              }
            }
            if (kind === 'saved during refresh') {
              // A second replica saves under the same ID, even with the same refresh token.
              const replica = Accounts.create({
                clientId: 'app',
                dpop,
                plugins: [backend({ store })],
                url: api,
              })
              await replica.backend.save({
                id,
                session: {
                  ...session({ expiry: 3600, refreshToken: 'refresh' }),
                  accessToken: last,
                },
              })
            }
            return response
              .writeHead(200, { 'content-type': 'application/json' })
              .end(
                JSON.stringify({
                  access_token: ++refreshes === 1 ? renewed : last,
                  expires_in: 3600,
                  refresh_token: 'next',
                  token_type: 'DPoP',
                }),
              )
          }
          const token = request.headers.authorization?.slice(5)
          const { payload, protectedHeader } = await jwtVerify(
            String(request.headers.dpop),
            EmbeddedJWK,
          )
          const hash = await crypto.subtle.digest(
            'SHA-256',
            new TextEncoder().encode(token),
          )
          const valid =
            payload.ath === Buffer.from(hash).toString('base64url') &&
            payload.htm === request.method &&
            payload.htu === `${api}${request.url}` &&
            (await calculateJwkThumbprint(protectedHeader.jwk!)) ===
              Dpop.thumbprint(dpop)
          const used = new Map([
            [original, 'original'],
            [renewed, 'renewed'],
            [last, 'last'],
          ]).get(token ?? '')
          requests.push(`${request.method} ${request.url} ${used} ${valid}`)
          if (kind === 'untagged retry') {
            if (request.url === '/start' && token === original)
              return response
                .writeHead(401, {
                  'www-authenticate': 'DPoP error="invalid_token"',
                })
                .end()
            if (request.url === '/start')
              return response.writeHead(303, { location: '/receipt' }).end()
            return response.end('ok')
          }
          if (request.url === '/start') {
            if (
              kind === 'saved replacement' ||
              kind === 'saved identical token'
            ) {
              await accounts.backend.save({
                id,
                session: {
                  ...session({ expiry: 3600 }),
                  accessToken:
                    kind === 'saved identical token' ? original : renewed,
                },
              })
              return response.writeHead(307, { location: '/write' }).end()
            }
            // The credential enters the refresh window after the first hop sends it.
            const stored = (await store.getItem(key)) as Record<string, unknown>
            await store.setItem(key, {
              ...stored,
              expiresAt: Date.now() + 1000,
            })
            if (kind === 'hidden redirect')
              return response.writeHead(307, { location: '/write' }).end()
            return response.writeHead(303, { location: '/read' }).end()
          }
          if (request.url === '/write' && kind === 'hidden redirect')
            return response.writeHead(303, { location: '/tail' }).end()
          if (request.url === '/tail')
            return response
              .writeHead(401, {
                'dpop-nonce': 'tail',
                'www-authenticate': 'DPoP error="use_dpop_nonce"',
              })
              .end()
          if (request.url === '/read' && token === renewed) {
            if (kind === 'saved after refusal')
              await accounts.backend.save({
                id,
                session: { ...session({ expiry: 3600 }), accessToken: last },
              })
            return response
              .writeHead(401, {
                'www-authenticate': 'DPoP error="invalid_token"',
              })
              .end()
          }
          response.end('ok')
        }
        handle().catch(() => response.writeHead(500).end())
      })
      const accounts = Accounts.create({
        clientId: 'app',
        dpop,
        fetch: (async (input, init) =>
          fetch(
            input,
            kind === 'hidden redirect' && String(input) === `${api}/write`
              ? { ...init, redirect: 'follow' }
              : init,
          )) as typeof globalThis.fetch,
        plugins: [
          backend(
            kind === 'legacy adapter' || kind === 'untagged retry'
              ? {
                  sessions(config) {
                    const sessions = BackendSessions.create(
                      Accounts.from(config),
                      { store },
                    )
                    return {
                      ...sessions,
                      headers: (options) => sessions.headers(options),
                    }
                  },
                }
              : {
                  secret:
                    kind === 'sealed callback'
                      ? 'a-secret-of-at-least-32-characters!'
                      : undefined,
                  store,
                },
          ),
        ],
        url: api,
      })
      const { id } = await (async () => {
        if (kind === 'sealed callback') {
          const started = await accounts.backend.start({
            accessKey: false,
            par: false,
            redirectUri,
          })
          expect(typeof started.sealed).toMatchInlineSnapshot(`"string"`)
          const state = new URL(started.url).searchParams.get('state')
          return accounts.backend.complete({
            id: started.id,
            sealed: started.sealed,
            url: `${redirectUri}?code=code&state=${state}`,
          })
        }
        return accounts.backend.save({
          session: {
            ...session({ expiry: 3600, refreshToken: 'refresh' }),
            accessToken: original,
          },
        })
      })()
      const key = `tempo-id:session:${id}`
      const result = accounts.backend.fetch({
        id,
        init: { body: 'note', method: 'POST' },
        url: `${api}/start`,
      })

      if (kind === 'same' || kind === 'sealed callback') {
        expect((await result)?.status).toMatchInlineSnapshot(`200`)
        expect(requests).toMatchInlineSnapshot(`
          [
            "POST /start original true",
            "GET /read renewed true",
            "GET /read last true",
          ]
        `)
      } else if (
        kind === 'replaced after refusal' ||
        kind === 'saved after refusal'
      ) {
        expect((await result)?.status).toMatchInlineSnapshot(`401`)
        expect(requests).toMatchInlineSnapshot(`
          [
            "POST /start original true",
            "GET /read renewed true",
          ]
        `)
      } else if (kind === 'untagged retry') {
        expect((await result)?.status).toMatchInlineSnapshot(`200`)
        expect(requests).toMatchInlineSnapshot(`
          [
            "POST /start original true",
            "POST /start renewed true",
            "GET /receipt renewed true",
          ]
        `)
      } else if (kind === 'hidden redirect') {
        expect((await result)?.status).toMatchInlineSnapshot(`401`)
        expect(requests).toMatchInlineSnapshot(`
          [
            "POST /start original true",
            "POST /write renewed true",
            "GET /tail renewed false",
          ]
        `)
      } else {
        await expect(result).rejects.toThrow()
        expect(requests).toMatchInlineSnapshot(`
          [
            "POST /start original true",
          ]
        `)
      }
    },
  )

  test('does not renew a refused token after a redirect strips it and returns to the original origin', async () => {
    const requests: string[] = []
    const other = await listen((request, response) => {
      requests.push(`${request.url} ${request.headers.authorization ?? '-'}`)
      response.writeHead(302, { location: `${api}/final` }).end()
    })
    const api = await listen((request, response) => {
      requests.push(`${request.url} ${request.headers.authorization ?? '-'}`)
      if (request.url === '/start')
        return response.writeHead(302, { location: `${other}/other` }).end()
      response
        .writeHead(401, { 'www-authenticate': 'Bearer error="invalid_token"' })
        .end()
    })
    const accounts = Accounts.create({
      clientId: 'https://app.example.com',
      plugins: [backend({ store: Store.memory() })],
      url: api,
    })
    const { id } = await accounts.backend.save({
      session: session({ expiry: 3600, refreshToken: 'refresh-token' }),
    })

    const response = await accounts.backend.fetch({ id, url: `${api}/start` })

    expect({ requests, status: response?.status }).toMatchInlineSnapshot(`
      {
        "requests": [
          "/start Bearer access-token",
          "/other -",
          "/final -",
        ],
        "status": 401,
      }
    `)
  })

  test.for(['declines', 'throws'] as const)(
    'preserves the challenge body or releases it when the redirected nonce signer %s',
    async (mode) => {
      const requests: string[] = []
      const api = await listen((request, response) => {
        requests.push(String(request.url))
        if (request.url === '/start')
          return response.writeHead(303, { location: '/final' }).end()
        response
          .writeHead(401, {
            'dpop-nonce': 'required',
            'www-authenticate': 'DPoP error="use_dpop_nonce"',
          })
          .end('original challenge')
      })
      const store = Store.memory()
      const dpop = await Dpop.create()
      let challenge: Response | undefined
      const accounts = Accounts.create({
        clientId: 'https://app.example.com',
        dpop,
        fetch: (async (input, init) => {
          const response = await fetch(input, init)
          if (response.status === 401) challenge = response
          return response
        }) as typeof globalThis.fetch,
        plugins: [
          backend({
            sessions(config) {
              const sessions = BackendSessions.create(Accounts.from(config), {
                store,
              })
              return {
                ...sessions,
                headers(options) {
                  if (options.nonce && mode === 'throws')
                    throw new Error('signing failed')
                  return sessions.headers({ ...options, nonce: undefined })
                },
              }
            },
          }),
        ],
      })
      const { id } = await accounts.backend.save({
        session: {
          ...session({ expiry: 3600 }),
          accessToken: boundToken(dpop),
        },
      })
      const result = accounts.backend.fetch({ id, url: `${api}/start` })

      if (mode === 'throws') {
        await expect(result).rejects.toThrow('signing failed')
        expect(challenge?.bodyUsed).toMatchInlineSnapshot(`true`)
      } else {
        const response = await result
        expect([response?.status, await response?.text()])
          .toMatchInlineSnapshot(`
          [
            401,
            "original challenge",
          ]
        `)
      }
      expect(requests).toMatchInlineSnapshot(`
        [
          "/start",
          "/final",
        ]
      `)
    },
  )

  test('rejects at abort while the redirected session headers are pending', async () => {
    const requests: string[] = []
    const api = await listen((request, response) => {
      requests.push(String(request.url))
      response.writeHead(303, { location: '/final' }).end()
    })
    const dpop = await Dpop.create()
    const controller = new AbortController()
    const store = Store.memory()
    let release = () => {}
    const cancelled = new Error('cancelled')
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    onTestFinished(release)
    const accounts = Accounts.create({
      clientId: 'https://app.example.com',
      dpop,
      plugins: [
        backend({
          sessions(config) {
            const sessions = BackendSessions.create(Accounts.from(config), {
              store,
            })
            return {
              ...sessions,
              async headers(options) {
                if (options.url === `${api}/final`) {
                  controller.abort(cancelled)
                  await gate
                }
                return sessions.headers(options)
              },
            }
          },
        }),
      ],
    })
    const { id } = await accounts.backend.save({
      session: { ...session({ expiry: 3600 }), accessToken: boundToken(dpop) },
    })

    const result = accounts.backend.fetch({
      id,
      init: { signal: controller.signal },
      url: `${api}/notes`,
    })
    await expect(result).rejects.toBe(cancelled)
    expect(requests).toMatchInlineSnapshot(`
      [
        "/notes",
      ]
    `)
  })

  test('rejects fetch at the abort while it reads the JSON body of a 401 without a challenge', async () => {
    const requests: string[] = []
    const controller = new AbortController()
    const store = Store.memory()
    const accounts = Accounts.create({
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
      plugins: [backend({ store })],
      url: 'http://127.0.0.1:9',
    })
    const { id } = await accounts.backend.save({
      session: session({ expiry: 3600, refreshToken: 'refresh-token' }),
    })

    const result = accounts.backend
      .fetch({
        id,
        init: { signal: controller.signal },
        url: 'https://api.example.com/me',
      })
      .then(
        (response) => response?.status,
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

  test('rejects fetch at the abort while a refresh runs, sends no request to the API, and keeps the refresh for the next read', async () => {
    const requests: string[] = []
    const controller = new AbortController()
    // The server answers as Tempo ID and as the API. It answers the refresh only once the test
    // releases it.
    let release = () => {}
    const server = Http.createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`)
      if (request.url !== '/oauth2/token') return response.end('ok')
      release = () => {
        // The test and its cleanup both release, so only the first answers.
        if (response.headersSent) return
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({
            access_token: 'access-token-2',
            expires_in: 3600,
            refresh_token: 'refresh-token-2',
            token_type: 'Bearer',
          }),
        )
      }
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(() => {
      release()
      return new Promise<void>((resolve) => server.close(() => resolve()))
    })
    const { port } = server.address() as { port: number }
    const url = `http://127.0.0.1:${port}`
    const accounts = Accounts.create({
      clientId: 'https://app.example.com',
      plugins: [backend({ store: Store.memory() })],
      url,
    })
    const { id } = await accounts.backend.save({
      session: session({
        expiresAt: Date.now() + 10_000,
        expiry: 3600,
        refreshToken: 'refresh-token',
      }),
    })

    let result: string | undefined
    // The test polls `result` rather than await the call, so on a call that waits for the refresh
    // it fails at the poll, and does not hang until the test's timeout.
    void accounts.backend
      .fetch({
        id,
        init: { signal: controller.signal },
        url: `${url}/me`,
      })
      .then(
        (response) => (result = String(response?.status)),
        (error: Error) => (result = `${error.name}: ${error.message}`),
      )
    await expect.poll(() => requests.length).toBe(1)
    controller.abort()
    await expect.poll(() => result).toBeDefined()
    release()
    const read = await accounts.backend.get({ id })
    const accessToken = read?.method === 'tempo-id' ? read.accessToken : read

    expect({ accessToken, requests, result }).toMatchInlineSnapshot(`
      {
        "accessToken": "access-token-2",
        "requests": [
          "POST /oauth2/token",
        ],
        "result": "AbortError: This operation was aborted",
      }
    `)
  })

  test('rejects with invalid_dpop_proof, sends no refresh, and keeps the session, when another DPoP key binds its tokens', async () => {
    const store = Store.memory()
    const accounts = Accounts.create({
      clientId: 'https://app.example.com',
      dpop: await Dpop.create(),
      plugins: [backend({ store })],
      url: 'http://127.0.0.1:9',
    })
    const { id } = await accounts.backend.save({
      session: {
        ...session({ expiresAt: 0, expiry: 60, refreshToken: 'refresh-token' }),
        accessToken: boundToken(await Dpop.create()),
      },
    })

    // Nothing listens at the URL, so a refresh that the instance sends rejects with a network error,
    // which ends the session.
    const error = await accounts.backend
      .get({ id })
      .catch((error: unknown) => error)

    expect(error).toBeInstanceOf(Accounts.RequestError)
    expect({
      code: (error as Accounts.RequestError).code,
      message: (error as Accounts.RequestError).message,
      reason: (error as Accounts.RequestError).reason,
      status: (error as Accounts.RequestError).status,
    }).toMatchInlineSnapshot(`
      {
        "code": "invalid_dpop_proof",
        "message": "Invalid DPoP key: another DPoP key binds the access token. Set \`dpop\` to the key that bound it, or sign in again.",
        "reason": "invalid_dpop_proof",
        "status": 400,
      }
    `)
    expect(
      Boolean(await store.getItem(`tempo-id:session:${id}`)),
    ).toMatchInlineSnapshot(`true`)
  })

  test('get, fetch, and end return no session, and write and delete nothing, for the session name of an instance that shares the store', async () => {
    const memory = Store.memory()
    const calls: string[] = []
    const store = Store.from({
      getItem: (key) => {
        calls.push(`getItem ${key}`)
        return memory.getItem(key)
      },
      removeItem: (key) => {
        calls.push(`removeItem ${key}`)
        return memory.removeItem(key)
      },
      setItem: (key, value, options) => {
        calls.push(`setItem ${key}`)
        return memory.setItem(key, value, options)
      },
    })
    // The name of an instance's own session follows the prefix of a backend's session keys.
    const id = '["http://127.0.0.1:9","https://app.example.com",42431]'
    await memory.setItem(`tempo-id:session:${id}`, { state: {}, version: 0 })
    const accounts = instance({ store })

    const results = [
      await accounts.backend.get({ id }),
      await accounts.backend.fetch({ id, url: 'http://127.0.0.1:9/me' }),
      await accounts.backend.end({ id }),
    ]

    expect(results).toMatchInlineSnapshot(`
      [
        undefined,
        undefined,
        undefined,
      ]
    `)
    expect(calls).toMatchInlineSnapshot(`
      [
        "getItem tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]",
        "getItem tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]",
        "getItem tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]",
      ]
    `)
    expect(await memory.getItem(`tempo-id:session:${id}`))
      .toMatchInlineSnapshot(`
      {
        "state": {},
        "version": 0,
      }
    `)
  })

  test('get returns, and end revokes and deletes, a session that an earlier release stored under an ID of standard Base64', async () => {
    const store = Store.memory()
    const accounts = instance({ store })
    const saved = await accounts.backend.save({
      session: session({ expiry: 60, refreshToken: 'refresh-token' }),
    })
    // An earlier release stored a session under any `id`.
    const id = 'a+b/c='
    await store.setItem(
      `tempo-id:session:${id}`,
      await store.getItem(`tempo-id:session:${saved.id}`),
    )

    const restored = await accounts.backend.get({ id })
    // Nothing listens at the URL, so the revocation fails, and the session stays.
    const revocation = await accounts.backend.end({ id }).then(
      () => 'ended',
      (error: unknown) =>
        error instanceof Accounts.RequestError ? error.code : error,
    )
    const kept = Boolean(await store.getItem(`tempo-id:session:${id}`))
    await accounts.backend.end({ id, revoke: false })

    expect({
      deleted: (await store.getItem(`tempo-id:session:${id}`)) === undefined,
      kept,
      restored: restored?.id,
      revocation,
    }).toMatchInlineSnapshot(`
      {
        "deleted": true,
        "kept": true,
        "restored": "a+b/c=",
        "revocation": "server_error",
      }
    `)
  })

  test('save and start store a session or a redirect only under an ID of 1 to 128 characters of URL-safe Base64', async () => {
    const store = Store.memory()
    const accounts = instance({ store })
    const longest = `${'a'.repeat(63)}-_${'Z9'.repeat(31)}0`
    const ids = [longest, `${longest}0`, '', 'a:b', '["a"]']
    const refusal = (error: unknown) =>
      error instanceof Accounts.RequestError
        ? `${error.code} ${error.field}`
        : (error as Error).name

    const results = await Promise.all(
      ids.map((id) =>
        Promise.all([
          accounts.backend
            .save({ id, session: session({ expiry: 60 }) })
            .then(() => 'saved', refusal),
          accounts.backend
            .start({
              accessKey: false,
              id,
              redirectUri: 'https://app.example.com/callback',
            })
            .then(() => 'started', refusal),
        ]),
      ),
    )
    const stored = await Promise.all(
      ids.map(async (id) => [
        (await store.getItem(`tempo-id:session:${id}`)) !== undefined,
        (await store.getItem(`tempo-id:pending:${id}`)) !== undefined,
      ]),
    )

    expect(results).toMatchInlineSnapshot(`
      [
        [
          "saved",
          "started",
        ],
        [
          "invalid_request id",
          "invalid_request id",
        ],
        [
          "invalid_request id",
          "invalid_request id",
        ],
        [
          "invalid_request id",
          "invalid_request id",
        ],
        [
          "invalid_request id",
          "invalid_request id",
        ],
      ]
    `)
    expect(stored).toMatchInlineSnapshot(`
      [
        [
          true,
          true,
        ],
        [
          false,
          false,
        ],
        [
          false,
          false,
        ],
        [
          false,
          false,
        ],
        [
          false,
          false,
        ],
      ]
    `)
  })

  test('start offers no guest on an instance with `guest`, since no backend sign-in starts a guest session', async () => {
    const accounts = Accounts.create({
      clientId: 'https://app.example.com',
      guest: true,
      plugins: [backend({ store: Store.memory() })],
      url: 'http://127.0.0.1:9',
    })

    const { url } = await accounts.backend.start({
      accessKey: false,
      par: false,
      redirectUri: 'https://app.example.com/callback',
    })

    expect(new URL(url).searchParams.get('guest')).toMatchInlineSnapshot(`null`)
  })

  test('complete redeems the callback of a sealed start through `sealed` once, also on another instance of the store, with no pending entry', async () => {
    const store = Store.memory()
    // Two instances share the store, as replicas or a restarted object do.
    const [first, second] = [0, 1].map(() =>
      Accounts.create({
        clientId: 'https://app.example.com',
        plugins: [
          backend({ secret: 'a-secret-of-at-least-32-characters!', store }),
        ],
        url: 'http://127.0.0.1:9',
      }),
    )
    const { id, sealed, url } = await first!.backend.start({
      accessKey: false,
      par: false,
      redirectUri: 'https://app.example.com/callback',
    })
    const state = new URL(url).searchParams.get('state')

    // The browser sends the callback twice, such as at a reload, with the same cookie.
    const errors = []
    for (const accounts of [first!, second!])
      errors.push(
        await accounts.backend
          .complete({
            id,
            sealed,
            url: `https://app.example.com/callback?code=1&state=${state}`,
          })
          .then(
            () => undefined,
            (error: Accounts.RequestError) => [error.name, error.code],
          ),
      )

    expect({
      errors,
      stored: await store.getItem(`tempo-id:pending:${id}`),
    }).toMatchInlineSnapshot(`
      {
        "errors": [
          [
            "Accounts.RequestError",
            "server_error",
          ],
          [
            "Accounts.PendingNotFoundError",
            undefined,
          ],
        ],
        "stored": undefined,
      }
    `)
  })

  test('start names the organization in the authorization request of a sealed start without an access key', async () => {
    const accounts = Accounts.create({
      clientId: 'https://app.example.com',
      plugins: [
        backend({
          secret: 'a-secret-of-at-least-32-characters!',
          store: Store.memory(),
        }),
      ],
      url: 'http://127.0.0.1:9',
    })

    const { sealed, url } = await accounts.backend.start({
      accessKey: false,
      organization: 'org_7Hq2LmN9pR4sT6vW8xY0zA1b',
      par: false,
      redirectUri: 'https://app.example.com/callback',
    })

    expect({
      organization: new URL(url).searchParams.get('organization'),
      sealed: typeof sealed,
    }).toMatchInlineSnapshot(`
      {
        "organization": "org_7Hq2LmN9pR4sT6vW8xY0zA1b",
        "sealed": "string",
      }
    `)
  })

  test('complete redeems no sealed start of another app with the same secret, and sends no request', async () => {
    const secret = 'a-secret-of-at-least-32-characters!'
    const [first, second] = [
      'https://a.example.com',
      'https://b.example.com',
    ].map((clientId) =>
      Accounts.create({
        clientId,
        plugins: [backend({ secret, store: Store.memory() })],
        url: 'http://127.0.0.1:9',
      }),
    )
    const { id, sealed, url } = await first!.backend.start({
      accessKey: false,
      par: false,
      redirectUri: 'https://a.example.com/callback',
    })
    const state = new URL(url).searchParams.get('state')

    const error = await second!.backend
      .complete({
        id,
        sealed,
        url: `https://a.example.com/callback?code=1&state=${state}`,
      })
      .then(
        () => undefined,
        (error: Error) => error.name,
      )

    expect(error).toMatchInlineSnapshot(`"Accounts.PendingNotFoundError"`)
  })

  test('complete names the lifetime of a sign-in with `funding` in Accounts.PendingNotFoundError after a denial', async () => {
    const accounts = Accounts.create({
      clientId: 'https://app.example.com',
      plugins: [backend({ store: Store.memory() })],
      url: 'http://127.0.0.1:9',
    })
    const { id, url } = await accounts.backend.start({
      accessKey: false,
      funding: { amount: '5' },
      par: false,
      redirectUri: 'https://app.example.com/callback',
    })
    const state = new URL(url).searchParams.get('state')
    const callback = `https://app.example.com/callback?error=access_denied&state=${state}`

    const denied = await accounts.backend.complete({ id, url: callback }).then(
      () => undefined,
      (error: Accounts.RequestError) => error.code,
    )
    const again = await accounts.backend.complete({ id, url: callback }).then(
      () => undefined,
      (error: Error) => error.message,
    )

    expect(denied).toMatchInlineSnapshot(`"access_denied"`)
    expect(again).toMatchInlineSnapshot(
      `"No sign-in in progress for this session ID, or it started more than 10 minutes ago, or 20 with a funding hint. Start the sign-in again."`,
    )
  })

  test('complete redeems no callback of a redirect in progress under an ID that is no session ID', async () => {
    const store = Store.memory()
    const accounts = instance({ store })
    const { id, url } = await accounts.backend.start({
      accessKey: false,
      redirectUri: 'https://app.example.com/callback',
    })
    const state = new URL(url).searchParams.get('state')
    // A redirect in progress under an ID that an earlier release accepted.
    await store.setItem(
      'tempo-id:pending:a:b',
      await store.getItem(`tempo-id:pending:${id}`),
    )

    const error = await accounts.backend
      .complete({
        id: 'a:b',
        url: `https://app.example.com/callback?code=1&state=${state}`,
      })
      .then(
        () => undefined,
        (error: Error) => error.name,
      )

    expect(error).toMatchInlineSnapshot(`"Accounts.PendingNotFoundError"`)
  })

  test("complete redeems no code of another Tempo ID deployment's redirect in a shared store, sends no request, and keeps the redirect for its own instance", async () => {
    const store = Store.memory()
    const requests: string[] = []
    const [own, other] = ['http://127.0.0.1:9', 'http://127.0.0.2:9'].map(
      (url) =>
        Accounts.create({
          clientId: 'https://app.example.com',
          fetch: (input, init) => {
            requests.push(new URL(String(input)).origin)
            return globalThis.fetch(input, init)
          },
          plugins: [backend({ store })],
          url,
        }),
    )
    const { id, url } = await own!.backend.start({
      accessKey: false,
      par: false,
      redirectUri,
    })
    const state = new URL(url).searchParams.get('state')
    const callback = `${redirectUri}?code=1&state=${state}`

    const error = await other!.backend.complete({ id, url: callback }).then(
      () => undefined,
      (error: Error) => error.name,
    )
    const kept = (await store.getItem(`tempo-id:pending:${id}`)) !== undefined

    expect({ error, kept, requests }).toMatchInlineSnapshot(`
      {
        "error": "Accounts.PendingNotFoundError",
        "kept": true,
        "requests": [],
      }
    `)
  })

  test("complete redeems no callback of another app's redirect in a shared store, sends no request, and keeps the redirect for its own instance", async () => {
    const store = Store.memory()
    const requests: string[] = []
    const [own, other] = ['https://a.example.com', 'https://b.example.com'].map(
      (clientId) =>
        Accounts.create({
          clientId,
          fetch: (input, init) => {
            requests.push(`${clientId} ${new URL(String(input)).pathname}`)
            return globalThis.fetch(input, init)
          },
          plugins: [backend({ store })],
          url: 'http://127.0.0.1:9',
        }),
    )
    const { id, url } = await own!.backend.start({
      accessKey: false,
      par: false,
      redirectUri: 'https://a.example.com/callback',
    })
    const state = new URL(url).searchParams.get('state')

    const errors = []
    for (const query of [
      `error=access_denied&state=${state}`,
      `code=1&state=${state}`,
    ])
      errors.push(
        await other!.backend
          .complete({ id, url: `https://b.example.com/callback?${query}` })
          .then(
            () => undefined,
            (error: Error) => error.name,
          ),
      )
    const kept = (await store.getItem(`tempo-id:pending:${id}`)) !== undefined
    // Nothing listens at the URL, so the redemption of its own instance rejects without a response.
    const ownError = await own!.backend
      .complete({
        id,
        url: `https://a.example.com/callback?code=1&state=${state}`,
      })
      .then(
        () => undefined,
        (error: Error) => error.name,
      )

    expect({ errors, kept, ownError, requests }).toMatchInlineSnapshot(`
      {
        "errors": [
          "Accounts.PendingNotFoundError",
          "Accounts.PendingNotFoundError",
        ],
        "kept": true,
        "ownError": "Accounts.RequestError",
        "requests": [
          "https://a.example.com /oauth2/token",
        ],
      }
    `)
  })

  test('complete redeems the code of a redirect in progress that names no Tempo ID issuer', async () => {
    const store = Store.memory()
    const requests: string[] = []
    const accounts = Accounts.create({
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        requests.push(new URL(String(input)).pathname)
        return globalThis.fetch(input, init)
      },
      plugins: [backend({ store })],
      url: 'http://127.0.0.1:9',
    })
    const { id, url } = await accounts.backend.start({
      accessKey: false,
      par: false,
      redirectUri,
    })
    const state = new URL(url).searchParams.get('state')
    const stored = (await store.getItem(`tempo-id:pending:${id}`)) as {
      pending: { issuer?: string | undefined }
    }
    delete stored.pending.issuer
    await store.setItem(`tempo-id:pending:${id}`, stored)

    const error = await accounts.backend
      .complete({ id, url: `${redirectUri}?code=1&state=${state}` })
      .then(
        () => undefined,
        (error: Error) => error.name,
      )

    // Nothing listens at the URL, so the redemption rejects without a response.
    expect({ error, requests }).toMatchInlineSnapshot(`
      {
        "error": "Accounts.RequestError",
        "requests": [
          "/oauth2/token",
        ],
      }
    `)
  })

  test('get reads no session that an instance of another client ID stored in a shared store, and keeps it', async () => {
    const store = Store.memory()
    const [own, other] = [
      'https://app.example.com',
      'https://other.example.com',
    ].map((clientId) =>
      Accounts.create({
        clientId,
        plugins: [backend({ store })],
        url: 'http://127.0.0.1:9',
      }),
    )
    const { id } = await own!.backend.save({
      session: session({ expiry: 60 }),
    })
    const request = (origin: string) =>
      new Request(`${origin}/me`, {
        headers: { cookie: `__Host-tempo-id.sid=${id}` },
      })

    const read = await other!.session.get(request('https://other.example.com'))
    const kept = await own!.session.get(request('https://app.example.com'))

    expect({
      kept: kept?.method === 'tempo-id' && kept.user.id,
      read,
    }).toMatchInlineSnapshot(`
      {
        "kept": "user_1",
        "read": undefined,
      }
    `)
  })

  test("get sends no refresh of a session that another Tempo ID deployment's instance stored in a shared store, and keeps it", async () => {
    const store = Store.memory()
    const requests: string[] = []
    const own = instance({ store })
    const other = Accounts.create({
      clientId: 'https://app.example.com',
      fetch: (input, init) => {
        requests.push(new URL(String(input)).origin)
        return globalThis.fetch(input, init)
      },
      plugins: [backend({ store })],
      url: 'http://127.0.0.2:9',
    })
    // The access token expires within the refresh margin, so a read refreshes it.
    const { id } = await own.backend.save({
      session: session({
        expiresAt: Date.now() + 10_000,
        expiry: 60,
        refreshToken: 'refresh-token',
      }),
    })

    const read = await other.backend.get({ id })
    const kept = (await store.getItem(`tempo-id:session:${id}`)) as
      | { refreshToken?: string | undefined }
      | undefined

    expect({
      kept: kept?.refreshToken,
      read,
      requests,
    }).toMatchInlineSnapshot(`
      {
        "kept": "refresh-token",
        "read": undefined,
        "requests": [],
      }
    `)
  })

  test('get reads a session of an earlier release only at the client ID of its access token, also with a `clientId` that the app added', async () => {
    const store = Store.memory()
    const [own, other] = [
      'https://app.example.com',
      'https://other.example.com',
    ].map((clientId) =>
      Accounts.create({
        clientId,
        plugins: [backend({ store })],
        url: 'http://127.0.0.1:9',
      }),
    )
    const part = (value: unknown) =>
      Base64.fromString(JSON.stringify(value), { pad: false, url: true })
    const { id } = await own!.backend.save({
      session: {
        ...session({ expiry: 60 }),
        accessToken: [
          part({ alg: 'RS256', typ: 'at+jwt' }),
          part({ client_id: 'https://app.example.com', sub: 'user_1' }),
          'signature',
        ].join('.'),
      },
    })
    // An earlier release records no owner beside the session, and keeps each property that the app
    // added to it, such as its own `clientId`.
    const { owner: _, ...earlier } = (await store.getItem(
      `tempo-id:session:${id}`,
    )) as Record<string, unknown>
    await store.setItem(`tempo-id:session:${id}`, {
      ...earlier,
      clientId: 'tenant_1',
    })

    const [read, kept] = await Promise.all([
      other!.backend.get({ id }),
      own!.backend.get({ id }),
    ])

    expect({
      kept: kept?.method === 'tempo-id' && kept.user.id,
      read,
    }).toMatchInlineSnapshot(`
      {
        "kept": "user_1",
        "read": undefined,
      }
    `)
  })

  test('complete redeems the code of a redirect in progress once for concurrent callbacks of two processes that share a store', async () => {
    const database = new PGlite()
    // Each process holds its own client of the same table.
    const [first, second] = [0, 1].map(() =>
      instance({
        store: Store.postgres({
          query: (text, values) => database.query(text, [...values]),
        }),
      }),
    )
    const { id, url } = await first!.backend.start({
      accessKey: false,
      redirectUri,
    })
    const state = new URL(url).searchParams.get('state')
    const callback = `${redirectUri}?code=1&state=${state}`

    const errors = await Promise.all(
      [first!, second!].map((accounts) =>
        accounts.backend.complete({ id, url: callback }).then(
          () => undefined,
          (error: Error) => error.name,
        ),
      ),
    )

    // Nothing listens at the URL, so the one redemption rejects without a response.
    expect(errors.toSorted((a, b) => String(a).localeCompare(String(b))))
      .toMatchInlineSnapshot(`
      [
        "Accounts.PendingNotFoundError",
        "Accounts.RequestError",
      ]
    `)
  })

  test('refuses a relative callback URL as invalid_request, before any request, and quotes none of its code', async () => {
    const accounts = instance({ store: Store.memory() })
    const code = 'SplxlOBeZQQYbYS6WxSbIA'
    const { id, url } = await accounts.backend.start({
      accessKey: false,
      redirectUri: 'https://app.example.com/callback',
    })
    const state = new URL(url).searchParams.get('state')

    const error = (await accounts.backend
      .complete({ id, url: `/callback?code=${code}&state=${state}` })
      .then(
        () => undefined,
        (error: unknown) => error,
      )) as Error

    expect({
      code: error instanceof Accounts.RequestError ? error.code : undefined,
      field: error instanceof Accounts.RequestError ? error.field : undefined,
      name: error.name,
      quoted: [error.message, error.stack, ...Object.values(error)].some(
        (value) => String(value).includes(code),
      ),
    }).toMatchInlineSnapshot(`
      {
        "code": "invalid_request",
        "field": "url",
        "name": "Accounts.RequestError",
        "quoted": false,
      }
    `)
  })

  test('refuses a relative callback URL and a non-session ID before calling sessions.complete', async () => {
    const calls: string[] = []
    const store = Store.memory()
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      plugins: [
        backend({
          sessions: (app) => {
            const real = BackendSessions.create(Accounts.from(app), {
              shared: true,
              store,
            })
            return {
              ...real,
              complete: (options) => {
                calls.push(options.id)
                return real.complete(options)
              },
            }
          },
        }),
      ],
      url: 'http://127.0.0.1:9',
    })

    const badUrl = await accounts.backend
      .complete({ id: 'unknown-session', url: '/callback?code=1&state=s' })
      .catch((error: Accounts.RequestError) => ({
        code: error.code,
        field: error.field,
        name: error.name,
        status: error.status,
      }))
    const badId = await accounts.backend
      .complete({
        id: 'bad id',
        url: 'https://app.example.com/callback?code=1&state=s',
      })
      .catch((error: Error) => error.name)

    expect({ badId, badUrl, calls }).toMatchInlineSnapshot(`
      {
        "badId": "Accounts.PendingNotFoundError",
        "badUrl": {
          "code": "invalid_request",
          "field": "url",
          "name": "Accounts.RequestError",
          "status": 400,
        },
        "calls": [],
      }
    `)
  })

  test.for([
    [{ amount: '-1' }, 'funding.amount'],
    [{ amount: '0' }, 'funding.amount'],
    [{ amount: 'ten' }, 'funding.amount'],
    [{ amount: '10', currency: 'usd' }, 'funding.currency'],
    [{ amount: '10', token: '' }, 'funding.token'],
    [{ amount: 10 as never }, 'funding.amount'],
    [{ amount: '10', token: null as never }, 'funding.token'],
  ] as const)(
    'refuses the funding hint %o before Tempo ID, as invalid_field with the field %s, and stores no pending sign-in',
    async ([funding, field]) => {
      const store = Store.memory()
      const accounts = instance({ store })

      const error = await accounts.backend
        .start({ accessKey: false, funding, id: 'session_1', redirectUri })
        .then(
          (started) => new URL(started.url).origin,
          (error: unknown) => error,
        )

      expect(error).toBeInstanceOf(Accounts.RequestError)
      expect({
        field: (error as Accounts.RequestError).field,
        reason: (error as Accounts.RequestError).reason,
        status: (error as Accounts.RequestError).status,
      }).toEqual({ field, reason: 'invalid_field', status: 0 })
      expect(
        await store.getItem('tempo-id:pending:session_1'),
      ).toMatchInlineSnapshot(`undefined`)
    },
  )

  test('sends a funding hint of 18 decimals, which Tempo ID takes', async () => {
    const accounts = instance({ store: Store.memory() })

    const { url } = await accounts.backend.start({
      accessKey: false,
      funding: { amount: '10.000000000000000001', currency: 'EUR' },
      redirectUri,
    })

    expect(
      [...new URL(url).searchParams].filter(([name]) =>
        name.startsWith('funding_'),
      ),
    ).toMatchInlineSnapshot(`
      [
        [
          "funding_currency",
          "EUR",
        ],
        [
          "funding_hint",
          "10.000000000000000001",
        ],
      ]
    `)
  })

  test('sends loginHint and prompt as login_hint and prompt of the authorization request', async () => {
    const accounts = instance({ store: Store.memory() })

    const { url } = await accounts.backend.start({
      accessKey: false,
      loginHint: 'user@example.com',
      par: false,
      prompt: 'login',
      redirectUri,
    })
    const search = new URL(url).searchParams

    expect(search.get('login_hint')).toMatchInlineSnapshot(`"user@example.com"`)
    expect(search.get('prompt')).toMatchInlineSnapshot(`"login"`)
  })

  test('requests no default access key with prompt=none, and rejects an explicit one before it stores a pending sign-in', async () => {
    const store = Store.memory()
    const accounts = instance({ store })

    const { url } = await accounts.backend.start({
      par: false,
      prompt: 'none',
      redirectUri,
    })
    const error = await accounts.backend
      .start({
        accessKey: { expiry: 3600 },
        id: 'session_1',
        par: false,
        prompt: 'none',
        redirectUri,
      })
      .then(
        (started) => started.url,
        (error: unknown) => error,
      )

    expect([...new URL(url).searchParams.keys()]).toMatchInlineSnapshot(`
      [
        "client_id",
        "code_challenge",
        "code_challenge_method",
        "prompt",
        "redirect_uri",
        "response_type",
        "scope",
        "state",
      ]
    `)
    expect(error).toMatchInlineSnapshot(
      `[Error: Invalid \`accessKey\`: \`prompt: "none"\` shows no approval page, so it requests no access key. Remove \`accessKey\`, or remove \`prompt\`.]`,
    )
    expect(
      await store.getItem('tempo-id:pending:session_1'),
    ).toMatchInlineSnapshot(`undefined`)
  })

  test('throws RedirectUriRequiredError from start without a redirect URI outside a page, and stores no pending sign-in', async () => {
    const store = Store.memory()
    const accounts = instance({ store })

    const error = await accounts.backend
      .start({ accessKey: false, id: 'session_1' })
      .then(
        (started) => started.url,
        (error: unknown) => error,
      )

    expect(error).toBeInstanceOf(Accounts.RedirectUriRequiredError)
    expect(error).toMatchInlineSnapshot(
      `[Accounts.RedirectUriRequiredError: Missing redirect URI: outside a browser, no page origin can serve as the redirect URI. Pass \`redirectUri\`, one of the app's registered redirect URIs.]`,
    )
    expect(
      await store.getItem('tempo-id:pending:session_1'),
    ).toMatchInlineSnapshot(`undefined`)
  })

  test('disconnect throws Accounts.RequestError with status 0 without a response and keeps the session', async () => {
    const store = Store.memory()
    const accounts = instance({ store })
    const { id } = await accounts.backend.save({
      session: session({ expiry: 3600 }),
    })

    const error = await accounts.backend
      .disconnect({ id })
      .catch((caught: unknown) =>
        caught instanceof Accounts.RequestError
          ? {
              caused: caught.cause instanceof Error,
              code: caught.code,
              name: caught.name,
              status: caught.status,
            }
          : { name: (caught as Error).name },
      )
    const kept = await accounts.backend.get({ id })

    expect({ error, kept: kept !== undefined }).toMatchInlineSnapshot(`
      {
        "error": {
          "caused": true,
          "code": "server_error",
          "name": "Accounts.RequestError",
          "status": 0,
        },
        "kept": true,
      }
    `)
  })

  test('disconnect reads Authorization case-insensitively to keep a newer session', async () => {
    const token = (iat: number) =>
      [
        'e30',
        Base64.fromString(JSON.stringify({ iat }), { pad: false, url: true }),
        'sig',
      ].join('.')
    const olderToken = token(1_800_000_000)
    const newerToken = token(1_800_000_010)
    const store = Store.memory()
    let id = ''
    const server = Http.createServer((request, response) => {
      request.resume()
      // Replace the session under the same ID with newer tokens while disconnect is in flight.
      accounts.backend
        .save({
          id,
          session: {
            ...session({ expiry: 3600 }),
            accessToken: newerToken,
          },
        })
        .then(() => {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ remaining: [] }))
        })
        .catch(() => {
          response.writeHead(500).end()
        })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    )
    const { port } = server.address() as AddressInfo
    const url = `http://127.0.0.1:${port}`
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      plugins: [
        backend({
          sessions: (app) => {
            const real = BackendSessions.create(Accounts.from(app), {
              shared: true,
              store,
            })
            return {
              complete: (options) => real.complete(options),
              end: (options) => real.end(options),
              get: (options) => real.get(options),
              async headers(options) {
                const headers = await real.headers(options)
                if (!headers) return undefined
                const { authorization, ...rest } = headers
                return authorization
                  ? { ...rest, Authorization: authorization }
                  : rest
              },
              issue: (options) => real.issue(options),
              save: (options) => real.save(options),
              start: (options) => real.start(options),
              take: (options) => real.take(options),
            }
          },
        }),
      ],
      url,
    })
    ;({ id } = await accounts.backend.save({
      session: {
        ...session({ expiry: 3600 }),
        accessToken: olderToken,
      },
    }))

    const result = await accounts.backend.disconnect({ id })
    const kept = await accounts.backend.get({ id })

    expect({
      keptNewer:
        !!kept && 'accessToken' in kept && kept.accessToken === newerToken,
      result,
    }).toMatchInlineSnapshot(`
      {
        "keptNewer": true,
        "result": {
          "remaining": [],
        },
      }
    `)
  })
})

describe('session.get', () => {
  test('reads an access token of the Authorization header only with accessToken, and only without a session cookie', async () => {
    const store = Store.memory()
    const [plain, verifying] = [false, true].map((accessToken) =>
      Accounts.create({
        clientId: 'https://app.example.com',
        plugins: [backend({ store, ...(accessToken ? { accessToken } : {}) })],
        url: 'http://127.0.0.1:9',
      }),
    )
    const { id } = await plain!.backend.save({
      session: session({ expiry: 60 }),
    })
    const request = (authorization: string, cookie?: string) =>
      new Request('https://app.example.com/v1/me', {
        headers: { authorization, ...(cookie ? { cookie } : {}) },
      })
    // A token that names a key of the issuer's key set, which the verifier fetches before it checks
    // the signature.
    const jwt = [
      { alg: 'RS256', kid: 'key_1', typ: 'at+jwt' },
      { sub: 'user_1' },
    ]
      .map((part) =>
        Base64.fromString(JSON.stringify(part), { pad: false, url: true }),
      )
      .concat('signature')
      .join('.')

    const results = await Promise.all([
      plain!.session.get(request(`Bearer ${jwt}`)),
      verifying!.session.get(request('Bearer sk-tempo-1')),
      verifying!.session
        .get(request(`Bearer ${jwt}`, `__Host-tempo-id.sid=${id}`))
        .then((session) => session?.method),
      // Nothing serves the issuer's key set, so a token that parses waits on an outage.
      verifying!.session
        .get(request(`DPoP ${jwt}`))
        .catch((error: Accounts.RequestError) => [error.name, error.status]),
    ])

    expect(results).toMatchInlineSnapshot(`
      [
        undefined,
        undefined,
        "tempo-id",
        [
          "Accounts.RequestError",
          0,
        ],
      ]
    `)
  })

  test('consumes a matching sealed refusal so a resubmitted seal with a code sends no token request', async () => {
    let fetches = 0
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      clientSecret: 'secret',
      fetch(...args) {
        fetches += 1
        return globalThis.fetch(...args)
      },
      plugins: [
        backend({
          secret: 'a-secret-of-at-least-32-characters!',
          store: Store.memory(),
        }),
      ],
      redirectUri: 'https://app.example.com/callback',
      url: 'http://127.0.0.1:9',
    })

    const started = await accounts.backend.start({
      accessKey: false,
      par: false,
      prompt: 'none',
    })
    const state = new URL(started.url).searchParams.get('state')!

    const mismatched = await accounts.backend
      .complete({
        id: started.id,
        sealed: started.sealed,
        url: 'https://app.example.com/callback?code=1&state=wrong',
      })
      .catch((error: unknown) => error)
    const refused = await accounts.backend
      .complete({
        id: started.id,
        sealed: started.sealed,
        url: `https://app.example.com/callback?error=login_required&state=${state}`,
      })
      .catch((error: unknown) => error)
    const replayed = await accounts.backend
      .complete({
        id: started.id,
        sealed: started.sealed,
        url: `https://app.example.com/callback?code=1&state=${state}`,
      })
      .catch((error: unknown) => error)

    expect({
      fetches,
      mismatched:
        mismatched instanceof Accounts.RequestError
          ? `${mismatched.code} ${mismatched.field}`
          : mismatched,
      refused:
        refused instanceof Accounts.RequestError ? refused.code : refused,
      replayed: replayed instanceof Accounts.PendingNotFoundError,
    }).toMatchInlineSnapshot(`
      {
        "fetches": 0,
        "mismatched": "invalid_request state",
        "refused": "login_required",
        "replayed": true,
      }
    `)
  })
})

/** Returns an unsigned access token whose `cnf.jkt` names `dpop`, as a DPoP token of Tempo ID's does. */
function boundToken(dpop: Dpop.Dpop, claims: Record<string, unknown> = {}) {
  const part = (value: unknown) =>
    Base64.fromString(JSON.stringify(value), { pad: false, url: true })
  return [
    part({ alg: 'ES256', typ: 'at+jwt' }),
    part({ ...claims, cnf: { jkt: Dpop.thumbprint(dpop) } }),
    'signature',
  ].join('.')
}

/** Returns an instance of a backend whose sessions live in `store`, at a URL where nothing listens. */
function instance(options: { store: Store.Store }) {
  return Accounts.create({
    clientId: 'https://app.example.com',
    plugins: [backend({ store: options.store })],
    url: 'http://127.0.0.1:9',
  })
}

/**
 * Returns a session whose access key expires `expiry` seconds from now, with a signed key
 * authorization, and an access token that holds for an hour unless `expiresAt` says otherwise.
 */
function session(options: {
  expiresAt?: number | undefined
  expiry: number
  refreshToken?: string | undefined
}) {
  const owner = Secp256k1.randomPrivateKey()
  const privateKey = Secp256k1.randomPrivateKey()
  const authorization = KeyAuthorization.from({
    address: Address.fromPublicKey(Secp256k1.getPublicKey({ privateKey })),
    chainId: 42431n,
    expiry: Math.floor(Date.now() / 1000) + options.expiry,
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
      chainId: 42431,
      keyAuthorization: KeyAuthorization.toRpc(
        KeyAuthorization.from(authorization, { signature }),
      ),
      privateKey,
    },
    accessToken: 'access-token',
    expiresAt: options.expiresAt ?? Date.now() + 60 * 60 * 1000,
    ...(options.refreshToken ? { refreshToken: options.refreshToken } : {}),
    user: { email: 'user@example.com', id: 'user_1' },
  })
}

/** Starts a server on a free port of `127.0.0.1` until the test ends, and returns its origin. */
async function listen(handler: Http.RequestListener) {
  const server = Http.createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(
    () => new Promise<void>((resolve) => server.close(() => resolve())),
  )
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

/**
 * Runs the module of `lines` in Workers at the compatibility date 2025-01-01 until the test ends.
 * Imports resolve from this folder.
 */
async function worker(lines: readonly string[]) {
  const output = await Esbuild.build({
    bundle: true,
    conditions: ['workerd', 'worker', 'browser'],
    external: ['cloudflare:workers'],
    format: 'esm',
    logLevel: 'silent',
    platform: 'browser',
    stdin: {
      contents: lines.join('\n'),
      loader: 'ts',
      resolveDir: import.meta.dirname,
    },
    write: false,
  })
  const miniflare = new Miniflare(
    convertV4MiniflareOptions({
      compatibilityDate: '2025-01-01',
      compatibilityFlags: ['nodejs_compat'],
      modules: true,
      script: output.outputFiles[0]!.text,
    }),
  )
  onTestFinished(() => miniflare.dispose())
  return miniflare
}
