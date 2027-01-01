/**
 * Runs the logout index of a backend's sessions on a store that two replicas share, without a
 * server.
 * @module
 */
import { PGlite } from '@electric-sql/pglite'
import * as Esbuild from 'esbuild'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import * as Fs from 'node:fs/promises'
import * as Http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as Os from 'node:os'
import * as Path from 'node:path'
import * as Consumers from 'node:stream/consumers'
import { Base64 } from 'ox'
import { describe, expect, onTestFinished, test } from 'vite-plus/test'
import {
  createActor,
  fromPromise,
  initialTransition,
  transition,
  waitFor,
} from 'xstate'
import { getShortestPaths } from 'xstate/graph'
import * as Accounts from '../Accounts.js'
import * as Session from '../Session.js'
import * as Store from '../Store.js'
import * as WorkersKv from '../stores/WorkersKv.js'
import * as BackendSessions from './BackendSessions.js'
import * as Dpop from './Dpop.js'

describe('BackendSessions.create', () => {
  test('keeps a session ended that another replica ends at a logout token while a refresh of it reads the store', async () => {
    const requests: string[] = []
    // Tempo ID answers each refresh with new tokens.
    const server = Http.createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`)
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({
          access_token: 'access-token-2',
          expires_in: 3600,
          refresh_token: 'refresh-token-2',
          token_type: 'Bearer',
        }),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    )
    const { port } = server.address() as AddressInfo
    const database = new PGlite()
    onTestFinished(() => database.close())
    const query = (text: string, values: readonly unknown[]) =>
      database.query(text, [...values])
    const auth = Accounts.create({
      clientId: 'https://app.example.com',
      url: `http://127.0.0.1:${port}`,
    }).config
    const b = BackendSessions.create(auth, {
      shared: true,
      store: Store.postgres({ query }),
    })
    const id = 'session_1'
    // The first read of the session after the refresh's request returns its row once the other
    // replica's end landed, as a reply that the database sent before the end's deletion.
    let ending: Promise<unknown> | undefined
    const a = BackendSessions.create(auth, {
      shared: true,
      store: Store.postgres({
        async query(text, values) {
          const result = await query(text, values)
          if (
            requests.length > 0 &&
            !ending &&
            text.startsWith('select value') &&
            values[0] === `tempo-id:session:${id}`
          ) {
            ending = b.end({
              id,
              issuedAt: Date.now(),
              revoke: false,
              sid: 'sid_1',
            })
            await ending
          }
          return result
        },
      }),
    })
    const part = (value: unknown) =>
      Base64.fromString(JSON.stringify(value), { pad: false, url: true })
    await a.save({
      id,
      session: Session.from({
        accessToken: 'access-token',
        expiresAt: Date.now(),
        idToken: [
          part({ alg: 'RS256' }),
          part({ sid: 'sid_1' }),
          'signature',
        ].join('.'),
        refreshToken: 'refresh-token',
        user: { email: 'user@example.com', id: 'user_1' },
      }),
    })

    const refreshed = await a.get({ id })

    expect({
      ended: ending !== undefined,
      read: await b.get({ id }),
      refreshed,
      requests,
    }).toMatchInlineSnapshot(`
      {
        "ended": true,
        "read": undefined,
        "refreshed": undefined,
        "requests": [
          "POST /oauth2/token",
        ],
      }
    `)
  }, 60_000)

  test('returns the session that another replica saved during a refresh, from a store whose `update` runs its function before it returns a promise', async () => {
    const entries = new Map<string, unknown>()
    // A custom store whose `update` runs `fn` at once, so a throw of `fn` throws from the call.
    const store = Store.from({
      getItem: (key) => Promise.resolve(entries.get(key)),
      removeItem: (key) => {
        entries.delete(key)
        return Promise.resolve()
      },
      setItem: (key, value) => {
        entries.set(key, value)
        return Promise.resolve()
      },
      update(key, fn) {
        const { result, value } = fn(entries.get(key))
        if (value === undefined) entries.delete(key)
        else entries.set(key, value)
        return Promise.resolve(result)
      },
    })
    const id = 'session_1'
    const session = (refreshToken: string) =>
      Session.from({
        accessToken: `access-${refreshToken}`,
        expiresAt: Date.now(),
        refreshToken,
        user: { email: 'user@example.com', id: 'user_1' },
      })
    // Another replica saves a session under the ID while Tempo ID answers the refresh.
    let b: ReturnType<typeof BackendSessions.create> | undefined
    const server = Http.createServer((_, response) => {
      void b!.save({ id, session: session('refresh-token-3') }).then(() => {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({
            access_token: 'access-token-2',
            expires_in: 3600,
            refresh_token: 'refresh-token-2',
            token_type: 'Bearer',
          }),
        )
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    )
    const { port } = server.address() as AddressInfo
    const auth = Accounts.create({
      clientId: 'https://app.example.com',
      url: `http://127.0.0.1:${port}`,
    }).config
    const a = BackendSessions.create(auth, { store })
    b = BackendSessions.create(auth, { store })
    await a.save({ id, session: session('refresh-token') })

    const refreshed = await a.get({ id })

    expect(refreshed).toMatchInlineSnapshot(
      { expiresAt: expect.any(Number) },
      `
      {
        "accessToken": "access-refresh-token-3",
        "expiresAt": Any<Number>,
        "id": "session_1",
        "method": "tempo-id",
        "user": {
          "email": "user@example.com",
          "id": "user_1",
        },
      }
    `,
    )
  })

  test('ends a session that one replica links while another replica closes its `sid` at a logout token', async () => {
    const store = Store.memory()
    const [a, b] = [replica(remote(store)), replica(remote(store))]

    const [linked, closed] = await Promise.all([
      a.link({ expiresAt: Date.now() + 3_600_000, id: 'a', sid: 'sid' }),
      b.close({ sid: 'sid' }),
    ])

    // Either the logout token finds the session, or the sign-in finds the logout.
    expect(
      linked.closed || closed.some((entry) => entry.id === 'a'),
    ).toMatchInlineSnapshot(`true`)
  })

  test('writes the index through `update` of a store whose `update` takes its own `lock`', async () => {
    const memory = Store.memory()
    // A store builds `update` on its own `lock`, which does not reenter.
    const store = Store.from({
      ...memory,
      async update(key, fn) {
        return memory.lock!(key, async () => {
          const { expiresAt, result, value } = fn(await memory.getItem(key))
          if (value === undefined) await memory.removeItem(key)
          else
            await memory.setItem(
              key,
              value,
              expiresAt === undefined ? {} : { expiresAt },
            )
          return result
        })
      },
    })
    const sessions = replica(store)

    const linked = await Promise.race([
      sessions.link({ expiresAt: Date.now() + 3_600_000, id: 'a', sid: 'sid' }),
      new Promise((resolve) => setTimeout(() => resolve('pending'), 1_000)),
    ])

    expect(linked).toMatchInlineSnapshot(`
      {
        "closed": false,
      }
    `)
  })

  test('keeps the close of a `sid` once another replica links a session of it at the same time', async () => {
    const store = Store.memory()
    const [a, b] = [replica(remote(store)), replica(remote(store))]
    const expiresAt = Date.now() + 3_600_000

    await Promise.all([
      b.close({ sid: 'sid' }),
      a.link({ expiresAt, id: 'a', sid: 'sid' }),
    ])
    const later = await b.link({ expiresAt, id: 'b', sid: 'sid' })

    expect(later).toMatchInlineSnapshot(`
      {
        "closed": true,
      }
    `)
  })

  test('keeps a sign-in of a `sid` whose tokens Tempo ID issued after the logout token that closed it', async () => {
    const store = Store.memory()
    const [a, b] = [replica(store), replica(store)]
    const expiresAt = Date.now() + 3_600_000
    const issuedAt = 1_800_000_000_000

    await a.link({
      expiresAt,
      id: 'before',
      issuedAt: issuedAt - 1_000,
      sid: 'sid',
    })
    const closed = await b.close({ issuedAt, sid: 'sid' })
    // The app disconnects, which keeps the Tempo ID session, so the user signs in again with it.
    const again = await a.link({
      expiresAt,
      id: 'again',
      issuedAt: issuedAt + 1_000,
      sid: 'sid',
    })
    const during = await a.link({
      expiresAt,
      id: 'during',
      issuedAt,
      sid: 'sid',
    })
    // Tempo ID retries the logout token after a failure.
    const retried = await b.close({ issuedAt, sid: 'sid' })
    // A process of an earlier release reads only whether the logout key is `true`.
    const logout = await store.getItem('tempo-id:logout:sid')

    expect({
      again,
      closed: closed.map((entry) => entry.id),
      during,
      logout,
      retried: retried.map((entry) => entry.id),
    }).toMatchInlineSnapshot(`
      {
        "again": {
          "closed": false,
        },
        "closed": [
          "before",
        ],
        "during": {
          "closed": true,
        },
        "logout": true,
        "retried": [
          "before",
          "again",
          "during",
        ],
      }
    `)
  })

  test('keeps the latest logout token issue of a `sid` after a delayed delivery of an earlier token', async () => {
    const store = Store.memory()
    const [a, b] = [replica(store), replica(store)]
    const expiresAt = Date.now() + 3_600_000
    const issuedAt = 1_800_000_000_000

    await a.close({ issuedAt, sid: 'sid' })
    await b.close({ issuedAt: issuedAt - 60_000, sid: 'sid' })
    const between = await a.link({
      expiresAt,
      id: 'between',
      issuedAt: issuedAt - 30_000,
      sid: 'sid',
    })

    expect({
      between,
      issuedAt: await store.getItem('tempo-id:logout-issued-at:sid'),
    }).toMatchInlineSnapshot(`
      {
        "between": {
          "closed": true,
        },
        "issuedAt": 1800000000000,
      }
    `)
  })

  test('keeps the latest logout token issue of a `sid` that two instances on one store close at the same time', async () => {
    const store = Store.memory()
    const [a, b] = [replica(store), replica(store)]
    const issuedAt = 1_800_000_000_000

    await Promise.all([
      a.close({ issuedAt, sid: 'sid' }),
      b.close({ issuedAt: issuedAt - 60_000, sid: 'sid' }),
    ])

    expect(
      await store.getItem('tempo-id:logout-issued-at:sid'),
    ).toMatchInlineSnapshot(`1800000000000`)
  })

  test('opens the index of a `sid` 20 minutes after its close, also while a kept session holds it', async () => {
    const store = Store.memory()
    const [a, b] = [replica(store), replica(store)]
    const expiresAt = Date.now() + 3_600_000
    const issuedAt = Date.now() - 1_300_000

    await a.link({
      expiresAt,
      id: 'before',
      issuedAt: issuedAt - 1_000,
      sid: 'sid',
    })
    await b.close({ issuedAt, sid: 'sid' })
    await a.link({
      expiresAt,
      id: 'kept',
      issuedAt: issuedAt + 1_000,
      sid: 'sid',
    })
    await a.unlink({ ids: ['before'], sid: 'sid' })
    // The close happened 20 minutes ago, past the store's expiry of its logout key.
    const index = (await store.getItem('tempo-id:sid:sid')) as object
    await store.setItem('tempo-id:sid:sid', {
      ...index,
      closedUntil: Date.now() - 1,
    })
    await Promise.all([
      store.removeItem('tempo-id:logout:sid'),
      store.removeItem('tempo-id:logout-issued-at:sid'),
    ])
    const later = await a.link({ expiresAt, id: 'later', sid: 'sid' })

    expect(later).toMatchInlineSnapshot(`
      {
        "closed": false,
      }
    `)
  })

  test('writes the logout cutoff of a `sid` before its logout key', async () => {
    const memory = Store.memory()
    const writes: string[] = []
    const store = Store.from({
      ...memory,
      async removeItem(key) {
        writes.push(key)
        return memory.removeItem(key)
      },
      async setItem(key, value, options) {
        writes.push(key)
        return memory.setItem(key, value, options)
      },
      async update(key, fn) {
        writes.push(key)
        return memory.update!(key, fn)
      },
    })

    await replica(store).close({ issuedAt: 1_800_000_000_000, sid: 'sid' })

    expect(writes.filter((key) => key.startsWith('tempo-id:logout')))
      .toMatchInlineSnapshot(`
      [
        "tempo-id:logout-issued-at:sid",
        "tempo-id:logout:sid",
      ]
    `)
  })

  test('keeps the later issue of an entry that saves of one ID link out of order', async () => {
    const store = Store.memory()
    const sessions = replica(store)
    const expiresAt = Date.now() + 3_600_000
    const issuedAt = 1_800_000_000_000

    await sessions.link({
      expiresAt,
      id: 'id',
      issuedAt: issuedAt + 2_000,
      sid: 'sid',
    })
    await sessions.link({
      expiresAt,
      id: 'id',
      issuedAt: issuedAt - 2_000,
      sid: 'sid',
    })
    const index = (await store.getItem('tempo-id:sid:sid')) as {
      entries: readonly { issuedAt?: number }[]
    }

    expect(index.entries.map((entry) => entry.issuedAt)).toMatchInlineSnapshot(`
      [
        1800000002000,
      ]
    `)
  })

  test('returns the entry of an ID whose saves link a later issue than the session they store', async () => {
    const store = Store.memory()
    const sessions = replica(store)
    const expiresAt = Date.now() + 3_600_000
    const issuedAt = 1_800_000_000_000

    // The save of the later session links first, and the save of the earlier session stores last.
    await sessions.link({
      expiresAt,
      id: 'id',
      issuedAt: issuedAt + 2_000,
      sid: 'sid',
    })
    await sessions.link({
      expiresAt,
      id: 'id',
      issuedAt: issuedAt - 2_000,
      sid: 'sid',
    })
    const closed = await sessions.close({ issuedAt, sid: 'sid' })

    expect(closed.map((entry) => entry.id)).toMatchInlineSnapshot(`
      [
        "id",
      ]
    `)
  })

  test('closes each session of a `sid` that two instances on one store link at the same time', async () => {
    const store = Store.memory()
    const [a, b] = [replica(store), replica(store)]
    const expiresAt = Date.now() + 3_600_000

    await Promise.all([
      a.link({ expiresAt, id: 'a', sid: 'sid' }),
      b.link({ expiresAt, id: 'b', sid: 'sid' }),
    ])
    const closed = await a.close({ sid: 'sid' })

    expect(closed.map((entry) => entry.id).sort()).toMatchInlineSnapshot(`
      [
        "a",
        "b",
      ]
    `)
  })

  test('reads a SIWE session only at the client ID of the instance that stored it', async () => {
    const store = Store.memory()
    const [own, other] = [
      'https://app.example.com',
      'https://other.example.com',
    ].map((clientId) =>
      BackendSessions.create(
        Accounts.create({ clientId, url: 'http://127.0.0.1:9' }).config,
        { store },
      ),
    )
    const now = Date.now()
    await own!.issue({
      challenge: { expiresAt: now + 600_000, message: 'message' },
      id: 'session_1',
    })
    await own!.take({ id: 'session_1' })
    const { id } = await own!.save({
      id: 'session_1',
      session: {
        address: '0x0000000000000000000000000000000000000001',
        chainId: 42431,
        expiresAt: now + 3_600_000,
        issuedAt: now,
        message: 'message',
        method: 'siwe',
      },
    })

    const [read, kept] = await Promise.all([
      other!.get({ id }),
      own!.get({ id }),
    ])

    expect({ kept: kept?.method, read }).toMatchInlineSnapshot(`
      {
        "kept": "siwe",
        "read": undefined,
      }
    `)
  })

  test('ends a session of another app at a logout token with an ended marker when the store refuses its deletion, and sends its refresh token nowhere', async () => {
    const requests: string[] = []
    const server = Http.createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`)
      response.writeHead(200).end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    )
    const { port } = server.address() as AddressInfo
    const memory = Store.memory()
    const id = 'session_1'
    // The store refuses the deletion of the session during the end, so the end writes its marker.
    let refuse = true
    const store = Store.from({
      ...memory,
      removeItem(key) {
        if (refuse && key === `tempo-id:session:${id}`)
          return Promise.reject(new Error('Refused deletion.'))
        return memory.removeItem(key)
      },
    })
    const [own, other] = [
      'https://app.example.com',
      'https://other.example.com',
    ].map((clientId) =>
      BackendSessions.create(
        Accounts.create({ clientId, url: `http://127.0.0.1:${port}` }).config,
        { store },
      ),
    )
    const part = (value: unknown) =>
      Base64.fromString(JSON.stringify(value), { pad: false, url: true })
    await own!.save({
      id,
      session: Session.from({
        accessToken: 'access-token',
        expiresAt: Date.now() + 3_600_000,
        idToken: [
          part({ alg: 'RS256' }),
          part({ sid: 'sid_1' }),
          'signature',
        ].join('.'),
        refreshToken: 'refresh-token',
        user: { email: 'user@example.com', id: 'user_1' },
      }),
    })

    const ended = await other!
      .end({ id, issuedAt: Date.now(), revoke: false, sid: 'sid_1' })
      .catch((error: unknown) => (error as Error).message)
    refuse = false
    const stored = await memory.getItem(`tempo-id:session:${id}`)

    expect({
      ended,
      read: await own!.get({ id }),
      requests,
      stored,
    }).toMatchInlineSnapshot(`
      {
        "ended": "Refused deletion.",
        "read": undefined,
        "requests": [],
        "stored": {
          "expiresAt": 0,
        },
      }
    `)
  })

  test('reads a SIWE session of an earlier release at each client ID, also with a `clientId` that the app added', async () => {
    const store = Store.memory()
    const [own, other] = [
      'https://app.example.com',
      'https://other.example.com',
    ].map((clientId) =>
      BackendSessions.create(
        Accounts.create({ clientId, url: 'http://127.0.0.1:9' }).config,
        { store },
      ),
    )
    const now = Date.now()
    // An earlier release stored a SIWE session as the app passed it, with no owner.
    await store.setItem('tempo-id:session:session_1', {
      address: '0x0000000000000000000000000000000000000001',
      chainId: 42431,
      clientId: 'tenant_1',
      expiresAt: now + 3_600_000,
      issuedAt: now,
      message: 'message',
      method: 'siwe',
    })

    const reads = await Promise.all(
      [own!, other!].map((sessions) => sessions.get({ id: 'session_1' })),
    )

    expect(
      reads.map((read) => ({
        clientId: (read as { clientId?: unknown } | undefined)?.clientId,
        method: read?.method,
      })),
    ).toMatchInlineSnapshot(`
      [
        {
          "clientId": "tenant_1",
          "method": "siwe",
        },
        {
          "clientId": "tenant_1",
          "method": "siwe",
        },
      ]
    `)
  })
  test('stores no SIWE session that an end of its ID ended after the take of its challenge, and keeps one that an end with a `sid` met', async () => {
    const sessions = BackendSessions.create(
      Accounts.create({
        clientId: 'https://app.example.com',
        url: 'http://127.0.0.1:9',
      }).config,
      { store: Store.memory() },
    )
    const ids = ['session_1', 'session_2']
    const now = Date.now()
    const session = {
      address: '0x0000000000000000000000000000000000000001',
      chainId: 42431,
      expiresAt: now + 3_600_000,
      issuedAt: now,
      message: 'message',
      method: 'siwe',
    } as const
    await Promise.all(
      ids.map((id) =>
        sessions.issue({
          challenge: { expiresAt: now + 600_000, message: 'message' },
          id,
        }),
      ),
    )
    await Promise.all(ids.map((id) => sessions.take({ id })))

    // A sign-out ends the first sign-in during its verification. A logout token of another `sid` meets the second.
    await Promise.all([
      sessions.end({ id: 'session_1' }),
      sessions.end({ id: 'session_2', revoke: false, sid: 'sid_1' }),
    ])
    const saves = await Promise.all(
      ids.map((id) =>
        sessions.save({ id, session }).then(
          (saved) => saved.id,
          (error: Error) => error.name,
        ),
      ),
    )

    expect({
      saves,
      stored: await Promise.all(
        ids.map(async (id) => (await sessions.get({ id }))?.method),
      ),
    }).toMatchInlineSnapshot(`
      {
        "saves": [
          "Accounts.PendingNotFoundError",
          "session_2",
        ],
        "stored": [
          undefined,
          "siwe",
        ],
      }
    `)
  })

  test('stores a SIWE session that another process saves after the take of its challenge, and none that an end of another process or its expiry ended, also on a store without `update`', async () => {
    const config = Accounts.create({
      clientId: 'https://app.example.com',
      url: 'http://127.0.0.1:9',
    }).config
    const ids = ['session_1', 'session_2', 'session_3', 'session_4']
    const now = Date.now()
    const expiresAt = [now + 600_000, now + 600_000, now + 600_000, now + 200]
    const session = {
      address: '0x0000000000000000000000000000000000000001',
      chainId: 42431,
      expiresAt: now + 3_600_000,
      issuedAt: now,
      message: 'message',
      method: 'siwe',
    } as const
    /**
     * Returns the outcome of each save on `store`. The two instances hold operations of their own,
     * as two processes or a new Durable Object do.
     */
    async function run(store: Store.Store) {
      const [own, other] = [
        BackendSessions.create(config, { store }),
        BackendSessions.create(config, { store }),
      ]
      await Promise.all(
        ids.map((id, index) =>
          own.issue({
            challenge: { expiresAt: expiresAt[index]!, message: 'message' },
            id,
          }),
        ),
      )
      await Promise.all(ids.map((id) => own.take({ id })))
      // The other process ends the second sign-in, and reads the ID of the third.
      await other.end({ id: 'session_2' })
      const read = await other.get({ id: 'session_3' })
      await expect.poll(() => Date.now() > expiresAt[3]!).toBe(true)

      // The other process saves the first sign-in, and this one the rest.
      const saves = await Promise.all(
        [other, own, own, own].map((sessions, index) =>
          sessions.save({ id: ids[index]!, session }).then(
            (saved) => saved.id,
            (error: Error) => error.name,
          ),
        ),
      )
      return { read: read?.method ?? null, saves }
    }
    const { update: _, ...memory } = Store.memory()

    const results = await Promise.all([
      run(Store.memory()),
      run(Store.from(memory)),
    ])

    expect(results).toMatchInlineSnapshot(`
      [
        {
          "read": null,
          "saves": [
            "session_1",
            "Accounts.PendingNotFoundError",
            "session_3",
            "Accounts.PendingNotFoundError",
          ],
        },
        {
          "read": null,
          "saves": [
            "session_1",
            "Accounts.PendingNotFoundError",
            "session_3",
            "Accounts.PendingNotFoundError",
          ],
        },
      ]
    `)
  })

  test('stores the SIWE session of a challenge that an earlier release issued, and none whose challenge an earlier release took', async () => {
    const store = Store.memory()
    const sessions = BackendSessions.create(
      Accounts.create({
        clientId: 'https://app.example.com',
        url: 'http://127.0.0.1:9',
      }).config,
      { store },
    )
    const ids = ['session_1', 'session_2', 'session_3']
    const now = Date.now()
    const challenge = { expiresAt: now + 600_000, message: 'message' }
    const session = {
      address: '0x0000000000000000000000000000000000000001',
      chainId: 42431,
      expiresAt: now + 3_600_000,
      issuedAt: now,
      message: 'message',
      method: 'siwe',
    } as const
    // An earlier release issued the first two challenges, without their sign-ins.
    await Promise.all(
      ['session_1', 'session_2'].map((id) =>
        store.setItem(`tempo-id:challenge:${id}`, challenge, {
          expiresAt: challenge.expiresAt,
        }),
      ),
    )
    await sessions.issue({ challenge, id: 'session_3' })
    // This release takes the first challenge, and an earlier release the others.
    await Promise.all([
      sessions.take({ id: 'session_1' }),
      store.takeItem!('tempo-id:challenge:session_2'),
      store.takeItem!('tempo-id:challenge:session_3'),
    ])

    const saves = await Promise.all(
      ids.map((id) =>
        sessions.save({ id, session }).then(
          (saved) => saved.id,
          (error: Error) => error.name,
        ),
      ),
    )

    expect(saves).toMatchInlineSnapshot(`
      [
        "session_1",
        "Accounts.PendingNotFoundError",
        "session_3",
      ]
    `)
  })

  test('writes each key of a SIWE sign-in once on Workers KV, which refuses a second write of a key within a second, also for a challenge that an earlier release issued', async () => {
    const miniflare = new Miniflare(
      convertV4MiniflareOptions({
        kvNamespaces: ['STORE'],
        modules: true,
        script: 'export default { fetch: () => new Response() }',
      }),
    )
    onTestFinished(() => miniflare.dispose())
    const kv: WorkersKv.create.Namespace =
      await miniflare.getKVNamespace('STORE')
    const writes: string[] = []
    // Each step runs within a second, as a verification right after its challenge, so the namespace
    // refuses any second write of a key, as KV does.
    const store = WorkersKv.create({
      async delete(key) {
        writes.push(`delete ${key}`)
        await kv.delete(key)
      },
      getWithMetadata: <metadata>(key: string, type: 'text') =>
        kv.getWithMetadata<metadata>(key, type),
      async put(key, value, options) {
        if (writes.includes(`put ${key}`))
          throw new Error('KV PUT failed: 429 Too Many Requests')
        writes.push(`put ${key}`)
        await kv.put(key, value, options)
      },
    })
    const sessions = BackendSessions.create(
      Accounts.create({
        clientId: 'https://app.example.com',
        url: 'http://127.0.0.1:9',
      }).config,
      { store },
    )
    const ids = ['session_1', 'session_2']
    const now = Date.now()
    const challenge = { expiresAt: now + 600_000, message: 'message' }
    const session = {
      address: '0x0000000000000000000000000000000000000001',
      chainId: 42431,
      expiresAt: now + 3_600_000,
      issuedAt: now,
      message: 'message',
      method: 'siwe',
    } as const
    // This release issues the first challenge, and an earlier release the second.
    await Promise.all([
      sessions.issue({ challenge, id: 'session_1' }),
      store.setItem('tempo-id:challenge:session_2', challenge, {
        expiresAt: challenge.expiresAt,
      }),
    ])

    await Promise.all(ids.map((id) => sessions.take({ id })))
    const saves = await Promise.all(
      ids.map((id) =>
        sessions.save({ id, session }).then(
          (saved) => saved.id,
          (error: Error) => error.message,
        ),
      ),
    )

    expect({
      saves,
      stored: await Promise.all(
        ids.map(async (id) => (await sessions.get({ id }))?.method),
      ),
      writes: writes.toSorted(),
    }).toMatchInlineSnapshot(`
      {
        "saves": [
          "session_1",
          "session_2",
        ],
        "stored": [
          "siwe",
          "siwe",
        ],
        "writes": [
          "delete tempo-id:challenge:session_1",
          "delete tempo-id:challenge:session_2",
          "put tempo-id:challenge:session_1",
          "put tempo-id:challenge:session_2",
          "put tempo-id:session:session_1",
          "put tempo-id:session:session_2",
          "put tempo-id:siwe:session_1",
          "put tempo-id:siwe:session_2",
        ],
      }
    `)
  })

  test('completes a redirect that starts under an ID after its end, and none that started earlier, also for a sealed one whose caller passes no start', async () => {
    const server = Http.createServer((request, response) => {
      request.resume()
      const claims = Base64.fromString(
        JSON.stringify({
          aud: 'https://app.example.com',
          email: 'user@example.com',
          exp: Math.floor(Date.now() / 1000) + 600,
          iss: `http://127.0.0.1:${port}`,
          sub: 'user_1',
        }),
        { pad: false, url: true },
      )
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({
          access_token: 'access-token',
          expires_in: 3600,
          id_token: `e30.${claims}.signature`,
        }),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    )
    const { port } = server.address() as AddressInfo
    const store = Store.memory()
    const sessions = BackendSessions.create(
      Accounts.create({
        clientId: 'https://app.example.com',
        redirectUri: 'https://app.example.com/callback',
        url: `http://127.0.0.1:${port}`,
      }).config,
      { store },
    )
    const id = 'session_1'
    /** Starts a redirect under the ID, and returns its state as the browser can hold it, and its callback. */
    async function start() {
      const { url } = await sessions.start({ id, par: false })
      const { pending } = (await store.getItem(`tempo-id:pending:${id}`)) as {
        pending: NonNullable<BackendSessions.complete.Options['pending']>
      }
      const state = new URL(url).searchParams.get('state')
      return {
        pending,
        startedAt: Date.now(),
        url: `https://app.example.com/callback?code=code&state=${state}`,
      }
    }
    const complete = (options: Omit<BackendSessions.complete.Options, 'id'>) =>
      sessions.complete({ ...options, id }).then(
        (session) => session.id,
        (error: Error) => error.name,
      )

    const first = await start()
    await sessions.end({ id })
    const stored = await complete({ url: first.url })
    const sealed = await complete(first)
    const second = await start()
    const unknown = await complete({ pending: second.pending, url: second.url })
    const again = await start()

    expect({
      again: await complete({ url: again.url }),
      sealed,
      stored,
      unknown,
    }).toMatchInlineSnapshot(`
      {
        "again": "session_1",
        "sealed": "Accounts.PendingNotFoundError",
        "stored": "Accounts.PendingNotFoundError",
        "unknown": "Accounts.PendingNotFoundError",
      }
    `)
  })

  test('resolves an end after the millisecond that it records, and keeps the record 10 minutes longer than a sign-in with a funding page waits', async () => {
    const memory = Store.memory()
    const lifetimes = new Set<number>()
    const sessions = BackendSessions.create(
      Accounts.create({
        clientId: 'https://app.example.com',
        url: 'http://127.0.0.1:9',
      }).config,
      {
        store: Store.from({
          ...memory,
          update: (key, fn) =>
            memory.update!(key, (stored) => {
              const written = fn(stored)
              if (key.startsWith('tempo-id:ended:')) {
                const { endedAt } = written.value as { endedAt: number }
                lifetimes.add((written.expiresAt! - endedAt) / 60_000)
              }
              return written
            }),
        }),
      },
    )

    const later: boolean[] = []
    for (let index = 0; index < 20; index++) {
      const id = `session_${index}`
      await sessions.end({ id })
      const startedAt = Date.now()
      const { endedAt } = (await memory.getItem(`tempo-id:ended:${id}`)) as {
        endedAt: number
      }
      later.push(startedAt > endedAt)
    }

    expect({
      later: new Set(later),
      minutes: lifetimes,
    }).toMatchInlineSnapshot(`
      {
        "later": Set {
          true,
        },
        "minutes": Set {
          30,
        },
      }
    `)
  })

  test('keeps the latest of two ends of an ID whose writes land in the other order, also on a store without `update`', async () => {
    const config = Accounts.create({
      clientId: 'https://app.example.com',
      url: 'http://127.0.0.1:9',
    }).config
    const id = 'session_1'
    /** Returns which of the two ends the store keeps. */
    async function run(store: Store.Store) {
      const gate = Promise.withResolvers<void>()
      const waits = async (key: string) => {
        if (key.startsWith('tempo-id:ended:')) await gate.promise
      }
      const { update } = store
      const own = BackendSessions.create(config, { store })
      // The record of the other process reaches the store late, as over a network.
      const other = BackendSessions.create(config, {
        store: Store.from({
          ...store,
          async getItem(key) {
            await waits(key)
            return store.getItem(key)
          },
          ...(update
            ? {
                async update(key, fn) {
                  await waits(key)
                  return update(key, fn)
                },
              }
            : {}),
        }),
      })

      const earlier = other.end({ id, revoke: false })
      const startedAt = Date.now()
      await expect.poll(() => Date.now() > startedAt).toBe(true)
      await own.end({ id })
      const later = await store.getItem(`tempo-id:ended:${id}`)
      gate.resolve()
      await earlier
      const { endedAt, unrevokedAt } = (await store.getItem(
        `tempo-id:ended:${id}`,
      )) as { endedAt: number; unrevokedAt: number }
      return {
        latest: endedAt === (later as { endedAt: number }).endedAt,
        unrevokedEarlier: unrevokedAt < endedAt,
      }
    }
    const { update: _, ...memory } = Store.memory()

    expect(await Promise.all([run(Store.memory()), run(Store.from(memory))]))
      .toMatchInlineSnapshot(`
      [
        {
          "latest": true,
          "unrevokedEarlier": true,
        },
        {
          "latest": true,
          "unrevokedEarlier": true,
        },
      ]
    `)
  })

  test('keeps a redirect that starts under an ID while an earlier end of the ID waits to delete one, also on a store without `update`', async () => {
    const config = Accounts.create({
      clientId: 'https://app.example.com',
      redirectUri: 'https://app.example.com/callback',
      url: 'http://127.0.0.1:9',
    }).config
    const id = 'session_1'
    const key = `tempo-id:pending:${id}`
    /** Returns whether the store keeps the later redirect. */
    async function run(store: Store.Store) {
      const gate = Promise.withResolvers<void>()
      const waits = async (name: string) => {
        if (name === key) await gate.promise
      }
      const { update } = store
      const own = BackendSessions.create(config, { store })
      // The calls of the other process for the redirect reach the store late, as over a network.
      const other = BackendSessions.create(config, {
        store: Store.from({
          ...store,
          async getItem(name) {
            await waits(name)
            return store.getItem(name)
          },
          async removeItem(name) {
            await waits(name)
            await store.removeItem(name)
          },
          ...(update
            ? {
                async update(name, fn) {
                  await waits(name)
                  return update(name, fn)
                },
              }
            : {}),
        }),
      })

      const ending = other.end({ id })
      const endedAt = Date.now()
      await expect.poll(() => Date.now() > endedAt).toBe(true)
      await own.start({ id, par: false })
      const started = await store.getItem(key)
      gate.resolve()
      await ending
      return (
        JSON.stringify(await store.getItem(key)) === JSON.stringify(started)
      )
    }
    const { update: _, ...memory } = Store.memory()

    expect(await Promise.all([run(Store.memory()), run(Store.from(memory))]))
      .toMatchInlineSnapshot(`
      [
        true,
        true,
      ]
    `)
  })

  test('keeps a redirect that starts under an ID while an end of the ID waits for an earlier one with a sid', async () => {
    const config = Accounts.create({
      clientId: 'https://app.example.com',
      redirectUri: 'https://app.example.com/callback',
      url: 'http://127.0.0.1:9',
    }).config
    const id = 'session_1'
    const gate = Promise.withResolvers<void>()
    const store = Store.memory()
    const own = BackendSessions.create(config, { store })
    // The other process reads the session late, as over a network.
    const other = BackendSessions.create(config, {
      store: Store.from({
        ...store,
        async getItem(name) {
          if (name === 'tempo-id:session:' + id) await gate.promise
          return store.getItem(name)
        },
      }),
    })

    const earlier = other.end({ id, sid: 'sid_1' })
    const ending = other.end({ id })
    const endedAt = Date.now()
    await expect.poll(() => Date.now() > endedAt).toBe(true)
    await own.start({ id, par: false })
    const key = 'tempo-id:pending:' + id
    const started = await store.getItem(key)
    gate.resolve()
    await Promise.all([earlier, ending])

    expect(started).toBeDefined()
    expect(await store.getItem(key)).toEqual(started)
  })

  test('resolves a second end of an ID within a second on Workers KV, which refuses a second write of a key within a second, and records it', async () => {
    const miniflare = new Miniflare(
      convertV4MiniflareOptions({
        kvNamespaces: ['STORE'],
        modules: true,
        script: 'export default { fetch: () => new Response() }',
      }),
    )
    onTestFinished(() => miniflare.dispose())
    const kv: WorkersKv.create.Namespace =
      await miniflare.getKVNamespace('STORE')
    const written = new Map<string, number>()
    let refusals = 0
    const store = WorkersKv.create({
      delete: (key) => kv.delete(key),
      getWithMetadata: <metadata>(key: string, type: 'text') =>
        kv.getWithMetadata<metadata>(key, type),
      async put(key, value, options) {
        const now = Date.now()
        if (now - (written.get(key) ?? 0) < 1000) {
          refusals++
          throw new Error('KV PUT failed: 429 Too Many Requests')
        }
        written.set(key, now)
        await kv.put(key, value, options)
      },
    })
    const { config } = Accounts.create({
      clientId: 'https://app.example.com',
      url: 'http://127.0.0.1:9',
    })
    const id = 'session_1'

    // Each request of a Worker creates an instance of its own.
    await BackendSessions.create(config, { store }).end({ id })
    const secondAt = Date.now()
    await BackendSessions.create(config, { store }).end({ id })
    const { endedAt } = (await store.getItem(`tempo-id:ended:${id}`)) as {
      endedAt: number
    }

    expect({
      recorded: endedAt >= secondAt,
      refusals,
    }).toMatchInlineSnapshot(`
      {
        "recorded": true,
        "refusals": 1,
      }
    `)
  })

  test('drops an ended session from the index of its `sid` before it throws for a failed record of the end, or returns both to a caller that keeps the index elsewhere', async () => {
    const { config } = Accounts.create({
      clientId: 'https://app.example.com',
      url: 'http://127.0.0.1:9',
    })
    const memory = Store.memory()
    // The store refuses the record of each end.
    const store = Store.from({
      ...memory,
      update(key, fn) {
        if (key.startsWith('tempo-id:ended:'))
          return Promise.reject(new Error('Refused write.'))
        return memory.update!(key, fn)
      },
    })
    const own = BackendSessions.create(config, { store })
    const elsewhere = BackendSessions.create(config, { indexes: false, store })
    const id = 'session_1'
    const sid = 'sid_1'
    const payload = Base64.fromString(JSON.stringify({ sid }), {
      pad: false,
      url: true,
    })
    const save = () =>
      own.save({
        id,
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 3_600_000,
          idToken: `e30.${payload}.signature`,
          user: { email: 'user@example.com', id: 'user_1' },
        }),
        tag: 'tag_1',
      })
    const end = (sessions: BackendSessions.create.ReturnType) =>
      sessions.end({ id }).then(
        () => 'ended',
        (error: Error) => error.message,
      )

    await save()
    await own.link({ id, sid })
    const ended = await end(own)
    const index = await memory.getItem(`tempo-id:sid:${sid}`)
    await save()
    const returned = await elsewhere.end_unlink({ id })
    await save()

    expect({
      ended,
      endedElsewhere: await end(elsewhere),
      index,
      returned,
    }).toMatchInlineSnapshot(`
      {
        "ended": "Refused write.",
        "endedElsewhere": "Refused write.",
        "index": undefined,
        "returned": {
          "failure": {
            "error": [Error: Refused write.],
          },
          "sid": "sid_1",
          "tag": "tag_1",
        },
      }
    `)
  })

  test('stores a Tempo ID session under an ID whose SIWE sign-in an end ended', async () => {
    const sessions = BackendSessions.create(
      Accounts.create({
        clientId: 'https://app.example.com',
        url: 'http://127.0.0.1:9',
      }).config,
      { store: Store.memory() },
    )
    await sessions.issue({
      challenge: { expiresAt: Date.now() + 600_000, message: 'message' },
      id: 'session_1',
    })
    await sessions.take({ id: 'session_1' })
    await sessions.end({ id: 'session_1' })

    const saved = await sessions
      .save({
        id: 'session_1',
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 3_600_000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      })
      .then(
        (saved) => saved.id,
        (error: Error) => error.name,
      )

    expect(saved).toMatchInlineSnapshot(`"session_1"`)
  })

  test('keeps a session whose client assertion fails before its refresh reaches Tempo ID', async () => {
    const requests: string[] = []
    const server = Http.createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`)
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({
          access_token: 'access-token-2',
          expires_in: 3600,
          refresh_token: 'refresh-token-2',
          token_type: 'Bearer',
        }),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    )
    const { port } = server.address() as AddressInfo
    const database = new PGlite()
    onTestFinished(() => database.close())
    const stores = {
      memory: { store: Store.memory() },
      postgres: {
        shared: true,
        store: Store.postgres({
          query: (text, values) => database.query(text, [...values]),
        }),
      },
    }

    const results: Record<string, unknown> = {}
    for (const [name, options] of Object.entries(stores)) {
      // The signer of the app fails for the first assertion, and then recovers.
      let signed = 0
      const { config } = Accounts.create({
        clientAssertion() {
          signed++
          return signed === 1
            ? Promise.reject(new Error('The signer is unavailable.'))
            : Promise.resolve('assertion')
        },
        clientId: 'app',
        url: `http://127.0.0.1:${port}`,
      })
      const sessions = BackendSessions.create(config, options)
      const { id } = await sessions.save({
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now(),
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      })
      requests.length = 0
      const error = await sessions.get({ id }).catch((error: Error) => error)
      const sent = requests.length
      const session = await sessions.get({ id })
      results[name] = {
        accessToken:
          session && 'accessToken' in session ? session.accessToken : undefined,
        error: (error as Error).message,
        sent,
      }
    }

    expect(results).toMatchInlineSnapshot(`
      {
        "memory": {
          "accessToken": "access-token-2",
          "error": "The signer is unavailable.",
          "sent": 0,
        },
        "postgres": {
          "accessToken": "access-token-2",
          "error": "The signer is unavailable.",
          "sent": 0,
        },
      }
    `)
  }, 60_000)

  test('keeps a session whose client assertion fails at the retry of a refused refresh', async () => {
    const issuer = await refusing()
    const store = Store.memory()
    const sessions = BackendSessions.create(
      issuer.auth((signed) =>
        signed === 2
          ? Promise.reject(new Error('The signer is unavailable.'))
          : Promise.resolve('assertion'),
      ),
      { shared: true, store },
    )
    const { id } = await expired(sessions)

    const error = await sessions.get({ id }).catch((error: Error) => error)
    const session = await sessions.get({ id })

    expect({
      accessToken: session && 'accessToken' in session && session.accessToken,
      error: (error as Error).message,
      sent: issuer.sent,
    }).toMatchInlineSnapshot(`
      {
        "accessToken": "access-token-2",
        "error": "The signer is unavailable.",
        "sent": [
          "refresh-token",
          "refresh-token",
        ],
      }
    `)
  })

  test('returns the session that another process stored while the client assertion of a refresh failed', async () => {
    const issuer = await refusing()
    const store = Store.memory()
    const b = BackendSessions.create(
      issuer.auth(() => Promise.resolve('assertion')),
      { shared: true, store },
    )
    const a = BackendSessions.create(
      issuer.auth(async () => {
        await b.save({
          id,
          session: Session.from({
            accessToken: 'access-token-b',
            expiresAt: Date.now() + 3_600_000,
            refreshToken: 'refresh-token-b',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        })
        throw new Error('The signer is unavailable.')
      }),
      { shared: true, store },
    )
    const { id } = await expired(a)

    const session = await a.get({ id })

    expect({
      accessToken: session && 'accessToken' in session && session.accessToken,
      sent: issuer.sent,
    }).toMatchInlineSnapshot(`
      {
        "accessToken": "access-token-b",
        "sent": [],
      }
    `)
  })

  test('keeps a session whose client assertion rejects with a RequestError, as the cause of a plain error', async () => {
    const issuer = await refusing()
    const results: unknown[] = []
    for (const [code, status] of [
      ['invalid_grant', 400],
      ['server_error', 503],
    ] as const) {
      const sessions = BackendSessions.create(
        issuer.auth(() =>
          Promise.reject(
            new Accounts.RequestError({
              code,
              message: 'The signer is unavailable.',
              status,
            }),
          ),
        ),
        { store: Store.memory() },
      )
      const { id } = await expired(sessions)
      const read = () =>
        sessions.get({ id }).catch((error: Error) => ({
          cause: (error.cause as Accounts.RequestError | undefined)?.status,
          request: error instanceof Accounts.RequestError,
        }))
      results.push([await read(), await read()])
    }

    expect({ results, sent: issuer.sent }).toMatchInlineSnapshot(`
      {
        "results": [
          [
            {
              "cause": 400,
              "request": false,
            },
            {
              "cause": 400,
              "request": false,
            },
          ],
          [
            {
              "cause": 503,
              "request": false,
            },
            {
              "cause": 503,
              "request": false,
            },
          ],
        ],
        "sent": [],
      }
    `)
  })

  test('returns the tokens that Tempo ID rotated behind an unanswered refresh, from a resend', async () => {
    const issuer = await rotating({ unanswered: ['503'] })
    const sessions = BackendSessions.create(issuer.auth, {
      store: Store.memory(),
    })
    const { id } = await expired(sessions)

    const reads = await Promise.all([
      sessions.get({ id }),
      sessions.get({ id }),
    ])

    expect({
      reads: reads.map(
        (session) => session && 'accessToken' in session && session.accessToken,
      ),
      sent: issuer.sent,
      stored: !!(await sessions.get({ id })),
    }).toMatchInlineSnapshot(`
      {
        "reads": [
          "access-token-2",
          "access-token-2",
        ],
        "sent": [
          "refresh-token",
          "refresh-token",
        ],
        "stored": true,
      }
    `)
  })

  test('returns the rotated tokens from a resend on a store that replicas share, after a dropped response and a refusal of the overlap', async () => {
    const issuer = await rotating({ unanswered: ['drop', 'invalid_grant'] })
    const database = new PGlite()
    onTestFinished(() => database.close())
    const store = Store.postgres({
      query: (text, values) => database.query(text, [...values]),
    })
    const sessions = BackendSessions.create(issuer.auth, {
      shared: true,
      store,
    })
    const { id } = await expired(sessions)

    const session = await sessions.get({ id })

    expect({
      accessToken: session && 'accessToken' in session && session.accessToken,
      sent: issuer.sent,
    }).toMatchInlineSnapshot(`
      {
        "accessToken": "access-token-2",
        "sent": [
          "refresh-token",
          "refresh-token",
          "refresh-token",
        ],
      }
    `)
  }, 60_000)

  test('returns the refreshed session to each waiting replica while the refreshing replica still holds the lock', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const holds: string[] = []
    // Each replica holds a client of its own, so no replica waits in the memory of another.
    const connect = () => {
      let open = 0
      const store = Store.postgres({
        async query(text, values) {
          open += 1
          return await database
            .query(text, [...values])
            .finally(() => (open -= 1))
        },
      })
      return { open: () => open, store }
    }
    const { store: peer } = connect()
    const { id } = await expired(replica(peer))
    const waiting = Promise.withResolvers<void>()
    const order: string[] = []
    let reading: Promise<unknown> | undefined

    await peer.lock!(`tempo-id:refresh:${id}`, async () => {
      let asked = 0
      reading = Promise.all(
        Array.from({ length: 3 }, async () => {
          const { open, store } = connect()
          const session = await replica({
            ...store,
            lock(key, fn, options) {
              asked += 1
              if (asked === 3) waiting.resolve()
              return store.lock!(
                key,
                (check) => {
                  holds.push(key)
                  return fn(check)
                },
                options,
              )
            },
          }).get({ id })
          // A query in flight could take the lock after the request that waited for it ended.
          order.push(
            `read ${session && 'accessToken' in session && session.accessToken}, ${open()} open queries`,
          )
        }),
      )
      await waiting.promise
      const key = `tempo-id:session:${id}`
      const stored = (await peer.getItem(key)) as Record<string, unknown>
      await peer.setItem(key, {
        ...stored,
        accessToken: 'access-token-2',
        expiresAt: Date.now() + 3_600_000,
        refreshToken: 'refresh-token-2',
      })
      // The hold ends without the reads after a bound, so a read that needs the lock still settles.
      await expect
        .poll(() => order.length, { timeout: 3_000 })
        .toBe(3)
        .catch(() => undefined)
      order.push('release')
    })
    await reading

    expect({ holds: holds.length, order }).toMatchInlineSnapshot(`
      {
        "holds": 0,
        "order": [
          "read access-token-2, 0 open queries",
          "read access-token-2, 0 open queries",
          "read access-token-2, 0 open queries",
          "release",
        ],
      }
    `)
  }, 30_000)

  test('reads the session file only once before the refresh lock opens', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    onTestFinished(() => Fs.rm(directory, { force: true, recursive: true }))
    const store = Store.file(Path.join(directory, 'sessions.json'))
    const { id } = await expired(replica(store))
    let reads = 0
    const waiting = Promise.withResolvers<void>()
    const waiter = replica({
      ...store,
      getItem(key) {
        reads++
        return store.getItem(key)
      },
      lock(name, fn, options) {
        waiting.resolve()
        return store.lock!(name, fn, options)
      },
    })
    const key = `tempo-id:session:${id}`
    let reading: Promise<unknown> | undefined

    await store.lock!(`tempo-id:refresh:${id}`, async () => {
      reading = waiter.get({ id })
      await waiting.promise
      const stored = (await store.getItem(key)) as Record<string, unknown>
      await store.setItem(key, { ...stored, expiresAt: Date.now() + 3_600_000 })
      // A waiter that polls the file would finish before the release.
      await expect
        .poll(() => reads, { timeout: 300 })
        .toBeGreaterThan(1)
        .catch(() => undefined)
      expect(reads).toMatchInlineSnapshot(`1`)
    })
    await reading
    expect(reads).toMatchInlineSnapshot(`2`)
  })

  test('returns after a read of the wait settles that the lock overtook', async () => {
    const issuer = await rotating({ unanswered: [] })
    const store = Store.memory()
    const { id } = await expired(
      BackendSessions.create(issuer.auth, { shared: true, store }),
    )
    const key = `tempo-id:session:${id}`
    const polling = Promise.withResolvers<void>()
    const answered = Promise.withResolvers<void>()
    const events: string[] = []
    let reads = 0
    const waiter = BackendSessions.create(issuer.auth, {
      shared: true,
      store: {
        ...store,
        async getItem(name) {
          const value = await store.getItem(name)
          // The first read precedes the wait, and the second one runs during it.
          if (name !== key || ++reads !== 2) return value
          polling.resolve()
          await answered.promise
          events.push('read settled')
          return value
        },
      },
    })
    let reading: Promise<unknown> | undefined

    await store.lock!(`tempo-id:refresh:${id}`, async () => {
      reading = waiter.get({ id }).then(() => events.push('returned'))
      await polling.promise
    })
    await expect
      .poll(async () => {
        const stored = (await store.getItem(key)) as { accessToken: string }
        return stored.accessToken
      })
      .toBe('access-token-2')
    answered.resolve()
    await reading

    expect(events).toMatchInlineSnapshot(`
      [
        "read settled",
        "returned",
      ]
    `)
  })

  test('rejects a refused token that replaces a stale first read during the lock wait', async () => {
    const issuer = await rotating({ unanswered: [] })
    const store = Store.memory()
    const sessions = BackendSessions.create(issuer.auth, {
      shared: true,
      store,
    })
    const { id } = await expired(sessions)
    const key = `tempo-id:session:${id}`
    const waiter = BackendSessions.create(issuer.auth, {
      shared: true,
      store: {
        ...store,
        async lock(name, fn, options) {
          const stored = (await store.getItem(key)) as Record<string, unknown>
          await store.setItem(key, {
            ...stored,
            accessToken: 'refused',
            expiresAt: Date.now() + 3_600_000,
          })
          return store.lock!(name, fn, options)
        },
      },
    })
    let reading: Promise<unknown> | undefined
    const events: string[] = []

    await store.lock!(`tempo-id:refresh:${id}`, async () => {
      reading = waiter.get({ id, refused: 'refused' }).then((session) => {
        if (session?.method === 'tempo-id') events.push(session.accessToken)
      })
      await expect
        .poll(() => events.length, { timeout: 300 })
        .toBeGreaterThan(0)
        .catch(() => undefined)
      events.push('release')
    })
    await reading

    expect(events).toMatchInlineSnapshot(`
      [
        "release",
        "access-token-2",
      ]
    `)
  })

  test('waits for the lock while the store holds the access token that an API refused', async () => {
    const issuer = await rotating({ unanswered: [] })
    const store = Store.memory()
    const sessions = BackendSessions.create(issuer.auth, {
      shared: true,
      store,
    })
    const { id } = await sessions.save({
      session: Session.from({
        accessToken: 'access-token',
        expiresAt: Date.now() + 3_600_000,
        refreshToken: 'refresh-token',
        user: { email: 'user@example.com', id: 'user_1' },
      }),
    })
    const key = `tempo-id:session:${id}`
    const reread = Promise.withResolvers<void>()
    let reads = 0
    const waiter = BackendSessions.create(issuer.auth, {
      shared: true,
      store: {
        ...store,
        getItem(name) {
          // The first read precedes the wait, and the later ones run during it.
          if (name === key && ++reads === 3) reread.resolve()
          return store.getItem(name)
        },
      },
    })
    let reading: Promise<Record<string, string> | undefined> | undefined

    await store.lock!(`tempo-id:refresh:${id}`, async () => {
      reading = waiter.headers({
        id,
        method: 'GET',
        refused: 'access-token',
        url: 'https://api.example.com',
      }) as typeof reading
      await reread.promise
    })

    expect({ headers: await reading, sent: issuer.sent })
      .toMatchInlineSnapshot(`
      {
        "headers": {
          "authorization": "Bearer access-token-2",
        },
        "sent": [
          "refresh-token",
        ],
      }
    `)
  }, 30_000)

  test('sends the refresh token no second time once another replica ended the session', async () => {
    const issuer = await rotating({ unanswered: ['503'] })
    const store = Store.memory()
    const a = BackendSessions.create(issuer.auth, { shared: true, store })
    const b = BackendSessions.create(issuer.auth, { shared: true, store })
    const { id } = await expired(a)

    const reading = a.get({ id })
    await issuer.received
    await b.end({ id, revoke: false })

    expect({ read: await reading, sent: issuer.sent }).toMatchInlineSnapshot(`
      {
        "read": undefined,
        "sent": [
          "refresh-token",
        ],
      }
    `)
  })

  test('ends the session, and throws the unanswered error, when no resend is answered', async () => {
    const issuer = await rotating({ unanswered: ['503', 'drop', '503'] })
    const sessions = BackendSessions.create(issuer.auth, {
      store: Store.memory(),
    })
    const { id } = await expired(sessions)

    const error = await sessions.get({ id }).catch((error: unknown) => error)

    expect({
      read: await sessions.get({ id }),
      sent: issuer.sent,
      status: (error as Accounts.RequestError).status,
    }).toMatchInlineSnapshot(`
      {
        "read": undefined,
        "sent": [
          "refresh-token",
          "refresh-token",
          "refresh-token",
        ],
        "status": 503,
      }
    `)
  }, 30_000)

  test('sends a refused refresh again when the store read before the resend fails', async () => {
    const issuer = await rotating({ unanswered: ['invalid_grant'] })
    const memory = Store.memory()
    let failures = 1
    const store = Store.from({
      ...memory,
      getItem(key) {
        // The read between the refusal and the resend.
        if (issuer.sent.length === 1 && failures-- > 0)
          throw new Error('The store is unavailable.')
        return memory.getItem(key)
      },
    })
    const sessions = BackendSessions.create(issuer.auth, {
      shared: true,
      store,
    })
    const { id } = await expired(sessions)

    const session = await sessions.get({ id }).catch((error: Error) => error)

    expect({
      accessToken: session && 'accessToken' in session && session.accessToken,
      failures,
      sent: issuer.sent,
    }).toMatchInlineSnapshot(`
      {
        "accessToken": "access-token-2",
        "failures": 0,
        "sent": [
          "refresh-token",
          "refresh-token",
        ],
      }
    `)
  })

  test('sends no refresh token again after its resends are refused and the store fails to delete the session', async () => {
    const issuer = await rotating({
      unanswered: ['503', 'invalid_grant', 'invalid_grant'],
    })
    const { update: _, ...memory } = Store.memory()
    let failures = 1
    const sessions = BackendSessions.create(issuer.auth, {
      store: Store.from({
        ...memory,
        removeItem(key) {
          if (issuer.sent.length === 3 && failures-- > 0)
            throw new Error('The store is unavailable.')
          return memory.removeItem(key)
        },
      }),
    })
    const { id } = await expired(sessions)

    const error = await sessions.get({ id }).catch((error: Error) => error)
    const read = await sessions.get({ id })

    expect({
      message: (error as Error).message,
      read,
      sent: issuer.sent,
    }).toMatchInlineSnapshot(`
      {
        "message": "The store is unavailable.",
        "read": undefined,
        "sent": [
          "refresh-token",
          "refresh-token",
          "refresh-token",
        ],
      }
    `)
  }, 30_000)

  test('sends a refused refresh again after a restart only within 20 seconds of the send that the restart ended', async () => {
    const reads = await Promise.all(
      [1_000, 17_500, 25_000].map(async (age) => {
        const issuer = await rotating({
          unanswered: ['invalid_grant', 'invalid_grant', 'invalid_grant'],
        })
        const store = Store.memory()
        const sessions = BackendSessions.create(issuer.auth, { store })
        const { id } = await expired(sessions)
        // An earlier process sent the token, and stopped before the answer.
        const key = `tempo-id:session:${id}`
        const stored = (await store.getItem(key)) as Record<string, unknown>
        await store.setItem(key, { ...stored, refreshSentAt: Date.now() - age })

        const session = await sessions.get({ id })

        return { sends: issuer.sent.length, session }
      }),
    )

    expect(reads).toMatchInlineSnapshot(`
      [
        {
          "sends": 3,
          "session": undefined,
        },
        {
          "sends": 2,
          "session": undefined,
        },
        {
          "sends": 1,
          "session": undefined,
        },
      ]
    `)
  }, 30_000)

  test('records the send of a refresh in a store of its own, and drops the record with the new tokens', async () => {
    const issuer = await rotating({ unanswered: ['stall'] })
    const store = Store.memory()
    const sessions = BackendSessions.create(issuer.auth, { store })
    const { id } = await expired(sessions)
    const key = `tempo-id:session:${id}`
    const recorded = async () =>
      typeof ((await store.getItem(key)) as { refreshSentAt?: unknown })
        .refreshSentAt

    // The send stays unanswered, as for a process that stops.
    void sessions.get({ id }).catch(() => undefined)
    await issuer.received
    const during = await recorded()
    const next = BackendSessions.create(issuer.auth, { store: remote(store) })
    const session = await next.get({ id })

    expect({
      after: await recorded(),
      during,
      read: Object.keys(session ?? {}).sort(),
    }).toMatchInlineSnapshot(`
      {
        "after": "undefined",
        "during": "number",
        "read": [
          "accessToken",
          "expiresAt",
          "id",
          "method",
          "receivedAt",
          "user",
        ],
      }
    `)
  }, 30_000)

  test('drops the record of a send that Tempo ID answered without new tokens, so the next refresh sends a refused token once', async () => {
    const issuer = await rotating({ unanswered: ['429', 'invalid_grant'] })
    const store = Store.memory()
    const sessions = BackendSessions.create(issuer.auth, { store })
    const { id } = await expired(sessions)

    const limited = await sessions.get({ id }).catch((error) => error.status)
    const stored = await store.getItem(`tempo-id:session:${id}`)
    const session = await sessions.get({ id })

    expect({
      limited,
      recorded: Object.hasOwn(stored as object, 'refreshSentAt'),
      sends: issuer.sent.length,
      session,
    }).toMatchInlineSnapshot(`
      {
        "limited": 429,
        "recorded": false,
        "sends": 2,
        "session": undefined,
      }
    `)
  })

  test('counts the lifetime of the tokens of a resend from the first send', async () => {
    const issuer = await rotating({ unanswered: ['503'] })
    const sessions = BackendSessions.create(issuer.auth, {
      store: Store.memory(),
    })
    const { id } = await expired(sessions)

    const reading = sessions.get({ id })
    await issuer.received
    const receivedAt = Date.now()
    const session = await reading

    expect({
      sent: issuer.sent.length,
      within: session!.expiresAt <= receivedAt + 3_600_000,
    }).toMatchInlineSnapshot(`
      {
        "sent": 2,
        "within": true,
      }
    `)
  })

  test("returns the refreshed session to each Worker request that waits for another request's refresh on one Store.memory", async () => {
    const worker = await refreshing()

    const first = worker.read()
    await worker.received
    const waiting = Array.from({ length: 2 }, () => worker.read())
    await expect.poll(() => worker.attempts()).toBe(3)
    worker.answer()
    const reads = await Promise.all([first, ...waiting])

    expect({ reads, sent: worker.sent }).toMatchInlineSnapshot(`
      {
        "reads": [
          {
            "body": "access-token-2",
            "status": 200,
          },
          {
            "body": "access-token-2",
            "status": 200,
          },
          {
            "body": "access-token-2",
            "status": 200,
          },
        ],
        "sent": [
          "refresh-token",
        ],
      }
    `)
  }, 60_000)

  test('answers a Worker request whose wait for a stalled refresh reaches its limit, sends no second refresh, and keeps the session', async () => {
    const worker = await refreshing({ stalled: true })

    const first = worker.read()
    await worker.received
    const waiting = await worker.read()
    const sent = [...worker.sent]
    worker.answer()
    await first
    const next = await worker.read()

    expect({ next, sent, waiting }).toMatchInlineSnapshot(`
      {
        "next": {
          "body": "access-token-2",
          "status": 200,
        },
        "sent": [],
        "waiting": {
          "body": "temporarily_unavailable",
          "status": 408,
        },
      }
    `)
  }, 60_000)

  test('takes no expiring lease that lets another instance resend a refresh token after a stalled request', async () => {
    const issuer = await rotating({ unanswered: [] })
    const signed: string[] = []
    const release = Promise.withResolvers<void>()
    const leases: (number | undefined)[] = []
    const memory = Store.memory()
    const store = Store.from({
      ...memory,
      lock(key, fn, options) {
        if (key.startsWith('tempo-id:refresh:')) leases.push(options?.lease)
        return memory.lock!(key, fn, options)
      },
    })
    const instance = (name: string) =>
      BackendSessions.create(
        Accounts.create({
          async clientAssertion() {
            signed.push(name)
            await release.promise
            return 'assertion'
          },
          clientId: 'app',
          url: issuer.auth.url,
        }).config,
        { store },
      )
    const [slow, waiting] = [instance('slow'), instance('waiting')]
    const { id } = await expired(slow)

    const reading = slow.get({ id })
    await expect.poll(() => signed.length).toBe(1)
    const second = waiting.get({ id })
    await expect.poll(() => leases.length).toBe(2)
    release.resolve()
    const sessions = await Promise.all([reading, second])

    expect(leases).toMatchInlineSnapshot(`
      [
        undefined,
        undefined,
      ]
    `)
    expect({
      accessTokens: sessions.map(
        (session) => session && 'accessToken' in session && session.accessToken,
      ),
      sent: issuer.sent,
      signed,
    }).toMatchInlineSnapshot(`
      {
        "accessTokens": [
          "access-token-2",
          "access-token-2",
        ],
        "sent": [
          "refresh-token",
        ],
        "signed": [
          "slow",
        ],
      }
    `)
  }, 60_000)

  test('refreshes a session that replaced another during an unanswered refresh, once its access token expired', async () => {
    const issuer = await rotating({ unanswered: ['503'] })
    const store = Store.memory()
    const a = BackendSessions.create(issuer.auth, { shared: true, store })
    const b = BackendSessions.create(issuer.auth, { shared: true, store })
    const { id } = await expired(a)

    const reading = a.get({ id })
    await issuer.received
    await b.save({
      id,
      session: Session.from({
        accessToken: 'access-token-b',
        expiresAt: Date.now(),
        refreshToken: 'refresh-token-b',
        user: { email: 'user@example.com', id: 'user_1' },
      }),
    })
    const session = await reading

    expect({
      accessToken: session && 'accessToken' in session && session.accessToken,
      sent: issuer.sent,
    }).toMatchInlineSnapshot(`
      {
        "accessToken": "access-token-2",
        "sent": [
          "refresh-token",
          "refresh-token-b",
        ],
      }
    `)
  })

  test('sends an unanswered refresh once on a shared store without `lock`', async () => {
    const issuer = await rotating({ unanswered: ['503'] })
    const { lock: _, ...memory } = Store.memory()
    const sessions = BackendSessions.create(issuer.auth, {
      shared: true,
      store: Store.from(memory),
    })
    const { id } = await expired(sessions)

    const error = await sessions.get({ id }).catch((error: unknown) => error)

    expect({
      read: await sessions.get({ id }),
      sent: issuer.sent,
      status: (error as Accounts.RequestError).status,
    }).toMatchInlineSnapshot(`
      {
        "read": undefined,
        "sent": [
          "refresh-token",
        ],
        "status": 503,
      }
    `)
  })

  test('calls the signer of the app once for a refresh whose client assertion fails with a server error', async () => {
    const issuer = await rotating({ unanswered: [] })
    let signed = 0
    const { config } = Accounts.create({
      clientAssertion() {
        signed++
        return Promise.reject(
          new Accounts.RequestError({
            code: 'server_error',
            message: 'The signer is unavailable.',
            status: 503,
          }),
        )
      },
      clientId: 'app',
      url: String(issuer.auth.url),
    })
    const sessions = BackendSessions.create(config, { store: Store.memory() })
    const { id } = await expired(sessions)

    const error = await sessions.get({ id }).catch((error: Error) => error)

    expect({
      message: (error as Error).message,
      sent: issuer.sent,
      signed,
    }).toMatchInlineSnapshot(`
      {
        "message": "The signer is unavailable.",
        "sent": [],
        "signed": 1,
      }
    `)
  })

  test('sends the refresh token no second time once another replica ended the session during the client assertion of the resend', async () => {
    const issuer = await rotating({ unanswered: ['503'] })
    const store = Store.memory()
    const signing = Promise.withResolvers<void>()
    const ended = Promise.withResolvers<void>()
    let signed = 0
    const { config } = Accounts.create({
      async clientAssertion() {
        signed++
        if (signed === 2) {
          signing.resolve()
          await ended.promise
        }
        return 'assertion'
      },
      clientId: 'app',
      url: String(issuer.auth.url),
    })
    const a = BackendSessions.create(config, { shared: true, store })
    const b = BackendSessions.create(config, { shared: true, store })
    const { id } = await expired(a)

    const reading = a.get({ id })
    await signing.promise
    await b.end({ id, revoke: false })
    ended.resolve()

    expect({ read: await reading, sent: issuer.sent }).toMatchInlineSnapshot(`
      {
        "read": undefined,
        "sent": [
          "refresh-token",
        ],
      }
    `)
  })

  test('sends no refresh token that another replica rotated while the client assertion of the first send stalled past 20 seconds', async () => {
    const issuer = await rotating({ unanswered: [] })
    const store = Store.memory()
    const signing = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const { config } = Accounts.create({
      async clientAssertion() {
        signing.resolve()
        await release.promise
        return 'assertion'
      },
      clientId: 'app',
      url: String(issuer.auth.url),
    })
    // The lease of a stalled replica's lock ends, so the lock orders neither replica.
    const stalled = BackendSessions.create(config, {
      shared: true,
      store: remote(store),
    })
    const { id } = await expired(stalled)
    const started = performance.now()

    const reading = stalled.get({ id })
    await signing.promise
    const key = `tempo-id:session:${id}`
    const stored = (await store.getItem(key)) as Record<string, unknown>
    await store.setItem(key, {
      ...stored,
      accessToken: 'access-token-3',
      expiresAt: Date.now() + 3_600_000,
      refreshToken: 'refresh-token-3',
    })
    await expect
      .poll(() => performance.now() - started, {
        interval: 500,
        timeout: 30_000,
      })
      .toBeGreaterThan(21_000)
    release.resolve()
    const session = await reading

    expect({
      accessToken: session && 'accessToken' in session && session.accessToken,
      sent: issuer.sent,
    }).toMatchInlineSnapshot(`
      {
        "accessToken": "access-token-3",
        "sent": [],
      }
    `)
  }, 40_000)

  test('ends the session at the deadline of its refresh when a resend stalls', async () => {
    const issuer = await rotating({ unanswered: ['503', 'stall'] })
    const sessions = BackendSessions.create(issuer.auth, {
      store: Store.memory(),
    })
    const { id } = await expired(sessions)

    const error = await sessions.get({ id }).catch((error: unknown) => error)

    expect({
      read: await sessions.get({ id }),
      sent: issuer.sent,
      status: (error as Accounts.RequestError).status,
    }).toMatchInlineSnapshot(`
      {
        "read": undefined,
        "sent": [
          "refresh-token",
          "refresh-token",
        ],
        "status": 0,
      }
    `)
  }, 35_000)
})

describe('machines.wait', () => {
  const session: NonNullable<BackendSessions.machines.wait.Context['session']> =
    Session.from({
      accessToken: 'access-token-2',
      expiresAt: 1_900_000_000_000,
      refreshToken: 'refresh-token-2',
      user: { email: 'user@example.com', id: 'user_1' },
    })

  test('keeps waiting after a failed read and a stale read, then leaves the wait with the refreshed session', async () => {
    const left: number[] = []
    const results = [
      () => Promise.reject(new Error('Connection lost.')),
      () => Promise.resolve(undefined),
      () => Promise.resolve(session),
    ]
    const actor = createActor(
      BackendSessions.machines.wait.provide({
        actions: { leave: (args) => void left.push(args.context.reads) },
        actors: {
          read: fromPromise<BackendSessions.machines.wait.Context['session']>(
            () => results.shift()!(),
          ),
        },
        delays: { interval: 1 },
      }),
      { input: { shared: true } },
    ).start()
    onTestFinished(() => void actor.stop())

    const refreshed = await waitFor(actor, (snapshot) =>
      snapshot.matches('refreshed'),
    )

    expect({
      accessToken:
        refreshed.context.session &&
        'accessToken' in refreshed.context.session &&
        refreshed.context.session.accessToken,
      left,
      reads: refreshed.context.reads,
    }).toMatchInlineSnapshot(`
      {
        "accessToken": "access-token-2",
        "left": [
          3,
        ],
        "reads": 3,
      }
    `)
  })

  test('reads each 50 ms four times, then doubles the time before each read up to one second', () => {
    const { wait } = BackendSessions.machines
    const delays: unknown[] = []
    let [snapshot, actions] = initialTransition(wait, { shared: true })

    for (let reads = 0; reads < 10; reads += 1) {
      delays.push(
        ...actions
          .filter((action) => action.type === 'xstate.raise')
          .map((action) => (action.params as { delay: number }).delay),
      )
      // The interval runs out, and the read returns no refreshed session.
      for (const event of [
        internal.interval,
        { output: undefined, type: internal.done.type },
      ])
        [snapshot, actions] = transition(
          wait,
          snapshot,
          event as unknown as BackendSessions.machines.wait.Event,
        )
    }

    expect(delays).toMatchInlineSnapshot(`
      [
        50,
        50,
        50,
        50,
        100,
        200,
        400,
        800,
        1000,
        1000,
      ]
    `)
  })

  test('reaches every state along its shortest paths, and handles every event type', () => {
    const snapshots = getShortestPaths(
      BackendSessions.machines.wait,
      traversal,
    ).map((path) => path.state)

    const reached = new Set(snapshots.map((snapshot) => snapshot.value))
    const handled = new Set(
      snapshots.flatMap((snapshot) =>
        traversal
          .events(snapshot)
          .filter((event) => snapshot.can(event))
          .map((event) => event.type),
      ),
    )

    expect([...reached].sort()).toMatchInlineSnapshot(`
      [
        "held",
        "reading",
        "refreshed",
        "waiting",
      ]
    `)
    expect([...handled].sort()).toEqual(Object.keys(events).sort())
  })

  test('reads no session while no other instance shares the store', () => {
    const snapshots = getShortestPaths(BackendSessions.machines.wait, {
      ...traversal,
      input: { shared: false },
    }).map((path) => path.state.value)

    expect([...new Set(snapshots)].sort()).toMatchInlineSnapshot(`
      [
        "held",
        "waiting",
      ]
    `)
  })

  /** The events of the interval and of the read, which the machine sends itself. */
  const internal = {
    done: { output: session, type: 'xstate.done.actor.read' },
    error: {
      error: new Error('Connection lost.'),
      type: 'xstate.error.actor.read',
    },
    interval: { type: 'xstate.after.interval.wait.waiting' },
  } as const

  /** A machine event, or an event that the machine sends itself. */
  type Step =
    | BackendSessions.machines.wait.Event
    | (typeof internal)[keyof typeof internal]

  /** The events of each type that a snapshot can receive. */
  const events: {
    [type in Step['type']]: (
      snapshot: BackendSessions.machines.wait.Snapshot,
    ) => readonly Step[]
  } = {
    // The store runs the hold of a call once.
    'hold.start': (snapshot) =>
      snapshot.matches('held') ? [] : [{ type: 'hold.start' }],
    'xstate.after.interval.wait.waiting': (snapshot) =>
      snapshot.matches('waiting') ? [internal.interval] : [],
    'xstate.done.actor.read': (snapshot) =>
      snapshot.matches('reading') ? [internal.done] : [],
    'xstate.error.actor.read': (snapshot) =>
      snapshot.matches('reading') ? [internal.error] : [],
  }

  /** The traversal of the machine's graph, keyed by the state and whether a session is held. */
  const traversal = {
    // The traversal's type names only `Event`, though the machine handles every `Step`.
    events: (snapshot: BackendSessions.machines.wait.Snapshot) =>
      Object.values(events).flatMap((fn) =>
        fn(snapshot),
      ) as readonly BackendSessions.machines.wait.Event[],
    input: { shared: true },
    serializeState: (snapshot: BackendSessions.machines.wait.Snapshot) =>
      JSON.stringify([snapshot.value, snapshot.context.session !== undefined]),
  }
})

describe('BackendSessions.issuedAt', () => {
  test('reads the `iat` of an unpadded base64url payload, in milliseconds', () => {
    expect(
      BackendSessions.issuedAt('e30.eyJpYXQiOjF9.signature'),
    ).toMatchInlineSnapshot(`1000`)
  })

  test('reads no `iat` of a padded payload', () => {
    expect(
      BackendSessions.issuedAt('e30.eyJpYXQiOjEwfQ==.signature'),
    ).toMatchInlineSnapshot(`undefined`)
  })

  test('reads no `iat` of a payload with a long run of `=` before another character', () => {
    expect(
      BackendSessions.issuedAt(`e30.${'='.repeat(100_000)}e30.signature`),
    ).toMatchInlineSnapshot(`undefined`)
  })
})

describe('headers', () => {
  test('keeps the nonce of the last refusal, past an older nonce that a caller held, and names none in a proof for Tempo ID at the same origin', async () => {
    const { privateKey } = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify'],
    )
    const dpop = await Dpop.fromJwk(
      await crypto.subtle.exportKey('jwk', privateKey),
    )
    const encode = (value: unknown) =>
      Buffer.from(JSON.stringify(value)).toString('base64url')
    const url = 'http://127.0.0.1:9'
    const { config } = Accounts.create({ clientId: 'app', dpop, url })
    const sessions = BackendSessions.create(config, { store: Store.memory() })
    const { id } = await sessions.save({
      session: Session.from({
        accessToken: `${encode({ alg: 'none' })}.${encode({ cnf: { jkt: Dpop.thumbprint(dpop) } })}.signature`,
        expiresAt: Date.now() + 3_600_000,
        user: { email: 'user@example.com', id: 'user_1' },
      }),
    })
    const nonce = async (
      options: Partial<Parameters<typeof sessions.headers>[0]> = {},
    ) => {
      const headers = await sessions.headers({
        id,
        method: 'POST',
        url: `${url}/path`,
        ...options,
      })
      const proof = new Headers(headers).get('dpop')!.split('.')[1]!
      const claims = JSON.parse(Buffer.from(proof, 'base64url').toString()) as {
        nonce?: string | undefined
      }
      return claims.nonce ?? null
    }

    expect({
      first: await nonce(),
      refusal: await nonce({ nonce: 'nonce-2', refusedNonce: true }),
      held: await nonce({ nonce: 'nonce-1' }),
      later: await nonce(),
      tempoId: await nonce({ tempoId: true }),
    }).toMatchInlineSnapshot(`
      {
        "first": null,
        "held": "nonce-1",
        "later": "nonce-2",
        "refusal": "nonce-2",
        "tempoId": null,
      }
    `)
  })
})

/**
 * Returns the data of `store` as another process reads it, without the `lock` that orders the
 * calls of one process.
 */
function remote(store: Store.Store): Store.Store {
  return { ...store, lock: undefined }
}

/** Returns the sessions of one replica of a backend on `store`. */
function replica(store: Store.Store) {
  const accounts = Accounts.create({
    clientId: 'https://app.example.com',
    url: 'http://127.0.0.1:9',
  })
  return BackendSessions.create(accounts.config, { shared: true, store })
}

/**
 * Runs a Worker that reads one expired session, with an instance for each request on one
 * `Store.memory`, against a token endpoint that holds its first answer until `answer`. `received`
 * resolves once the endpoint receives the first refresh. With `stalled`, the client assertion of the
 * first refresh waits for `answer` instead, which no request deadline ends.
 */
async function refreshing(options: { stalled?: boolean | undefined } = {}) {
  const { stalled = false } = options
  const answered = Promise.withResolvers<void>()
  const received = Promise.withResolvers<void>()
  const sent: string[] = []
  const server = Http.createServer((request, response) => {
    void Consumers.text(request).then(async (body) => {
      if (request.url === '/sign') {
        received.resolve()
        await answered.promise
        response.end('assertion')
        return
      }
      sent.push(String(new URLSearchParams(body).get('refresh_token')))
      received.resolve()
      if (sent.length === 1) await answered.promise
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({
          access_token: 'access-token-2',
          expires_in: 3600,
          refresh_token: 'refresh-token-2',
          token_type: 'Bearer',
        }),
      )
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  )
  const { port } = server.address() as AddressInfo
  const output = await Esbuild.build({
    bundle: true,
    conditions: ['workerd', 'worker', 'browser'],
    external: ['cloudflare:workers'],
    format: 'esm',
    logLevel: 'silent',
    platform: 'browser',
    stdin: {
      contents: `
        import * as Accounts from '../Accounts.ts'
        import * as Store from '../Store.ts'
        import { backend } from '../plugins/backend.ts'
        const id = 'a'.repeat(43)
        let attempts = 0
        const memory = Store.memory()
        const store = Store.from({
          ...memory,
          lock(key, fn, options) {
            if (key.startsWith('tempo-id:refresh:')) attempts++
            return memory.lock(key, fn, options)
          },
        })
        let saved = false
        export default {
          async fetch(request) {
            if (new URL(request.url).pathname === '/attempts') return Response.json(attempts)
            const accounts = Accounts.create({
              ${stalled ? `async clientAssertion() { return await (await fetch('http://127.0.0.1:${port}/sign')).text() },` : ''}
              clientId: 'https://app.example.com',
              plugins: [backend({ store })],
              url: 'http://127.0.0.1:${port}',
            })
            if (!saved) {
              saved = true
              await accounts.backend.save({
                id,
                session: {
                  accessToken: 'access-token',
                  expiresAt: Date.now(),
                  refreshToken: 'refresh-token',
                  user: { email: 'user@example.com', id: 'user_1' },
                },
              })
            }
            const session = await accounts.backend.get({ id }).catch((error) => {
              if (error instanceof Accounts.RequestError) return error
              throw error
            })
            if (session instanceof Accounts.RequestError)
              return new Response(session.code, { status: session.status })
            return new Response(session?.accessToken ?? 'signed out')
          },
        }
      `,
      loader: 'ts',
      resolveDir: import.meta.dirname,
    },
    write: false,
  })
  const miniflare = new Miniflare(
    convertV4MiniflareOptions({
      compatibilityDate: '2026-10-01',
      compatibilityFlags: ['nodejs_compat'],
      modules: true,
      script: output.outputFiles[0]!.text,
    }),
  )
  onTestFinished(() => miniflare.dispose())
  const url = await miniflare.ready

  return {
    answer: () => answered.resolve(),
    async attempts() {
      return Number(await (await fetch(new URL('/attempts', url))).text())
    },
    async read() {
      const response = await fetch(url)
      const body = await response.text()
      // The runtime's error page names the cause on its first line.
      return { body: body.split('\n')[0], status: response.status }
    },
    received: received.promise,
    sent,
  }
}

/**
 * Starts a token endpoint that refuses the first refresh with `invalid_grant`, and rotates at each
 * later one. `auth` returns a configuration whose signer receives the count of its calls.
 */
async function refusing() {
  const sent: string[] = []
  const server = Http.createServer((request, response) => {
    void Consumers.text(request).then((body) => {
      sent.push(String(new URLSearchParams(body).get('refresh_token')))
      const refused = sent.length === 1
      response.writeHead(refused ? 400 : 200, {
        'content-type': 'application/json',
      })
      response.end(
        JSON.stringify(
          refused
            ? { error: 'invalid_grant' }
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
  return {
    auth(sign: (signed: number) => Promise<string>) {
      let signed = 0
      return Accounts.create({
        clientAssertion: () => sign(++signed),
        clientId: 'app',
        url: `http://127.0.0.1:${port}`,
      }).config
    },
    sent,
  }
}

/**
 * Starts an issuer that rotates `refresh-token` at its first request, and replays the rotated tokens
 * to each later one. It answers the first requests as `unanswered` lists: `503` as a proxy does,
 * `drop` with a closed connection, `invalid_grant` as during an overlap, and `stall` never.
 */
async function rotating(options: {
  unanswered: readonly ('429' | '503' | 'drop' | 'invalid_grant' | 'stall')[]
}) {
  const sent: string[] = []
  const received = Promise.withResolvers<void>()
  const server = Http.createServer((request, response) => {
    void Consumers.text(request).then((body) => {
      const answer = options.unanswered[sent.length]
      sent.push(String(new URLSearchParams(body).get('refresh_token')))
      received.resolve()
      if (answer === 'stall') return
      if (answer === 'drop') {
        request.socket.destroy()
        return
      }
      const status =
        answer === '429' || answer === '503'
          ? Number(answer)
          : answer === 'invalid_grant'
            ? 400
            : 200
      response.writeHead(status, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify(
          status === 200
            ? {
                access_token: 'access-token-2',
                expires_in: 3600,
                refresh_token: 'refresh-token-2',
                token_type: 'Bearer',
              }
            : { error: status === 400 ? 'invalid_grant' : 'server_error' },
        ),
      )
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  )
  const { port } = server.address() as AddressInfo
  const auth = Accounts.create({
    clientId: 'https://app.example.com',
    url: `http://127.0.0.1:${port}`,
  }).config
  return { auth, received: received.promise, sent }
}

/** Saves a session whose access token expired, with the refresh token `refresh-token`. */
function expired(sessions: BackendSessions.create.ReturnType) {
  return sessions.save({
    session: Session.from({
      accessToken: 'access-token',
      expiresAt: Date.now(),
      refreshToken: 'refresh-token',
      user: { email: 'user@example.com', id: 'user_1' },
    }),
  })
}
