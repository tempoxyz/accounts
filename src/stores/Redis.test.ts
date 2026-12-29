/**
 * Tests of `Store.redis` with an `ioredis` client, against Redis in a container.
 * @module
 */
import * as Esbuild from 'esbuild'
import * as ChildProcess from 'node:child_process'
import * as Path from 'node:path'
import * as Util from 'node:util'
import * as V8 from 'node:v8'
import * as Vm from 'node:vm'
import { Cluster, Redis as IORedis } from 'ioredis'
import { GenericContainer, Wait } from 'testcontainers'
import { describe, expect, test } from 'vite-plus/test'
import { createActor, initialTransition, transition, waitFor } from 'xstate'
import { getShortestPaths } from 'xstate/graph'
import * as Accounts from '../Accounts.js'
import * as Api from '../internal/Api.js'
import * as BackendSessions from '../internal/BackendSessions.js'
import * as Session from '../Session.js'
import * as Redis from './Redis.js'

describe('Store.redis', () => {
  test('behavior: a refusal of the server quotes no key or value of the command', async () => {
    // A server without `GETDEL`, such as a managed Redis that disables it, quotes the key in its
    // refusal.
    const container = await new GenericContainer('redis:7.4-alpine')
      .withCommand(['redis-server', '--rename-command', 'GETDEL', ''])
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start()
    const options = {
      host: container.getHost(),
      port: container.getMappedPort(6379),
    }
    // A user without the store's commands receives a refusal of each command from Redis.
    const admin = new IORedis(options)
    await admin.call(
      'ACL',
      'SETUSER',
      'app',
      'on',
      'nopass',
      '~*',
      '+@all',
      '-del',
      '-get',
      '-set',
    )
    const client = new IORedis({ ...options, username: 'app' })
    const store = Redis.create({
      sendCommand: (args) => client.call(...(args as [string, ...string[]])),
    })
    const key = 'tempo-id:session:3Jb7cQx9'
    const secret = 'refresh-token-4Fv8Kd2w'

    const errors = await Promise.all([
      store
        .setItem(key, { refreshToken: secret })
        .catch((error: Error) => error),
      store.getItem(key).catch((error: Error) => error),
      store.takeItem!(key).catch((error: Error) => error),
      store.removeItem(key).catch((error: Error) => error),
    ])
    admin.disconnect()
    client.disconnect()
    await container.stop()

    expect(
      (errors as Error[]).map((error) => {
        const text = Util.inspect(error, { depth: Infinity })
        return {
          message: error.message,
          quotes: text.includes(key) || text.includes(secret),
        }
      }),
    ).toMatchInlineSnapshot(`
      [
        {
          "message": "SET failed with NOPERM.",
          "quotes": false,
        },
        {
          "message": "GET failed with NOPERM.",
          "quotes": false,
        },
        {
          "message": "GETDEL failed with ERR.",
          "quotes": false,
        },
        {
          "message": "DEL failed with NOPERM.",
          "quotes": false,
        },
      ]
    `)
  }, 120_000)
  test('behavior: refreshes under the lock a session that a save replaces with one that can refresh while a read of the ended session is in flight', async () => {
    const container = await new GenericContainer('redis:7.4-alpine')
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start()
    const client = new IORedis({
      host: container.getHost(),
      port: container.getMappedPort(6379),
    })
    const commands: string[] = []
    const store = Redis.create({
      sendCommand: (args) => {
        commands.push(args[0]!)
        return client.call(...(args as [string, ...string[]]))
      },
    })
    const accounts = Accounts.create({
      clientId: 'https://app.example.com',
      url: 'http://127.0.0.1:9',
    })
    const sessions = BackendSessions.create(accounts.config, {
      shared: true,
      store,
    })
    const user = { email: 'user@example.com', id: 'user_1' }
    // The access token ended, and no refresh token renews it.
    const { id } = await sessions.save({
      session: Session.from({
        accessToken: 'access-token',
        expiresAt: Date.now() - 1000,
        user,
      }),
    })
    commands.length = 0

    // Redis answers the read with the ended session, and then runs the save's write of a session
    // whose access token also ended, but which a refresh token renews.
    await Promise.allSettled([
      sessions.get({ id }),
      sessions.save({
        id,
        session: Session.from({
          accessToken: 'access-token-2',
          expiresAt: Date.now() - 1000,
          refreshToken: 'refresh-token-2',
          user,
        }),
      }),
    ])
    client.disconnect()
    await container.stop()

    // The refresh of the replacement takes the lock (`SET` with `NX`), and reads the session
    // before each of the two resends of the unanswered refresh (`GET`). It deletes the session only
    // if it still holds the refresh token that the refresh read (`GET` and `EVAL`), and releases the
    // lock (`EVAL`).
    expect(commands).toMatchInlineSnapshot(`
      [
        "GET",
        "SET",
        "GET",
        "SET",
        "GET",
        "GET",
        "GET",
        "GET",
        "EVAL",
        "EVAL",
      ]
    `)
  }, 120_000)

  test('behavior: keeps a session that a save writes while a read of the ended session is in flight', async () => {
    const container = await new GenericContainer('redis:7.4-alpine')
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start()
    const client = new IORedis({
      host: container.getHost(),
      port: container.getMappedPort(6379),
    })
    const commands: string[] = []
    const store = Redis.create({
      sendCommand: (args) => {
        commands.push(args[0]!)
        return client.call(...(args as [string, ...string[]]))
      },
    })
    const accounts = Accounts.create({
      clientId: 'https://app.example.com',
      url: 'http://127.0.0.1:9',
    })
    const sessions = BackendSessions.create(accounts.config, {
      shared: true,
      store,
    })
    const user = { email: 'user@example.com', id: 'user_1' }
    // The access token ended, and no refresh token renews it.
    const { id } = await sessions.save({
      session: Session.from({
        accessToken: 'access-token',
        expiresAt: Date.now() - 1000,
        user,
      }),
    })
    commands.length = 0

    // Redis answers the read with the ended session, and then runs the save's write.
    const [read] = await Promise.all([
      sessions.get({ id }),
      sessions.save({
        id,
        session: Session.from({
          accessToken: 'access-token-2',
          expiresAt: Date.now() + 3_600_000,
          user,
        }),
      }),
    ])
    const stored = await client.exists(`tempo-id:session:${id}`)
    client.disconnect()
    await container.stop()

    expect({
      commands,
      read: read && 'accessToken' in read ? read.accessToken : read,
      stored,
    }).toMatchInlineSnapshot(`
      {
        "commands": [
          "GET",
          "SET",
          "GET",
        ],
        "read": "access-token-2",
        "stored": 1,
      }
    `)
  }, 120_000)

  test('behavior: ends a session that cannot refresh in two reads and one conditional deletion, without the refresh lock', async () => {
    const container = await new GenericContainer('redis:7.4-alpine')
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start()
    const client = new IORedis({
      host: container.getHost(),
      port: container.getMappedPort(6379),
    })
    const commands: string[][] = []
    const store = Redis.create({
      sendCommand: (args) => {
        commands.push(args)
        return client.call(...(args as [string, ...string[]]))
      },
    })
    const accounts = Accounts.create({
      clientId: 'https://app.example.com',
      url: 'http://127.0.0.1:9',
    })
    const sessions = BackendSessions.create(accounts.config, {
      shared: true,
      store,
    })
    // The access token ended, and no refresh token renews it.
    const { id } = await sessions.save({
      session: Session.from({
        accessToken: 'access-token',
        expiresAt: Date.now() - 1000,
        user: { email: 'user@example.com', id: 'user_1' },
      }),
    })
    const key = `tempo-id:session:${id}`
    // An earlier release accepted custom IDs such as `<id>:lock`.
    const neighbor = await client.get(key)
    await client.set(`${key}:lock`, neighbor!)
    commands.length = 0

    const session = await sessions.get({ id })
    const stored = await client.exists(key)
    const kept = (await client.get(`${key}:lock`)) === neighbor
    client.disconnect()
    await container.stop()

    expect({
      commands: commands.map(([name]) => name),
      kept,
      keys: commands.filter(([name]) => name === 'EVAL').map((args) => args[2]),
      quotes: commands.some(
        (args) =>
          args.includes(neighbor!) ||
          args.some((arg) => arg.includes('access-token')),
      ),
      session,
      stored,
    }).toMatchInlineSnapshot(`
      {
        "commands": [
          "GET",
          "GET",
          "EVAL",
        ],
        "kept": true,
        "keys": [
          "1",
        ],
        "quotes": false,
        "session": undefined,
        "stored": 0,
      }
    `)
  }, 120_000)

  test('behavior: bounds conditional deletion when reads stay behind the primary', async () => {
    const container = await new GenericContainer('redis:7.4-alpine')
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start()
    const options = {
      host: container.getHost(),
      port: container.getMappedPort(6379),
    }
    const primary = new IORedis(options)
    const replica = new IORedis({ ...options, db: 1 })
    try {
      const key = 'session'
      await Promise.all([
        primary.set(key, '"replacement"'),
        replica.set(key, '"expired"'),
      ])
      let comparisons = 0
      const store = Redis.create({
        sendCommand(args) {
          // Separate databases keep reads stale without a race against replication.
          if (args[0] === 'GET') return replica.get(key)
          if (++comparisons > 3) throw new Error('Unexpected extra comparison.')
          return primary.call(...(args as [string, ...string[]]))
        },
      })

      await expect(
        store.removeItemIf!(key, (value) => value === 'expired'),
      ).rejects.toThrowErrorMatchingInlineSnapshot(
        `[Error: Refused deletion: the store found another value three times.]`,
      )
      expect(comparisons).toMatchInlineSnapshot(`3`)
      expect(await primary.get(key)).toMatchInlineSnapshot(`""replacement""`)
    } finally {
      primary.disconnect()
      replica.disconnect()
      await container.stop()
    }
  }, 120_000)

  test('behavior: keeps a save that Redis Cluster receives just before the conditional deletion', async () => {
    const container = await new GenericContainer('redis:7.4-alpine')
      .withCommand(['redis-server', '--cluster-enabled', 'yes'])
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start()
    const client = new IORedis({
      host: container.getHost(),
      port: container.getMappedPort(6379),
    })
    try {
      await client.call('CLUSTER', 'ADDSLOTSRANGE', '0', '16383')
      await expect
        .poll(async () => String(await client.call('CLUSTER', 'INFO')), {
          timeout: 30_000,
        })
        .toContain('cluster_state:ok')
      const config = Accounts.from({ clientId: 'https://app.example.com' })
      const peer = BackendSessions.create(config, {
        store: Redis.create({
          sendCommand: (args) =>
            client.call(...(args as [string, ...string[]])),
        }),
      })
      const id = 'session_1'
      const key = `tempo-id:session:${id}`
      const user = { email: 'user@example.com', id: 'user_1' }
      const session = Session.from({
        accessToken: 'new',
        expiresAt: Date.now() + 3_600_000,
        user,
      })
      const commands: string[] = []
      const reader = BackendSessions.create(config, {
        store: Redis.create({
          async sendCommand(args) {
            commands.push(args[0]!)
            if (args[0] === 'EVAL' && commands.length === 3)
              await peer.save({ id, session })
            return client.call(...(args as [string, ...string[]]))
          },
        }),
      })
      await peer.save({
        id,
        session: Session.from({
          accessToken: 'old',
          expiresAt: Date.now() - 1000,
          user,
        }),
      })
      await client.set(`${key}:lock`, (await client.get(key))!)

      const read = await reader.get({ id })
      const saved = await peer.get({ id })

      expect(commands).toEqual(['GET', 'GET', 'EVAL', 'GET'])
      expect(read?.method === 'tempo-id' && read.accessToken).toBe('new')
      expect(saved?.method === 'tempo-id' && saved.accessToken).toBe('new')
    } finally {
      client.disconnect()
      await container.stop()
    }
  }, 120_000)

  test('behavior: closes each session of a `sid` that two replicas on one Redis link at the same time', async () => {
    const container = await new GenericContainer('redis:7.4-alpine')
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start()
    const options = {
      host: container.getHost(),
      port: container.getMappedPort(6379),
    }
    // Each replica holds its own connection, as each process of a backend does.
    const clients = [new IORedis(options), new IORedis(options)]
    await Promise.all(clients.map((client) => client.ping()))
    const [a, b] = clients.map((client) => {
      const accounts = Accounts.create({
        clientId: 'https://app.example.com',
        url: 'http://127.0.0.1:9',
      })
      const store = Redis.create({
        sendCommand: (args) => client.call(...(args as [string, ...string[]])),
      })
      return BackendSessions.create(accounts.config, { shared: true, store })
    }) as [
      ReturnType<typeof BackendSessions.create>,
      ReturnType<typeof BackendSessions.create>,
    ]
    const expiresAt = Date.now() + 3_600_000
    const sids = Array.from({ length: 10 }, (_, index) => `sid-${index}`)

    await Promise.all(
      sids.flatMap((sid) => [
        a.link({ expiresAt, id: `a-${sid}`, sid }),
        b.link({ expiresAt, id: `b-${sid}`, sid }),
      ]),
    )
    const closed = await Promise.all(sids.map((sid) => a.close({ sid })))
    for (const client of clients) client.disconnect()
    await container.stop()

    expect(closed.map((entries) => entries.length)).toMatchInlineSnapshot(`
      [
        2,
        2,
        2,
        2,
        2,
        2,
        2,
        2,
        2,
        2,
      ]
    `)
  }, 120_000)

  test('behavior: links a session of a `sid` in a read and a conditional write', async () => {
    const container = await new GenericContainer('redis:7.4-alpine')
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start()
    const client = new IORedis({
      host: container.getHost(),
      port: container.getMappedPort(6379),
    })
    const commands: string[] = []
    const accounts = Accounts.create({
      clientId: 'https://app.example.com',
      url: 'http://127.0.0.1:9',
    })
    const store = Redis.create({
      sendCommand(args) {
        commands.push(args[0]!)
        return client.call(...(args as [string, ...string[]]))
      },
    })
    const sessions = BackendSessions.create(accounts.config, {
      shared: true,
      store,
    })

    await sessions.link({
      expiresAt: Date.now() + 3_600_000,
      id: 'a-sid',
      sid: 'sid',
    })
    client.disconnect()
    await container.stop()

    expect(commands).toMatchInlineSnapshot(`
      [
        "GET",
        "EVAL",
        "GET",
        "GET",
      ]
    `)
  }, 120_000)

  test('behavior: writes no update while a replica without `update` holds the lock of the key', async () => {
    const container = await new GenericContainer('redis:7.4-alpine')
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start()
    const client = new IORedis({
      host: container.getHost(),
      port: container.getMappedPort(6379),
    })
    let refused = 0
    const store = Redis.create({
      async sendCommand(args) {
        const reply = await client.call(...(args as [string, ...string[]]))
        if (args[0] === 'EVAL' && reply === 'LOCKED') refused++
        return reply
      },
    })

    let write: Promise<undefined> | undefined
    await store.lock!('index', async () => {
      const index = (await store.getItem('index')) ?? []
      write = store.update!('index', (value) => ({
        result: undefined,
        value: [...((value as string[] | undefined) ?? []), 'new'],
      }))
      await expect.poll(() => refused).toBeGreaterThan(0)
      await store.setItem('index', [...(index as string[]), 'old'])
    })
    await write
    const index = await store.getItem('index')
    client.disconnect()
    await container.stop()

    expect(index).toMatchInlineSnapshot(`
      [
        "old",
        "new",
      ]
    `)
  }, 120_000)

  test('behavior: updates an entry on Redis Cluster, where the entry and its lock occupy two hash slots', async () => {
    const container = await new GenericContainer('redis:7.4-alpine')
      .withCommand(['redis-server', '--cluster-enabled', 'yes'])
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start()
    const client = new IORedis({
      host: container.getHost(),
      port: container.getMappedPort(6379),
    })
    await client.call('CLUSTER', 'ADDSLOTSRANGE', '0', '16383')
    await expect
      .poll(async () => String(await client.call('CLUSTER', 'INFO')), {
        timeout: 30_000,
      })
      .toContain('cluster_state:ok')
    const store = Redis.create({
      sendCommand(args) {
        return client.call(...(args as [string, ...string[]]))
      },
    })
    const append = (entry: string) =>
      store.update!('tempo-id:sid:sid', (value) => ({
        result: undefined,
        value: [...((value as string[] | undefined) ?? []), entry],
      }))

    await Promise.all([append('a'), append('b')])
    const index = (await store.getItem('tempo-id:sid:sid')) as string[]
    client.disconnect()
    await container.stop()

    expect([...index].sort()).toMatchInlineSnapshot(`
      [
        "a",
        "b",
      ]
    `)
  }, 120_000)

  test('behavior: updates an entry through an `ioredis` Cluster client with auto-pipelining, which refuses a script whose keys occupy two hash slots', async () => {
    const container = await new GenericContainer('redis:7.4-alpine')
      .withCommand([
        'redis-server',
        '--cluster-enabled',
        'yes',
        '--cluster-announce-ip',
        '127.0.0.1',
      ])
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start()
    const node = {
      host: container.getHost(),
      port: container.getMappedPort(6379),
    }
    const admin = new IORedis(node)
    await admin.call('CLUSTER', 'ADDSLOTSRANGE', '0', '16383')
    await expect
      .poll(async () => String(await admin.call('CLUSTER', 'INFO')), {
        timeout: 30_000,
      })
      .toContain('cluster_state:ok')
    // The node announces port 6379 of the container, so each address maps to the exposed port.
    const client = new Cluster([node], {
      enableAutoPipelining: true,
      natMap: () => node,
    })
    const store = Redis.create({
      sendCommand: (args) => client.call(...(args as [string, ...string[]])),
    })
    const append = (entry: string) =>
      store.update!('tempo-id:sid:sid', (value) => ({
        result: undefined,
        value: [...((value as string[] | undefined) ?? []), entry],
      }))

    await append('a')
    await append('b')
    const index = await store.getItem('tempo-id:sid:sid')
    client.disconnect()
    admin.disconnect()
    await container.stop()

    expect(index).toMatchInlineSnapshot(`
      [
        "a",
        "b",
      ]
    `)
  }, 120_000)

  test('behavior: an update on Redis Cluster whose lease expires before its write keeps the write of another replica', async () => {
    const container = await new GenericContainer('redis:7.4-alpine')
      .withCommand(['redis-server', '--cluster-enabled', 'yes'])
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start()
    const client = new IORedis({
      host: container.getHost(),
      port: container.getMappedPort(6379),
    })
    await client.call('CLUSTER', 'ADDSLOTSRANGE', '0', '16383')
    await expect
      .poll(async () => String(await client.call('CLUSTER', 'INFO')), {
        timeout: 30_000,
      })
      .toContain('cluster_state:ok')
    const key = 'tempo-id:sid:sid'
    // Runs once, after the next read of the first replica, before the replica receives its reply.
    let stall: (() => Promise<void>) | undefined
    const first = Redis.create({
      async sendCommand(args) {
        const reply = await client.call(...(args as [string, ...string[]]))
        const run = args[0] === 'GET' && args[1] === key ? stall : undefined
        if (run) {
          stall = undefined
          await run()
        }
        return reply
      },
    })
    const second = Redis.create({
      sendCommand: (args) => client.call(...(args as [string, ...string[]])),
    })
    const append = (store: typeof first, entry: string) =>
      store.update!(key, (value) => ({
        result: undefined,
        value: [...((value as string[] | undefined) ?? []), entry],
      }))
    // The first update of each replica meets `CROSSSLOT`, so each writes under `lock` from then.
    await append(first, 'a')
    await append(second, 'b')

    // The lease of the first replica's hold expires after its read, and the second replica writes.
    stall = async () => {
      await client.del(`${key}:lock`)
      await append(second, 'd')
    }
    await append(first, 'c')
    const index = await second.getItem(key)
    client.disconnect()
    await container.stop()

    expect(index).toMatchInlineSnapshot(`
      [
        "a",
        "b",
        "d",
        "c",
      ]
    `)
  }, 120_000)

  test('behavior: updates an entry with a client that returns each integer reply as a string', async () => {
    const container = await new GenericContainer('redis:7.4-alpine')
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start()
    const client = new IORedis({
      host: container.getHost(),
      port: container.getMappedPort(6379),
    })
    let writes = 0
    const store = Redis.create({
      async sendCommand(args) {
        const reply = await client.call(...(args as [string, ...string[]]))
        if (args[0] === 'EVAL' && args[2] === '2') writes++
        return typeof reply === 'number' ? String(reply) : reply
      },
    })

    await store.update!('index', () => ({ result: undefined, value: ['a'] }))
    const index = await store.getItem('index')
    client.disconnect()
    await container.stop()

    expect({ index, writes }).toMatchInlineSnapshot(`
      {
        "index": [
          "a",
        ],
        "writes": 1,
      }
    `)
  }, 30_000)

  test('behavior: a hold whose lease another replica took deletes no lock of that replica', async () => {
    const container = await new GenericContainer('redis:7.4-alpine')
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start()
    const client = new IORedis({
      host: container.getHost(),
      port: container.getMappedPort(6379),
    })
    const store = Redis.create({
      sendCommand: (args) => client.call(...(args as [string, ...string[]])),
    })

    // The lease of the first hold expires, and another replica sets its own token.
    await store.lock!('key', () => client.set('key:lock', 'other'))
    const lock = await client.get('key:lock')
    client.disconnect()
    await container.stop()

    expect(lock).toMatchInlineSnapshot(`"other"`)
  }, 120_000)

  test('behavior: an aborted signal ends the wait for the lock that another replica holds, which then sends no attempt and runs no fn', async () => {
    const container = await new GenericContainer('redis:7.4-alpine')
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start()
    const client = new IORedis({
      host: container.getHost(),
      port: container.getMappedPort(6379),
    })
    let attempts = 0
    const store = Redis.create({
      sendCommand: (args) => {
        if (args[0] === 'SET' && args[1] === 'key:lock') attempts += 1
        return client.call(...(args as [string, ...string[]]))
      },
    })
    // Another replica holds the lock.
    await client.set('key:lock', 'other', 'PX', 30_000)

    const controller = new AbortController()
    const waiting = store.lock!('key', () => Promise.resolve('held'), {
      signal: controller.signal,
    })
    await expect.poll(() => attempts).toBeGreaterThan(1)
    controller.abort(new Error('gave up'))
    const error = await waiting.catch((error: Error) => error.message)
    const aborted = attempts
    await client.del('key:lock')
    await new Promise((resolve) => setTimeout(resolve, 200))
    const after = {
      attempts: attempts - aborted,
      lock: await client.get('key:lock'),
    }
    client.disconnect()
    await container.stop()

    expect({ after, error }).toMatchInlineSnapshot(`
      {
        "after": {
          "attempts": 0,
          "lock": null,
        },
        "error": "gave up",
      }
    `)
  }, 120_000)

  test('behavior: a hold that waits for another replica sends fewer attempts the longer it waits', async () => {
    const container = await new GenericContainer('redis:7.4-alpine')
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start()
    const client = new IORedis({
      host: container.getHost(),
      port: container.getMappedPort(6379),
    })
    let attempts = 0
    const store = Redis.create({
      sendCommand: (args) => {
        if (args[0] === 'SET' && args.includes('NX')) attempts += 1
        return client.call(...(args as [string, ...string[]]))
      },
    })
    // Another replica holds the lock for 3 seconds, as at an endpoint that answers late.
    await client.set('key:lock', 'other', 'PX', 3_000)

    const started = performance.now()
    const result = await store.lock!('key', () => Promise.resolve('taken'))
    const waited = performance.now() - started
    client.disconnect()
    await container.stop()

    expect({
      // One attempt each 10 milliseconds sends more than 200.
      few: attempts < 100,
      result,
      // The wait ends within a tenth of a second of the release, and the rest is the runner's.
      soon: waited < 3_500,
    }).toMatchInlineSnapshot(`
      {
        "few": true,
        "result": "taken",
        "soon": true,
      }
    `)
  }, 120_000)

  test('behavior: the poll pause leaves a full second for the next attempt', async () => {
    const container = await new GenericContainer('redis:7.4-alpine')
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start()
    const client = new IORedis({
      host: container.getHost(),
      port: container.getMappedPort(6379),
    })
    await client.set('key:lock', 'other', 'PX', 10_000)
    const started = performance.now()
    const order: string[] = []
    const store = Redis.create({
      async sendCommand(args) {
        const at = performance.now()
        const reply = await client.call(...(args as [string, ...string[]]))
        // Once the pause reaches 100 ms, the next refusal takes 950 ms to reach the caller.
        if (args[0] === 'SET' && reply === null && at - started >= 2_000) {
          await client.del('key:lock')
          await expect
            .poll(() => performance.now() - at, { interval: 5, timeout: 2_000 })
            .toBeGreaterThanOrEqual(950)
        }
        return reply
      },
    })

    try {
      await Promise.all(
        ['first', 'second'].map((name) =>
          store.lock!('key', () => Promise.resolve(order.push(name))),
        ),
      )
    } finally {
      client.disconnect()
      await container.stop()
    }

    expect(order).toMatchInlineSnapshot(`
      [
        "first",
        "second",
      ]
    `)
  }, 120_000)

  test('behavior: an abort during the pause leaves no timer that keeps the process alive, and a waiter whose signal another listener silenced sends no further attempt', async () => {
    const container = await new GenericContainer('redis:7.4-alpine')
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start()
    const client = new IORedis({
      host: container.getHost(),
      port: container.getMappedPort(6379),
    })
    await client.set('key:lock', 'other', 'PX', 60_000)
    const timers = () =>
      process.getActiveResourcesInfo().filter((type) => type === 'Timeout')
        .length
    const wait = async (options: { silenced: boolean }) => {
      const controller = new AbortController()
      // An earlier listener of the app can stop the event before the listener of the store.
      if (options.silenced)
        controller.signal.addEventListener('abort', (event) =>
          event.stopImmediatePropagation(),
        )
      let attempts = 0
      const store = Redis.create({
        async sendCommand(args) {
          const reply = await client.call(...(args as [string, ...string[]]))
          // Abort on the next turn, after the refused attempt starts the pause.
          if (args[0] === 'SET') {
            attempts += 1
            setImmediate(() => controller.abort(new Error('gave up')))
          }
          return reply
        },
      })
      const before = timers()
      const error = await store.lock!('key', () => Promise.resolve(), {
        signal: controller.signal,
      }).catch((error: Error) => error.message)
      // Another timer of the process, such as the client's, can end in between, so the count can drop.
      return { attempts, error, timers: Math.max(0, timers() - before) }
    }

    const aborted = await wait({ silenced: false })
    const silenced = await wait({ silenced: true })
    client.disconnect()
    await container.stop()

    expect({ aborted, silenced }).toMatchInlineSnapshot(`
      {
        "aborted": {
          "attempts": 1,
          "error": "gave up",
          "timers": 0,
        },
        "silenced": {
          "attempts": 1,
          "error": "gave up",
          "timers": 0,
        },
      }
    `)
  }, 120_000)

  test('behavior: a lock that an attempt in flight takes after the abort goes back, and runs no fn', async () => {
    const container = await new GenericContainer('redis:7.4-alpine')
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start()
    const client = new IORedis({
      host: container.getHost(),
      port: container.getMappedPort(6379),
    })
    const controller = new AbortController()
    const store = Redis.create({
      async sendCommand(args) {
        const result = await client.call(...(args as [string, ...string[]]))
        // The waiter gives up while its attempt, which takes the lock, is in flight.
        if (args[0] === 'SET' && args[1] === 'key:lock' && result === 'OK')
          controller.abort(new Error('gave up'))
        return result
      },
    })

    let ran = false
    const error = await store.lock!(
      'key',
      () => {
        ran = true
        return Promise.resolve()
      },
      { signal: controller.signal },
    ).catch((error: Error) => error.message)
    const lock = await client.get('key:lock')
    client.disconnect()
    await container.stop()

    expect({ error, lock, ran }).toMatchInlineSnapshot(`
      {
        "error": "gave up",
        "lock": null,
        "ran": false,
      }
    `)
  }, 120_000)

  test('behavior: an attempt that takes the lock and then fails gives the lock back', async () => {
    const container = await new GenericContainer('redis:7.4-alpine')
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start()
    const client = new IORedis({
      host: container.getHost(),
      port: container.getMappedPort(6379),
    })
    const store = Redis.create({
      async sendCommand(args) {
        const result = await client.call(...(args as [string, ...string[]]))
        // Redis takes the lock, and the connection loses the reply.
        if (args[0] === 'SET' && args[1] === 'key:lock')
          throw new Error('connection lost')
        return result
      },
    })

    let ran = false
    const error = await store.lock!('key', () => {
      ran = true
      return Promise.resolve()
    }).catch((error: Error) => error.message)
    const lock = await client.get('key:lock')
    client.disconnect()
    await container.stop()

    expect({ error, lock, ran }).toMatchInlineSnapshot(`
      {
        "error": "SET failed.",
        "lock": null,
        "ran": false,
      }
    `)
  }, 120_000)

  test('behavior: a hold that runs past the lease keeps the lock', async () => {
    const container = await new GenericContainer('redis:7.4-alpine')
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start()
    const client = new IORedis({
      host: container.getHost(),
      port: container.getMappedPort(6379),
    })
    const store = Redis.create({
      sendCommand: (args) => client.call(...(args as [string, ...string[]])),
    })

    // A hold such as a slow refresh, whose token request outlasts a third of the lease. Without a
    // renewal, the lease only shortens, and another replica takes the lock once it expires.
    const renewed = await store.lock!('key', async () => {
      // The least time to live read so far. A renewal reads more than it.
      let least = Number.POSITIVE_INFINITY
      await expect
        .poll(
          async () => {
            const ttl = await client.pttl('key:lock')
            const longer = ttl > least
            least = Math.min(least, ttl)
            return longer
          },
          { interval: 500, timeout: 15_000 },
        )
        .toBe(true)
      return true
    })
    const lock = await client.get('key:lock')
    client.disconnect()
    await container.stop()

    expect({ lock, renewed }).toMatchInlineSnapshot(`
      {
        "lock": null,
        "renewed": true,
      }
    `)
  }, 120_000)

  test('behavior: a sign-out of one instance empties the session of another instance on the store in the same process', async () => {
    const container = await new GenericContainer('redis:7.4-alpine')
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start()
    const client = new IORedis({
      host: container.getHost(),
      port: container.getMappedPort(6379),
    })
    const store = Redis.create({
      sendCommand: (args) => client.call(...(args as [string, ...string[]])),
    })
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]',
      {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() + 3_600_000,
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    // The session holds no refresh token, so its sign-out sends no request.
    const create = () =>
      Accounts.create({
        chain: 1337,
        clientId: 'https://app.example.com',
        store,
        url: 'http://127.0.0.1:9',
      })
    const first = create()
    const second = create()
    await Promise.all([first.session.get(), second.session.get()])

    // The second instance reads no store before its next refresh, so only a message tells it of the
    // sign-out.
    const { session, status } = await (async () => {
      try {
        await first.signOut()
        await expect
          .poll(() => second.session.status.get().status, { timeout: 1_000 })
          .toBe('signedOut')
        return {
          session: await second.session.get(),
          status: second.session.status.get().status,
        }
      } finally {
        client.disconnect()
        await container.stop()
      }
    })()

    expect({ session, status }).toMatchInlineSnapshot(`
      {
        "session": undefined,
        "status": "signedOut",
      }
    `)
  }, 120_000)

  test('behavior: a sign-out of one instance empties the session of an instance on another store of the same client at once', async () => {
    const container = await new GenericContainer('redis:7.4-alpine')
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start()
    const connection = new IORedis({
      host: container.getHost(),
      port: container.getMappedPort(6379),
    })
    const client = {
      sendCommand: (args: string[]) =>
        connection.call(...(args as [string, ...string[]])),
    }
    await Redis.create(client).setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]',
      {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() + 3_600_000,
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    // Each instance creates its own store on the app's one client, as two modules of an app do. The
    // session holds no refresh token, so its sign-out sends no request.
    const create = () =>
      Accounts.create({
        chain: 1337,
        clientId: 'https://app.example.com',
        store: Redis.create(client),
        url: 'http://127.0.0.1:9',
      })
    const first = create()
    const second = create()
    await Promise.all([first.session.get(), second.session.get()])

    // The second instance reads no store before its next refresh, so only a message tells it of the
    // sign-out.
    const status = await (async () => {
      try {
        await first.signOut()
        await expect
          .poll(() => second.session.status.get().status, { timeout: 1_000 })
          .toBe('signedOut')
        return second.session.status.get().status
      } finally {
        connection.disconnect()
        await container.stop()
      }
    })()

    expect(status).toMatchInlineSnapshot(`"signedOut"`)
  }, 120_000)

  test('behavior: connect delivers a message to the stores of the same client, and to no store of another client', async () => {
    // The client connects at its first command, and `connect` sends none, so the test needs no server.
    const connection = new IORedis({ lazyConnect: true })
    const client = {
      sendCommand: (args: string[]) =>
        connection.call(...(args as [string, ...string[]])),
    }
    const other = {
      sendCommand: (args: string[]) =>
        connection.call(...(args as [string, ...string[]])),
    }
    const received: string[] = []
    const post = Redis.create(client).connect!('session', () => {})
    Redis.create(client).connect!('session', () => received.push('same'))
    Redis.create(other).connect!('session', () => received.push('other'))

    post('signed out')
    // Each listener receives the message in a later microtask, which runs before this one.
    await Promise.resolve()
    connection.disconnect()

    expect(received).toMatchInlineSnapshot(`
      [
        "same",
      ]
    `)
  })

  test('behavior: connect delivers a message between the stores of one client object only, and runs no trap of a Proxy client', async () => {
    // The client connects at its first command, and `connect` sends none, so the test needs no server.
    const connection = new IORedis({ lazyConnect: true })
    const sendCommand = (args: string[]) =>
      connection.call(...(args as [string, ...string[]]))
    const base = { sendCommand }
    // A client from `Object.create` with its own `sendCommand`, such as one for another database.
    const derived = Object.assign(Object.create(base) as typeof base, {
      sendCommand,
    })
    // Two Proxies of one target, each with its own `sendCommand`, such as one for each database.
    const target = { sendCommand }
    const routed = [
      new Proxy(target, { get: () => sendCommand }),
      new Proxy(target, { get: () => sendCommand }),
    ] as const
    const lying = new Proxy(Object.preventExtensions({ sendCommand }), {
      defineProperty: () => true,
    })
    const refusing = new Proxy(
      { sendCommand },
      {
        defineProperty() {
          throw new TypeError('The client is read-only.')
        },
      },
    )
    // A remote object, such as one of Comlink, answers each property that it lacks with a function.
    const remote = new Proxy(
      { sendCommand },
      {
        get: (target, key) =>
          Reflect.get(target, key) ?? (() => () => undefined),
      },
    )
    const received: string[] = []
    const pairs = {
      derived: [base, derived],
      lying: [lying, lying],
      refusing: [refusing, refusing],
      remote: [remote, remote],
      routed,
      same: [base, base],
    } as const

    for (const [name, [from, to]] of Object.entries(pairs)) {
      Redis.create(to).connect!('session', () => received.push(name))
      Redis.create(from).connect!('session', () => {})('signed out')
    }
    // Each listener receives the message in a later microtask, which runs before this one.
    await Promise.resolve()
    connection.disconnect()

    expect(received).toMatchInlineSnapshot(`
      [
        "lying",
        "refusing",
        "remote",
        "same",
      ]
    `)
  })

  test('behavior: connect of a client holds no session name of an instance that the app dropped', async () => {
    // A script reads Node's collector after this flag.
    V8.setFlagsFromString('--expose-gc')
    const gc = Vm.runInNewContext('gc') as () => void
    // The client connects at its first command, and `connect` sends none, so the test needs no server.
    const connection = new IORedis({ lazyConnect: true })
    const client = {
      sendCommand: (args: string[]) =>
        connection.call(...(args as [string, ...string[]])),
    }
    const connect = Redis.create(client).connect!
    gc()
    const before = process.memoryUsage().heapUsed

    // Each name holds 1 kB, as a name of an instance that the app creates for one configuration.
    for (let index = 0; index < 20_000; index++)
      connect(`${'x'.repeat(1_000)}${index}`, () => {})
    // The collector frees the listeners after this job, and their names in a later task.
    await expect
      .poll(
        () => {
          gc()
          return process.memoryUsage().heapUsed - before
        },
        { timeout: 5_000 },
      )
      .toBeLessThan(5_000_000)
    // The client keeps its `connect`, which another store of the client shares.
    const shared = Redis.create(client).connect === connect
    connection.disconnect()

    expect(shared).toMatchInlineSnapshot(`true`)
  })

  test('behavior: a refresh that waits for the refresh of another instance on the store writes no session', async () => {
    const container = await new GenericContainer('redis:7.4-alpine')
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start()
    const client = new IORedis({
      host: container.getHost(),
      port: container.getMappedPort(6379),
    })
    const key =
      'tempo-id:session:["http://127.0.0.1:9","cli:acme-example",42431]'
    // Each write of the session, with the refresh token that it holds.
    const writes: string[] = []
    const store = Redis.create({
      sendCommand: (args) => {
        if (args[0] === 'SET' && args[1] === key)
          writes.push(JSON.parse(args[2]!).state.session.refreshToken)
        // The conditional write of `update` names its keys, then the value read and the new value.
        if (args[0] === 'EVAL' && args[3] === key && args.length > 7)
          writes.push(
            JSON.parse(args[Number(args[2]) + 5]!).state.session.refreshToken,
          )
        return client.call(...(args as [string, ...string[]]))
      },
    })
    await store.setItem(key, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 3_600_000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    writes.length = 0
    // `fetch` records each request, and answers the refresh with new tokens after 200 milliseconds.
    const requests: string[] = []
    const create = () =>
      Accounts.create({
        chain: 42431,
        clientId: 'cli:acme-example',
        async fetch(input, init) {
          const token = new URLSearchParams(String(init?.body)).get(
            'refresh_token',
          )
          requests.push(`${new URL(String(input)).pathname} ${token}`)
          await new Promise((resolve) => setTimeout(resolve, 200))
          return Response.json({
            access_token: 'access-token-1',
            expires_in: 3600,
            refresh_token: 'refresh-token-1',
            token_type: 'Bearer',
          })
        },
        store,
        url: 'http://127.0.0.1:9',
      })
    const first = create()
    const second = create()
    await Promise.all([first.session.get(), second.session.get()])

    const sessions = await (async () => {
      try {
        return await Promise.all([
          first.session.refresh(),
          second.session.refresh(),
        ])
      } finally {
        client.disconnect()
        await container.stop()
      }
    })()

    expect({
      refreshTokens: sessions.map((session) => session?.refreshToken),
      requests,
      writes,
    }).toMatchInlineSnapshot(`
      {
        "refreshTokens": [
          "refresh-token-1",
          "refresh-token-1",
        ],
        "requests": [
          "/oauth2/token refresh-token",
        ],
        "writes": [
          "refresh-token-1",
        ],
      }
    `)
  }, 120_000)

  test('behavior: instances in one process wait for the refresh lock in memory, so each sends at most one attempt', async () => {
    const container = await new GenericContainer('redis:7.4-alpine')
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start()
    const client = new IORedis({
      host: container.getHost(),
      port: container.getMappedPort(6379),
    })
    // Each attempt to take a lock, a `SET` with `NX`.
    let attempts = 0
    const store = Redis.create({
      sendCommand: (args) => {
        if (args[0] === 'SET' && args.includes('NX')) attempts++
        return client.call(...(args as [string, ...string[]]))
      },
    })
    // `fetch` records each request, and answers the refresh with new tokens after 300 milliseconds.
    const requests: string[] = []
    const accounts = Accounts.create({
      clientId: 'https://app.example.com',
      async fetch(input, init) {
        const token = new URLSearchParams(String(init?.body)).get(
          'refresh_token',
        )
        requests.push(`${new URL(String(input)).pathname} ${token}`)
        await new Promise((resolve) => setTimeout(resolve, 300))
        return Response.json({
          access_token: 'access-token-1',
          expires_in: 3600,
          refresh_token: 'refresh-token-1',
          token_type: 'Bearer',
        })
      },
      url: 'http://127.0.0.1:9',
    })
    // Three instances on the store, such as the instances of three requests of one Worker isolate,
    // each with its own memory of refreshes.
    const instances = Array.from({ length: 3 }, () =>
      BackendSessions.create(accounts.config, { shared: true, store }),
    )
    const { id } = await instances[0]!.save({
      session: Session.from({
        accessToken: 'access-token',
        expiresAt: Date.now() - 1000,
        refreshToken: 'refresh-token',
        user: { email: 'user@example.com', id: 'user_1' },
      }),
    })

    const sessions = await (async () => {
      try {
        return await Promise.all(
          instances.map((instance) => instance.get({ id })),
        )
      } finally {
        client.disconnect()
        await container.stop()
      }
    })()

    // A waiting instance that reads the refreshed session before its turn sends no attempt.
    expect({
      accessTokens: sessions.map((session) =>
        session?.method === 'tempo-id' ? session.accessToken : undefined,
      ),
      polled: attempts > instances.length,
      requests,
    }).toMatchInlineSnapshot(`
      {
        "accessTokens": [
          "access-token-1",
          "access-token-1",
          "access-token-1",
        ],
        "polled": false,
        "requests": [
          "/oauth2/token refresh-token",
        ],
      }
    `)
  }, 120_000)

  test('behavior: the holds of a key on three stores of one client wait in memory, so each sends one attempt', async () => {
    const container = await new GenericContainer('redis:7.4-alpine')
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start()
    const ioredis = new IORedis({
      host: container.getHost(),
      port: container.getMappedPort(6379),
    })
    // The attempts of each client to take the lock, a `SET` with `NX`.
    const attempts = { client: 0, replica: 0 }
    const create = (name: keyof typeof attempts): Redis.create.Client => ({
      sendCommand(args) {
        if (args[0] === 'SET' && args.includes('NX')) attempts[name] += 1
        return ioredis.call(...(args as [string, ...string[]]))
      },
    })
    const client = create('client')
    const stores = [client, client, client].map((entry) => Redis.create(entry))
    const replica = Redis.create(create('replica'))
    const waiting: number[] = []

    const results = await (async () => {
      try {
        return await Promise.all(
          stores.map((store, index) =>
            store.lock!('key', async () => {
              if (index > 0) return index
              // Another replica polls for the held lock, while the other stores send no attempt.
              const controller = new AbortController()
              const wait = replica.lock!(
                'key',
                () => Promise.resolve('taken'),
                {
                  signal: controller.signal,
                },
              ).catch(() => 'gave up')
              await expect
                .poll(() => attempts.replica)
                .toBeGreaterThanOrEqual(5)
              controller.abort()
              await wait
              waiting.push(attempts.client)
              return index
            }),
          ),
        )
      } finally {
        ioredis.disconnect()
        await container.stop()
      }
    })()

    expect({
      attempts: attempts.client,
      results,
      waiting,
    }).toMatchInlineSnapshot(`
      {
        "attempts": 3,
        "results": [
          0,
          1,
          2,
        ],
        "waiting": [
          1,
        ],
      }
    `)
  }, 120_000)

  test('behavior: a hold whose attempt gets no answer keeps the other holds of the key on the store waiting for at most a second', async () => {
    const container = await new GenericContainer('redis:7.4-alpine')
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start()
    const client = new IORedis({
      host: container.getHost(),
      port: container.getMappedPort(6379),
    })
    // The first attempt to take the lock gets no answer, such as a command that a pooled connection
    // never sends. It never reaches Redis.
    let attempts = 0
    const store = Redis.create({
      sendCommand: (args) => {
        if (args[0] === 'SET' && args.includes('NX') && attempts++ === 0)
          return new Promise(() => {})
        return client.call(...(args as [string, ...string[]]))
      },
    })

    void store.lock!('key', () => Promise.resolve('first'))
    const results = await (async () => {
      try {
        return await Promise.all(
          ['second', 'third'].map((name) =>
            store.lock!('key', () => Promise.resolve(name), {
              signal: AbortSignal.timeout(10_000),
            }),
          ),
        )
      } finally {
        client.disconnect()
        await container.stop()
      }
    })()

    expect({ attempts, results }).toMatchInlineSnapshot(`
      {
        "attempts": 3,
        "results": [
          "second",
          "third",
        ],
      }
    `)
  }, 120_000)

  test('behavior: a release whose answer never comes keeps the other holds of the key on the store waiting for at most a second', async () => {
    const container = await new GenericContainer('redis:7.4-alpine')
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start()
    const client = new IORedis({
      host: container.getHost(),
      port: container.getMappedPort(6379),
    })
    // Redis runs the first release, which deletes the lock, and its answer never comes.
    let releases = 0
    const store = Redis.create({
      async sendCommand(args) {
        const result = await client.call(...(args as [string, ...string[]]))
        if (args[0] === 'EVAL' && args[1]?.includes('DEL') && releases++ === 0)
          return new Promise(() => {})
        return result
      },
    })
    const calls: string[] = []

    void store.lock!('key', () => Promise.resolve(calls.push('first')))
    const second = await (async () => {
      try {
        return await store.lock!(
          'key',
          () => Promise.resolve(calls.push('second')),
          { signal: AbortSignal.timeout(10_000) },
        )
      } finally {
        client.disconnect()
        await container.stop()
      }
    })()

    expect({ calls, releases, second }).toMatchInlineSnapshot(`
      {
        "calls": [
          "first",
          "second",
        ],
        "releases": 2,
        "second": 2,
      }
    `)
  }, 120_000)

  test('behavior: a hold whose renewals fail keeps the other holds of the key on the store waiting only until its lock in Redis expires', async () => {
    const container = await new GenericContainer('redis:7.4-alpine')
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start()
    const client = new IORedis({
      host: container.getHost(),
      port: container.getMappedPort(6379),
    })
    // Each renewal of a lease fails, such as on a connection that drops each script that extends it.
    const store = Redis.create({
      async sendCommand(args) {
        if (args[0] === 'EVAL' && args[1]?.includes('PEXPIRE'))
          throw new Error('connection lost')
        return client.call(...(args as [string, ...string[]]))
      },
    })
    const calls: string[] = []
    const end = Promise.withResolvers<void>()

    // A hold whose `fn` stays pending past the lease of its lock in Redis.
    const first = store.lock!('key', async () => {
      const started = performance.now()
      await end.promise
      calls.push('first ended')
      return performance.now() - started
    })
    const second = await (async () => {
      try {
        return await store.lock!(
          'key',
          () => Promise.resolve(calls.push('second')),
          { signal: AbortSignal.timeout(60_000) },
        )
      } finally {
        end.resolve()
        await first
        client.disconnect()
        await container.stop()
      }
    })()

    expect({ calls, protected: (await first) > Api.refreshTimeout, second })
      .toMatchInlineSnapshot(`
      {
        "calls": [
          "second",
          "first ended",
        ],
        "protected": true,
        "second": 1,
      }
    `)
  }, 120_000)

  test('behavior: a hold whose lock in Redis is gone at a renewal lets the next hold of the key on the store take the lock', async () => {
    const container = await new GenericContainer('redis:7.4-alpine')
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start()
    const client = new IORedis({
      host: container.getHost(),
      port: container.getMappedPort(6379),
    })
    const store = Redis.create({
      sendCommand: (args) => client.call(...(args as [string, ...string[]])),
    })
    const calls: string[] = []
    const end = Promise.withResolvers<void>()

    // Redis drops the lock of a hold whose `fn` stays pending, such as at an eviction.
    const first = store.lock!('key', async () => {
      await client.del('key:lock')
      await end.promise
      calls.push('first ended')
    })
    // The first renewal, after 9 seconds, finds the lock gone, before the lease of 27 seconds ends.
    const second = await (async () => {
      try {
        return await store.lock!(
          'key',
          () => Promise.resolve(calls.push('second')),
          { signal: AbortSignal.timeout(20_000) },
        )
      } finally {
        end.resolve()
        await first
        client.disconnect()
        await container.stop()
      }
    })()

    expect({ calls, second }).toMatchInlineSnapshot(`
      {
        "calls": [
          "second",
          "first ended",
        ],
        "second": 1,
      }
    `)
  }, 120_000)

  test('behavior: a renewal whose reply has no primitive form renews nothing, and rejects nothing', async () => {
    const container = await new GenericContainer('redis:7.4-alpine')
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start()
    const client = new IORedis({
      host: container.getHost(),
      port: container.getMappedPort(6379),
    })
    // The client answers each renewal with an object that has no primitive form.
    let renewals = 0
    const store = Redis.create({
      async sendCommand(args) {
        const result = await client.call(...(args as [string, ...string[]]))
        if (args[0] === 'EVAL' && args[1]?.includes('PEXPIRE')) {
          renewals++
          return Object.create(null)
        }
        return result
      },
    })

    const result = await (async () => {
      try {
        return await store.lock!('key', async () => {
          await expect
            .poll(() => renewals, { interval: 500, timeout: 15_000 })
            .toBe(1)
          return 'done'
        })
      } finally {
        client.disconnect()
        await container.stop()
      }
    })()

    expect({ renewals, result }).toMatchInlineSnapshot(`
      {
        "renewals": 1,
        "result": "done",
      }
    `)
  }, 120_000)

  test('behavior: a process whose hold never settles exits once nothing else keeps it alive', async () => {
    const container = await new GenericContainer('redis:7.4-alpine')
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start()
    const options = {
      host: container.getHost(),
      port: container.getMappedPort(6379),
    }
    // The process holds the lock of a key with a hold that never settles, such as a fill whose
    // transaction was never signed, and then quits its client.
    const output = await Esbuild.build({
      banner: {
        js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
      },
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import { Redis as IORedis } from 'ioredis'",
          "import * as Redis from './Redis.ts'",
          `const client = new IORedis(${JSON.stringify(options)})`,
          'const store = Redis.create({ sendCommand: (args) => client.call(...args) })',
          'const held = Promise.withResolvers()',
          "void store.lock('key', () => { held.resolve(); return new Promise(() => {}) })",
          'await held.promise',
          'client.disconnect()',
          "console.log('held')",
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })
    // The process prints once its hold runs. A process that still runs 5 seconds later is stopped.
    const exited = await new Promise<boolean>((resolve, reject) => {
      const child = ChildProcess.spawn(
        process.execPath,
        ['--input-type=module'],
        {
          cwd: Path.resolve(import.meta.dirname, '../..'),
        },
      )
      let stderr = ''
      let timer: ReturnType<typeof setTimeout> | undefined
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString()
      })
      child.stdout.on('data', () => {
        timer ??= setTimeout(() => child.kill(), 5_000)
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        if (code === 0) resolve(true)
        else if (timer) resolve(false)
        else reject(new Error(stderr))
      })
      child.stdin.end(output.outputFiles[0]!.text)
    })
    await container.stop()

    expect(exited).toMatchInlineSnapshot(`true`)
  }, 120_000)

  test('behavior: sends one refresh for two processes on one Redis, whose Web Locks span one process', async () => {
    const container = await new GenericContainer('redis:7.4-alpine')
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start()
    const options = {
      host: container.getHost(),
      port: container.getMappedPort(6379),
    }
    const client = new IORedis(options)
    const store = Redis.create({
      sendCommand: (args) => client.call(...(args as [string, ...string[]])),
    })
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]',
      {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() + 3_600_000,
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    // Each process runs Node with its global `navigator`, whose Web Locks span only that process.
    // `fetch` records each request, and answers the refresh with new tokens after 200 milliseconds.
    const output = await Esbuild.build({
      banner: {
        js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
      },
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import { Redis as IORedis } from 'ioredis'",
          "import * as Accounts from '../Accounts.ts'",
          "import * as Store from '../Store.ts'",
          'const requests = []',
          `const client = new IORedis(${JSON.stringify(options)})`,
          'const accounts = Accounts.create({',
          '  chain: 1337,',
          "  clientId: 'https://app.example.com',",
          '  async fetch(input, init) {',
          "    const token = new URLSearchParams(String(init?.body)).get('refresh_token')",
          "    requests.push(new URL(String(input)).pathname + ' ' + token)",
          '    await new Promise((resolve) => setTimeout(resolve, 200))',
          "    return Response.json({ access_token: 'access-token-1', expires_in: 3600, refresh_token: 'refresh-token-1', token_type: 'Bearer' })",
          '  },',
          '  store: Store.redis({ sendCommand: (args) => client.call(...args) }),',
          "  url: 'http://127.0.0.1:9',",
          '})',
          `const barrier = new IORedis(${JSON.stringify(options)})`,
          'await accounts.session.get()',
          // Both processes refresh once both hold the stored session. The wait ends after 10 seconds.
          "if ((await barrier.incr('ready')) === 2) await barrier.rpush('go', '1', '1')",
          "if (!(await barrier.blpop('go', 10))) throw new Error('The other process never loaded the session.')",
          'const session = await accounts.session.refresh()',
          'barrier.disconnect()',
          'client.disconnect()',
          'console.log(JSON.stringify({ refreshToken: session?.refreshToken, requests }))',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })
    const run = () =>
      new Promise<string>((resolve, reject) => {
        const child = ChildProcess.spawn(process.execPath, [
          '--input-type=module',
        ])
        let stderr = ''
        let stdout = ''
        child.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString()
        })
        child.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString()
        })
        child.on('close', (code) => {
          if (code === 0) resolve(stdout)
          else reject(new Error(stderr))
        })
        child.stdin.end(output.outputFiles[0]!.text)
      })

    const results = await (async () => {
      try {
        return await Promise.all([run(), run()])
      } finally {
        client.disconnect()
        await container.stop()
      }
    })()

    const parsed = results.map(
      (result) =>
        JSON.parse(result) as { refreshToken: string; requests: string[] },
    )
    expect({
      refreshTokens: parsed.map((result) => result.refreshToken),
      requests: parsed.flatMap((result) => result.requests),
    }).toMatchInlineSnapshot(`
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
  }, 120_000)
})

describe('machines.renewal', () => {
  test('renews the lease ten times, so it ends 117 seconds after the hold starts, then lets it lapse', async () => {
    const renews: number[] = []
    const actor = createActor(
      Redis.machines.renewal.provide({
        actions: {
          renew: (args) => {
            renews.push(args.context.renewals)
          },
        },
        // A short interval runs the ten renewals at once, in the order of the real timers.
        delays: { renewalInterval: 1 },
      }),
    ).start()

    const lapsing = await waitFor(actor, (snapshot) =>
      snapshot.matches('lapsing'),
    )
    actor.send({ type: 'hold.end' })

    expect({ renewals: lapsing.context.renewals, renews })
      .toMatchInlineSnapshot(`
      {
        "renewals": 10,
        "renews": [
          1,
          2,
          3,
          4,
          5,
          6,
          7,
          8,
          9,
          10,
        ],
      }
    `)
    expect(actor.getSnapshot().status).toMatchInlineSnapshot(`"done"`)
  })

  test('cancels the timer of the next renewal when the hold ends', () => {
    const [initial] = initialTransition(Redis.machines.renewal)

    const [released, actions] = transition(Redis.machines.renewal, initial, {
      type: 'hold.end',
    })

    expect({
      actions: actions.map((action) => action.type),
      status: released.status,
      value: released.value,
    }).toMatchInlineSnapshot(`
      {
        "actions": [
          "xstate.cancel",
        ],
        "status": "done",
        "value": "released",
      }
    `)
  })

  test('reaches every state along its shortest paths, and handles every event type', () => {
    const snapshots = getShortestPaths(Redis.machines.renewal, traversal).map(
      (path) => path.state,
    )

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
        "lapsing",
        "released",
        "renewing",
      ]
    `)
    expect([...handled].sort()).toEqual(Object.keys(events).sort())
  })

  /** The event of the timer of a renewal, which `after` sends in `renewing`. */
  const interval = {
    type: 'xstate.after.renewalInterval.renewal.renewing',
  } as const

  /** A machine event, or the event of the timer of a renewal. */
  type Step = Redis.machines.renewal.Event | typeof interval

  /** The events of each type that the runner sends from a snapshot. */
  const events: {
    [type in Step['type']]: (
      snapshot: Redis.machines.renewal.Snapshot,
    ) => readonly Step[]
  } = {
    'hold.end': (snapshot) =>
      snapshot.status === 'active' ? [{ type: 'hold.end' }] : [],
    'xstate.after.renewalInterval.renewal.renewing': (snapshot) =>
      snapshot.matches('renewing') ? [interval] : [],
  }

  /** The traversal of the machine's graph, keyed by the state and the count of renewals. */
  const traversal = {
    // The traversal's type names only `Event`, though the machine handles every `Step`.
    events: (snapshot: Redis.machines.renewal.Snapshot) =>
      Object.values(events).flatMap((fn) =>
        fn(snapshot),
      ) as readonly Redis.machines.renewal.Event[],
    // The guard bounds the count at nine, so the graph stays finite, and `lapsing` follows only the
    // ninth renewal.
    serializeState: (snapshot: Redis.machines.renewal.Snapshot) =>
      JSON.stringify([snapshot.value, snapshot.context.renewals]),
  }
})
