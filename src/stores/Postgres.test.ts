/**
 * Tests of `Store.postgres` against Postgres in the process.
 * @module
 */
import { PGlite } from '@electric-sql/pglite'
import * as Esbuild from 'esbuild'
import * as ChildProcess from 'node:child_process'
import * as Path from 'node:path'
import { Bytes, Hash, WebCryptoP256 } from 'ox'
import postgres from 'postgres'
import { describe, expect, onTestFinished, test } from 'vite-plus/test'
import * as Accounts from '../Accounts.js'
import * as Api from '../internal/Api.js'
import * as BackendSessions from '../internal/BackendSessions.js'
import * as Plugin from '../Plugin.js'
import * as Session from '../Session.js'
import * as Store from '../Store.js'
import * as Postgres from './Postgres.js'

describe('Store.postgres', () => {
  test('behavior: accepts the `postgres` client of `create.Client`, which `pnpm check:types` checks', () => {
    // The client connects at its first query, so the test needs no server.
    const sql = postgres()
    onTestFinished(() => sql.end())

    // The `postgres` client from the TSDoc of `create.Client`, as an app copies it.
    const store = Postgres.create({
      query: async (text, values) => ({
        rows: await sql.unsafe(
          text,
          values as postgres.ParameterOrJSON<never>[],
        ),
      }),
    })

    expect(Object.keys(store).sort()).toMatchInlineSnapshot(`
      [
        "connect",
        "getItem",
        "json",
        "lock",
        "removeItem",
        "setItem",
        "takeItem",
        "update",
      ]
    `)
  })

  test('behavior: a write with an expiry sweeps the expired rows beside the write, in one round trip', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    // Each query records the queries in flight when it starts, so sequential queries record 0.
    const queries: string[] = []
    let inFlight = 0
    const store = Postgres.create({
      async query(text, values) {
        queries.push(`${text.split(' ')[0]} ${inFlight}`)
        inFlight++
        try {
          return await database.query(text, [...values])
        } finally {
          inFlight--
        }
      },
    })
    await store.setItem('expired', 'stale', { expiresAt: Date.now() - 1 })
    await store.setItem('session', 'kept')
    queries.length = 0

    await store.setItem('pending', 'new', { expiresAt: Date.now() + 60_000 })

    expect(queries).toMatchInlineSnapshot(`
      [
        "delete 0",
        "insert 1",
      ]
    `)
    expect(
      (await database.query('select key from tempo_id_store order by key'))
        .rows,
    ).toMatchInlineSnapshot(`
      [
        {
          "key": "pending",
        },
        {
          "key": "session",
        },
      ]
    `)
  })

  test('behavior: an update with an expiry sweeps the expired rows beside its write', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    // Each query records the queries in flight when it starts, so sequential queries record 0.
    const queries: string[] = []
    let inFlight = 0
    const store = Postgres.create({
      async query(text, values) {
        queries.push(`${text.split(' ')[0]} ${inFlight}`)
        inFlight++
        try {
          return await database.query(text, [...values])
        } finally {
          inFlight--
        }
      },
    })
    await store.setItem('expired', 'stale', { expiresAt: Date.now() - 1 })
    await store.setItem('session', 'old', { expiresAt: Date.now() + 60_000 })
    queries.length = 0

    await store.update!('session', () => ({
      expiresAt: Date.now() + 60_000,
      result: undefined,
      value: 'new',
    }))

    expect(queries).toMatchInlineSnapshot(`
      [
        "select 0",
        "delete 0",
        "update 1",
      ]
    `)
    expect(
      (
        await database.query(
          'select key, value from tempo_id_store order by key',
        )
      ).rows,
    ).toMatchInlineSnapshot(`
      [
        {
          "key": "session",
          "value": ""new"",
        },
      ]
    `)
  })

  test('behavior: a store on a table that exists sends no check before its first query, as the store of each request of a Worker', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    await Postgres.create({
      query: (text, values) => database.query(text, [...values]),
    }).setItem('session', 'kept')
    // A Worker connects a client for each request, so each request creates its store.
    const queries: string[] = []
    const store = Postgres.create({
      query(text, values) {
        queries.push(text.split(' ').slice(0, 2).join(' '))
        return database.query(text, [...values])
      },
    })

    const value = await store.getItem('session')

    expect({ queries, value }).toMatchInlineSnapshot(`
      {
        "queries": [
          "select value",
        ],
        "value": "kept",
      }
    `)
  })

  test('behavior: a table named excluded accepts session writes and logout index updates', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const store = Postgres.create(
      { query: (text, values) => database.query(text, [...values]) },
      { table: 'excluded' },
    )

    await store.setItem('session', 'first')
    await Promise.all([
      store.setItem('session', 'second'),
      store.update!('sid', () => ({ result: undefined, value: ['session'] })),
    ])
    const [session, sid] = await Promise.all([
      store.getItem('session'),
      store.getItem('sid'),
    ])

    expect(session).toMatchInlineSnapshot(`"second"`)
    expect(sid).toMatchInlineSnapshot(`
      [
        "session",
      ]
    `)
  })

  test('behavior: a store on a table whose name fills the identifier limit creates the index on expires_at', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    // Postgres keeps 63 bytes of an identifier, so the table's name with a suffix names the table.
    const table = 'a'.repeat(63)
    const store = Postgres.create(
      { query: (text, values) => database.query(text, [...values]) },
      { table },
    )

    await store.setItem('pending', 'new', { expiresAt: Date.now() + 60_000 })
    const { rows } = await database.query<{ tablename: string }>(
      "select tablename from pg_indexes where indexdef like '%(expires_at)%'",
    )

    expect(rows.map((row) => row.tablename === table)).toMatchInlineSnapshot(`
      [
        true,
      ]
    `)
  })

  test('behavior: the same store creates its table again after a database reset', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const store = Postgres.create({
      query: (text, values) => database.query(text, [...values]),
    })
    await store.setItem('session', 'first')
    await database.exec('drop table tempo_id_store')

    await store.setItem('session', 'second')

    expect(await store.getItem('session')).toMatchInlineSnapshot(`"second"`)
  })

  test('behavior: the first operations of two replicas on a missing table each land, with one creation for each replica', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    // Each replica holds a store of its own, and records the statements that start with `do`.
    const creates = [0, 0]
    const [a, b] = [0, 1].map((index) =>
      Postgres.create({
        query(text, values) {
          if (text.startsWith('do ')) creates[index]! += 1
          return database.query(text, [...values])
        },
      }),
    ) as [Store.Store, Store.Store]

    await Promise.all([
      a.setItem('a', 'kept'),
      a.setItem('pending', 'new', { expiresAt: Date.now() + 60_000 }),
      b.setItem('b', 'kept'),
      b.getItem('a'),
    ])

    expect({
      creates,
      rows: (
        await database.query(
          'select key, value from tempo_id_store order by key',
        )
      ).rows,
    }).toMatchInlineSnapshot(`
      {
        "creates": [
          1,
          1,
        ],
        "rows": [
          {
            "key": "a",
            "value": ""kept"",
          },
          {
            "key": "b",
            "value": ""kept"",
          },
          {
            "key": "pending",
            "value": ""new"",
          },
        ],
      }
    `)
  })

  test('error: a client in a transaction whose first query finds no table rejects with the refusal of that query', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())

    const error = await database
      .transaction((transaction) =>
        Postgres.create({
          query: (text, values) => transaction.query(text, [...values]),
        }).getItem('session'),
      )
      .catch((error: { code?: string; message: string }) => error)

    expect(error).toMatchObject({ code: '42P01' })
    expect((error as Error).message).toMatchInlineSnapshot(
      `"relation "tempo_id_store" does not exist"`,
    )
  })

  test('behavior: a first query that finds no table runs again once another replica created the table before the read', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const other = Postgres.create({
      query: (text, values) => database.query(text, [...values]),
    })
    // The first query of the store finds no table. The other replica then creates it, before the
    // store reads whether the table exists.
    let refused = false
    const store = Postgres.create({
      async query(text, values) {
        try {
          return await database.query(text, [...values])
        } catch (error) {
          if (refused) throw error
          refused = true
          await other.setItem('other', 'kept')
          throw error
        }
      },
    })

    await store.setItem('session', 'kept')

    expect({ refused, value: await store.getItem('session') })
      .toMatchInlineSnapshot(`
        {
          "refused": true,
          "value": "kept",
        }
      `)
  })

  test('error: a first query that the database refuses for another cause rejects, and runs once', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    await Postgres.create({
      query: (text, values) => database.query(text, [...values]),
    }).setItem('session', 'kept')
    await database.exec(`
      create function refuse() returns trigger language plpgsql as $$ begin raise exception 'refused'; end $$;
      create trigger refuse before delete on tempo_id_store for each row execute function refuse();
    `)
    const queries: string[] = []
    const store = Postgres.create({
      query(text, values) {
        queries.push(text.split(' ')[0]!)
        return database.query(text, [...values])
      },
    })

    const error = await store.takeItem!('session').catch(
      (error: Error) => error.message,
    )

    expect({ error, queries }).toMatchInlineSnapshot(`
      {
        "error": "refused",
        "queries": [
          "delete",
        ],
      }
    `)
  })

  test('behavior: takeItem returns a value to one of concurrent calls, deletes it, and returns no expired value', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const store = Postgres.create({
      query: (text, values) => database.query(text, [...values]),
    })
    await store.setItem(
      'challenge',
      { nonce: 'a' },
      { expiresAt: Date.now() + 60_000 },
    )
    await store.setItem(
      'expired',
      { nonce: 'b' },
      { expiresAt: Date.now() - 1 },
    )

    const taken = await Promise.all([
      store.takeItem!('challenge'),
      store.takeItem!('challenge'),
    ])
    const expired = await store.takeItem!('expired')

    expect({ expired, taken }).toMatchInlineSnapshot(`
      {
        "expired": undefined,
        "taken": [
          {
            "nonce": "a",
          },
          undefined,
        ],
      }
    `)
    expect(
      (await database.query('select key from tempo_id_store')).rows,
    ).toMatchInlineSnapshot(`[]`)
  })

  test('behavior: closes each session of a `sid` that two replicas on one table link at the same time', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const [a, b] = [0, 1].map(() => {
      const accounts = Accounts.create({
        clientId: 'https://app.example.com',
        url: 'http://127.0.0.1:9',
      })
      // Each replica holds its own store on the shared table, as each process of a backend does.
      const store = Postgres.create({
        query: (text, values) => database.query(text, [...values]),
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
  })

  test('behavior: a `link` reads the index once and writes it once', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const queries: string[] = []
    const accounts = Accounts.create({
      clientId: 'https://app.example.com',
      url: 'http://127.0.0.1:9',
    })
    const store = Postgres.create({
      query: (text, values) => {
        queries.push(text.slice(0, 40))
        return database.query(text, [...values])
      },
    })
    const sessions = BackendSessions.create(accounts.config, {
      shared: true,
      store,
    })
    await store.getItem('ready')
    queries.length = 0

    await sessions.link({
      expiresAt: Date.now() + 3_600_000,
      id: 'a',
      sid: 'sid',
    })

    expect(queries).toMatchInlineSnapshot(`
      [
        "select value from "tempo_id_store" where",
        "delete from "tempo_id_store" where expir",
        "insert into "tempo_id_store" as target (",
        "select value from "tempo_id_store" where",
        "select value from "tempo_id_store" where",
      ]
    `)
  })

  test('behavior: lock runs the holds of two replicas on one table in turn', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    // Each replica holds a store of its own on the table, as two processes do. Each records the
    // attempts of its lock that another lease refuses.
    const refusals = [0, 0]
    const replicas = [0, 1].map((index) =>
      Postgres.create({
        async query(text, values) {
          const result = await database.query(text, [...values])
          if (values[0] !== 'session:lock') return result
          if (!text.startsWith('delete') && result.rows.length === 0)
            refusals[index]! += 1
          return result
        },
      }),
    )
    const events: string[] = []
    const release = Promise.withResolvers<void>()

    const first = replicas[0]!.lock!('session', async () => {
      events.push('start 0')
      await release.promise
      events.push('end 0')
    })
    await expect.poll(() => events).toEqual(['start 0'])
    const second = replicas[1]!.lock!('session', () => {
      events.push('start 1', 'end 1')
      return Promise.resolve()
    })
    await expect.poll(() => refusals[1]).toBeGreaterThan(0)
    const held = [...events]
    release.resolve()
    await Promise.all([first, second])

    expect(held).toMatchInlineSnapshot(`
      [
        "start 0",
      ]
    `)
    expect(events).toMatchInlineSnapshot(`
      [
        "start 0",
        "end 0",
        "start 1",
        "end 1",
      ]
    `)
    expect(
      (await database.query('select key from tempo_id_store')).rows,
    ).toMatchInlineSnapshot(`[]`)
  })

  test('behavior: an aborted signal ends the wait for the lock that another replica holds, which then sends no attempt and runs no fn', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    // Each replica holds a store of its own on the table, as two processes do. The second records
    // the attempts of its lock.
    let attempts = 0
    const replicas = [0, 1].map((index) =>
      Postgres.create({
        async query(text, values) {
          if (index === 1 && values[0] === 'session:lock') attempts += 1
          return await database.query(text, [...values])
        },
      }),
    )
    const events: string[] = []
    const release = Promise.withResolvers<void>()
    const first = replicas[0]!.lock!('session', async () => {
      events.push('start 0')
      await release.promise
      events.push('end 0')
    })
    await expect.poll(() => events).toEqual(['start 0'])

    const controller = new AbortController()
    const second = replicas[1]!.lock!(
      'session',
      () => {
        events.push('start 1')
        return Promise.resolve()
      },
      { signal: controller.signal },
    )
    await expect.poll(() => attempts).toBeGreaterThan(1)
    controller.abort(new Error('gave up'))
    const error = await second.catch((error: Error) => error.message)
    const aborted = attempts
    release.resolve()
    await first
    await new Promise((resolve) => setTimeout(resolve, 200))

    expect({ attempts: attempts - aborted, error, events })
      .toMatchInlineSnapshot(`
      {
        "attempts": 0,
        "error": "gave up",
        "events": [
          "start 0",
          "end 0",
        ],
      }
    `)
  })

  test('behavior: an abort during the retry pause leaves no timer that keeps the process alive', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const controller = new AbortController()
    const timers = () =>
      process.getActiveResourcesInfo().filter((type) => type === 'Timeout')
        .length
    const store = Postgres.create({
      async query(text, values) {
        const result = await database.query(text, [...values])
        // Abort on the next turn, after the unsuccessful attempt starts the pause.
        if (text.startsWith('with updated'))
          setImmediate(() => controller.abort(new Error('gave up')))
        return result
      },
    })
    await store.setItem('session:lock', {
      token: 'other',
      until: Date.now() + 60_000,
    })

    const before = timers()
    const error = await store.lock!('session', () => Promise.resolve(), {
      signal: controller.signal,
    }).catch((error: Error) => error.message)

    expect(timers() - before).toMatchInlineSnapshot(`0`)
    expect(error).toMatchInlineSnapshot(`"gave up"`)
  })

  test('behavior: a lock that an attempt in flight takes after the abort goes back, and runs no fn', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const controller = new AbortController()
    const store = Postgres.create({
      async query(text, values) {
        const result = await database.query(text, [...values])
        // The waiter gives up while its attempt, which takes the lock, is in flight.
        if (
          values[0] === 'session:lock' &&
          text.startsWith('with updated') &&
          result.rows.length > 0
        )
          controller.abort(new Error('gave up'))
        return result
      },
    })

    let ran = false
    const error = await store.lock!(
      'session',
      () => {
        ran = true
        return Promise.resolve()
      },
      { signal: controller.signal },
    ).catch((error: Error) => error.message)
    const { rows } = await database.query(
      `select key from tempo_id_store where key = 'session:lock'`,
    )

    expect({ error, lock: rows.length, ran }).toMatchInlineSnapshot(`
      {
        "error": "gave up",
        "lock": 0,
        "ran": false,
      }
    `)
  })

  test('behavior: an attempt that takes the lock and then fails gives the lock back', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const store = Postgres.create({
      async query(text, values) {
        const result = await database.query(text, [...values])
        // The database takes the lock, and the connection loses the reply.
        if (values[0] === 'session:lock' && text.startsWith('with updated'))
          throw new Error('connection lost')
        return result
      },
    })

    let ran = false
    const error = await store.lock!('session', () => {
      ran = true
      return Promise.resolve()
    }).catch((error: Error) => error.message)
    const { rows } = await database.query(
      `select key from tempo_id_store where key = 'session:lock'`,
    )

    expect({ error, lock: rows.length, ran }).toMatchInlineSnapshot(`
      {
        "error": "connection lost",
        "lock": 0,
        "ran": false,
      }
    `)
  })

  test('behavior: a process whose hold never settles exits once nothing else keeps it alive', async () => {
    // The process holds the lock of a key with a hold that never settles, such as a fill whose
    // transaction was never signed, and then closes its database.
    const output = await Esbuild.build({
      bundle: true,
      external: ['@electric-sql/pglite'],
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import { PGlite } from '@electric-sql/pglite'",
          "import * as Postgres from './Postgres.ts'",
          'const database = new PGlite()',
          'const store = Postgres.create({ query: (text, values) => database.query(text, [...values]) })',
          'const held = Promise.withResolvers()',
          "void store.lock('session', () => { held.resolve(); return new Promise(() => {}) })",
          'await held.promise',
          'await database.close()',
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

    expect(exited).toMatchInlineSnapshot(`true`)
  })

  test('behavior: a replica that waits for the lock of another replica sends one query per attempt', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    // Each replica holds a store of its own on the table, as two processes do. The waiter records
    // each query on the lock, with the count of rows that it returns.
    const queries: string[] = []
    const replicas = [0, 1].map((index) =>
      Postgres.create({
        async query(text, values) {
          const result = await database.query(text, [...values])
          if (index === 1 && values[0] === 'session:lock')
            queries.push(`${text.split(' ')[0]} ${result.rows.length}`)
          return result
        },
      }),
    )
    const release = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const first = replicas[0]!.lock!('session', async () => {
      held.resolve()
      await release.promise
    })
    await held.promise

    const second = replicas[1]!.lock!('session', () => Promise.resolve())
    await expect.poll(() => queries.length).toBeGreaterThanOrEqual(4)
    const waited = queries.slice(0, 4)
    release.resolve()
    await Promise.all([first, second])

    expect(waited).toMatchInlineSnapshot(`
      [
        "with 0",
        "with 0",
        "with 0",
        "with 0",
      ]
    `)
  })

  test('behavior: a hold that waits for another replica sends fewer attempts the longer it waits', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    let attempts = 0
    const store = Postgres.create({
      async query(text, values) {
        if (values[0] === 'key:lock' && text.startsWith('with updated'))
          attempts += 1
        return await database.query(text, [...values])
      },
    })
    await store.getItem('ready')
    // Another replica took the lock and crashed, so its lease ends 3 seconds from now.
    await database.query(
      `insert into tempo_id_store (key, value) values ('key:lock', json_build_object('token', 'other', 'until', (extract(epoch from clock_timestamp()) * 1000)::bigint + 3000)::text)`,
    )

    const started = performance.now()
    const result = await store.lock!('key', () => Promise.resolve('taken'))
    const waited = performance.now() - started

    expect({
      // One attempt each 10 milliseconds sends more than 200.
      few: attempts < 100,
      result,
      // The wait ends within a tenth of a second of the lease, and the rest is the runner's.
      soon: waited < 3_500,
    }).toMatchInlineSnapshot(`
      {
        "few": true,
        "result": "taken",
        "soon": true,
      }
    `)
  }, 20_000)

  test('behavior: a hold whose lease another replica took deletes no lock of that replica', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const store = Postgres.create({
      query: (text, values) => database.query(text, [...values]),
    })

    // The lease of the first hold expires, and another replica sets its own token.
    await store.lock!('key', () =>
      database.query(
        `update tempo_id_store set value = '{"token":"other","until":0}' where key = 'key:lock'`,
      ),
    )

    expect(
      (
        await database.query(
          "select value from tempo_id_store where key = 'key:lock'",
        )
      ).rows,
    ).toMatchInlineSnapshot(`
      [
        {
          "value": "{"token":"other","until":0}",
        },
      ]
    `)
  })

  test('behavior: lock takes a lease that expired by the clock of the database', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const store = Postgres.create({
      query: (text, values) => database.query(text, [...values]),
    })
    await store.getItem('ready')
    // A replica whose hold ended without a release leaves a lease that expired.
    await database.query(
      `insert into tempo_id_store (key, value) values ('key:lock', '{"token":"other","until":0}')`,
    )

    const result = await store.lock!('key', () => Promise.resolve('held'))

    expect(result).toMatchInlineSnapshot(`"held"`)
  })

  test('behavior: a sweep of expired rows keeps a held lock', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const store = Postgres.create({
      query: (text, values) => database.query(text, [...values]),
    })

    const rows = await store.lock!('key', async () => {
      await store.setItem('other', 'value', { expiresAt: Date.now() + 60_000 })
      return (
        await database.query(
          "select key from tempo_id_store where key = 'key:lock'",
        )
      ).rows
    })

    expect(rows).toMatchInlineSnapshot(`
      [
        {
          "key": "key:lock",
        },
      ]
    `)
  })

  test('behavior: a hold that runs past a third of the lease renews it, and keeps the lock', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const store = Postgres.create({
      query: (text, values) => database.query(text, [...values]),
    })
    // The end of the lease, in milliseconds of the database's clock.
    const until = async () => {
      const { rows } = await database.query<{ until: string }>(
        "select value::json->>'until' as until from tempo_id_store where key = 'key:lock'",
      )
      return Number(rows[0]?.until)
    }

    // A hold such as a slow refresh, whose token request outlasts a third of the lease. Without a
    // renewal, the lease keeps its end, and another replica takes the lock once it passes.
    const renewed = await store.lock!('key', async () => {
      const first = await until()
      await expect
        .poll(async () => (await until()) > first, {
          interval: 500,
          timeout: 15_000,
        })
        .toBe(true)
      return true
    })
    const { rows } = await database.query(
      "select key from tempo_id_store where key = 'key:lock'",
    )

    expect({ renewed, rows }).toMatchInlineSnapshot(`
      {
        "renewed": true,
        "rows": [],
      }
    `)
  }, 30_000)

  test('behavior: a renewal keeps the lease within the deadline of the hold, and revives no expired lease', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    // The renewals that the database ran, each of which writes the lease with `least`.
    let renewals = 0
    const store = Postgres.create({
      async query(text, values) {
        const result = await database.query(text, [...values])
        if (text.includes('least(')) renewals += 1
        return result
      },
    })
    const until = async () => {
      const { rows } = await database.query<{ until: string }>(
        "select value::json->>'until' as until from tempo_id_store where key = 'key:lock'",
      )
      return Number(rows[0]?.until)
    }
    const write = (limit: number, lease: number) =>
      database.query(
        `update tempo_id_store set value = json_build_object('limit', $1::bigint, 'token', value::json->>'token', 'until', $2::bigint)::text where key = 'key:lock'`,
        [limit, lease],
      )

    // A deadline that passes before a full lease, as for a renewal that runs late. Then a lease
    // that expired, as after a renewal that waited for a connection past it.
    const leases = await store.lock!('key', async () => {
      const limit = Date.now() + 15_000
      await write(limit, limit + 45_000)
      await expect
        .poll(() => renewals, { interval: 200, timeout: 15_000 })
        .toBe(1)
      const capped = (await until()) - limit
      await write(limit + 45_000, 0)
      await expect
        .poll(() => renewals, { interval: 200, timeout: 15_000 })
        .toBe(2)
      return { capped, expired: await until() }
    })

    expect(leases).toMatchInlineSnapshot(`
      {
        "capped": 0,
        "expired": 0,
      }
    `)
  }, 45_000)

  test('behavior: a write with an expiry replaces its own expired row', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const store = Postgres.create({
      query: (text, values) => database.query(text, [...values]),
    })
    await store.setItem('pending', 'stale', { expiresAt: Date.now() - 1 })

    await store.setItem('pending', 'new', { expiresAt: Date.now() + 60_000 })

    expect(await store.getItem('pending')).toMatchInlineSnapshot(`"new"`)
  })

  test('behavior: a write whose expiry holds a fraction of a millisecond keeps the value, and rounds the expiry up', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const store = Postgres.create({
      query: (text, values) => database.query(text, [...values]),
    })
    // 2100-01-01, so the entry stays live for the read.
    await store.setItem('pending', 'kept', { expiresAt: 4_102_444_800_000.5 })
    const value = await store.getItem('pending')
    const { rows } = await database.query<{ expires_at: string }>(
      'select expires_at from tempo_id_store',
    )

    expect({ expiresAt: rows[0]?.expires_at, value }).toMatchInlineSnapshot(`
      {
        "expiresAt": 4102444800001,
        "value": "kept",
      }
    `)
  })

  test('behavior: a write with an expiry succeeds when the sweep fails', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const store = Postgres.create({
      query: (text, values) => database.query(text, [...values]),
    })
    await store.setItem('session', 'kept')
    await database.exec(`
      create function refuse() returns trigger language plpgsql as $$ begin raise exception 'refused'; end $$;
      create trigger refuse before delete on tempo_id_store execute function refuse();
    `)

    await store.setItem('pending', 'new', { expiresAt: Date.now() + 60_000 })

    expect(await store.getItem('pending')).toMatchInlineSnapshot(`"new"`)
  })

  test('error: an update to a value without a JSON form rejects, and keeps the row', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const store = Postgres.create({
      query: (text, values) => database.query(text, [...values]),
    })
    await store.setItem('key', 'value')

    const error = await store.update!('key', () => ({
      result: undefined,
      value: () => undefined,
    })).catch((error: Error) => error.message)

    expect(error).toMatchInlineSnapshot(
      `"Unserializable value: the value has no JSON form. Write a value that JSON holds."`,
    )
    expect(await store.getItem('key')).toMatchInlineSnapshot(`"value"`)
  })

  test('behavior: an update retries when another replica writes the key and then deletes it between its reads', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const store = Postgres.create({
      query: (text, values) => database.query(text, [...values]),
    })
    await store.getItem('ready')
    let calls = 0

    await store.update!('key', () => {
      calls += 1
      // Another replica links the key before this write, and unlinks it before the next read.
      if (calls === 1) {
        void database.query(
          `insert into tempo_id_store (key, value) values ('key', '"other"')`,
        )
        void Promise.resolve().then(() =>
          database.query(`delete from tempo_id_store where key = 'key'`),
        )
      }
      return { result: undefined, value: 'next' }
    })

    expect(await store.getItem('key')).toMatchInlineSnapshot(`"next"`)
  })

  test('error: an update that a policy refuses rejects, and does not retry without end', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    let queries = 0
    const store = Postgres.create({
      query: (text, values) => {
        // A bound on the queries ends an update that retries without end.
        queries += 1
        if (queries > 20) throw new Error('Retried without end.')
        return database.query(text, [...values])
      },
    })
    await store.setItem('key', 'value')
    // A policy shows each row to `select`, and hides each from `update` and `delete`.
    await database.exec(`
      create role app;
      grant all on tempo_id_store to app;
      alter table tempo_id_store enable row level security;
      create policy reads on tempo_id_store for select to app using (true);
      set role app;
    `)

    const error = await store.update!('key', () => ({
      result: undefined,
      value: 'next',
    })).catch((error: Error) => error.message)

    expect(error).toMatchInlineSnapshot(
      `"Refused write: the conditional write of the store matched no row. Grant the role update and delete on the table."`,
    )
  })

  test('error: a value that does not serialize rejects before any query', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const queries: string[] = []
    const store = Postgres.create({
      query(text, values) {
        queries.push(text.slice(0, 40))
        return database.query(text, [...values])
      },
    })
    const value: Record<string, unknown> = {}
    value.self = value

    await expect(
      store.setItem('pending', value, { expiresAt: Date.now() + 60_000 }),
    ).rejects.toThrow(TypeError)

    expect(queries).toMatchInlineSnapshot(`[]`)
  })

  test('error: a non-extractable CryptoKey, as a browser access key, rejects before any query', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const queries: string[] = []
    const store = Postgres.create({
      query(text, values) {
        queries.push(text.slice(0, 40))
        return database.query(text, [...values])
      },
    })
    const keyPair = await WebCryptoP256.createKeyPair()

    await expect(
      store.setItem('session', { accessKey: { keyPair } }),
    ).rejects.toThrowErrorMatchingInlineSnapshot(
      `[TypeError: Unserializable value: a non-extractable access key has no JSON form. In a browser, keep the session in the default store.]`,
    )

    expect(queries).toMatchInlineSnapshot(`[]`)
  })

  test('error: a read of a damaged value rejects with the fix, and quotes none of its tokens', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const store = Postgres.create({
      query: (text, values) => database.query(text, [...values]),
    })
    await store.setItem('session', {
      accessToken: 'access-token-secret',
      refreshToken: 'refresh-token-secret',
    })
    // A stray character where a value starts makes the parser quote the characters around it.
    await database.query(
      `update tempo_id_store set value = replace(value, '"refreshToken":"', '"refreshToken":x"')`,
    )

    const error = await store.getItem('session').then(
      () => undefined,
      (error: Error) => error,
    )

    expect({
      cause: error?.cause,
      message: error?.message,
      name: error?.name,
    }).toMatchInlineSnapshot(`
      {
        "cause": undefined,
        "message": "Invalid value: the stored entry holds no valid JSON. Remove the entry, and sign in again.",
        "name": "Store.InvalidValueError",
      }
    `)
  })

  test('behavior: a sign-out of one instance empties the session of another instance on the store in the same process', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const store = Postgres.create({
      query: (text, values) => database.query(text, [...values]),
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
    const statuses: string[] = []
    second.session.status.subscribe((status) => statuses.push(status.status))

    // The second instance reads no store before its next refresh, so only a message tells it of the
    // sign-out.
    await first.signOut()
    await expect
      .poll(() => second.session.status.get().status, { timeout: 1_000 })
      .toBe('signedOut')

    expect({ session: await second.session.get(), statuses })
      .toMatchInlineSnapshot(`
        {
          "session": undefined,
          "statuses": [
            "signedOut",
          ],
        }
      `)
  })

  test('behavior: a sign-out of one instance empties the session of an instance on another store of the same client at once', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const client = {
      query: (text: string, values: readonly unknown[]) =>
        database.query(text, [...values]),
    }
    await Postgres.create(client).setItem(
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
        store: Postgres.create(client),
        url: 'http://127.0.0.1:9',
      })
    const first = create()
    const second = create()
    await Promise.all([first.session.get(), second.session.get()])

    // The second instance reads no store before its next refresh, so only a message tells it of the
    // sign-out.
    await first.signOut()

    await expect
      .poll(() => second.session.status.get().status, { timeout: 1_000 })
      .toBe('signedOut')
  })

  test('behavior: connect delivers a message to the stores of the same client and table, and to no store of another table', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const client = {
      query: (text: string, values: readonly unknown[]) =>
        database.query(text, [...values]),
    }
    const received: string[] = []
    const post = Postgres.create(client).connect!('session', () => {})
    Postgres.create(client).connect!('session', () => received.push('same'))
    Postgres.create(client, { table: 'other' }).connect!('session', () =>
      received.push('other'),
    )

    post('signed out')
    // Each listener receives the message in a later microtask, which runs before this one.
    await Promise.resolve()

    expect(received).toMatchInlineSnapshot(`
      [
        "same",
      ]
    `)
  })

  test('behavior: connect delivers no message between the stores of a frozen client, which holds no registry', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const client = Object.freeze({
      query: (text: string, values: readonly unknown[]) =>
        database.query(text, [...values]),
    })
    const received: string[] = []
    const post = Postgres.create(client).connect!('session', () => {})
    Postgres.create(client).connect!('session', () => received.push('same'))

    post('signed out')
    await Promise.resolve()

    expect(received).toMatchInlineSnapshot(`[]`)
  })

  test('behavior: a store of a Proxy client that forwards reads to another object reads and writes', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const pool = {
      query: (text: string, values: readonly unknown[]) =>
        database.query(text, [...values]),
    }
    // A client such as the `sql` export of `@vercel/postgres`, whose `get` trap reads from a pool.
    const client = new Proxy({} as typeof pool, {
      get: (_, property) => Reflect.get(pool, property),
    })

    const store = Postgres.create(client)
    await store.setItem('key', 'value')

    expect(await store.getItem('key')).toMatchInlineSnapshot(`"value"`)
  })

  test('behavior: an instance adopts the sign-in of another instance on the store without the lock of other processes', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]'
    const postgres = Postgres.create({
      query: (text, values) => database.query(text, [...values]),
    })
    // Each hold of the lock of other processes records its key.
    const holds: string[] = []
    const store = Store.from({
      ...postgres,
      lock: <result>(
        key: string,
        fn: (check?: () => Promise<void>) => Promise<result>,
      ) => {
        holds.push(key.replace(name, 'session'))
        return postgres.lock!(key, fn)
      },
    })
    // The plugin commits a session, as a sign-in does, with no request.
    const create = () =>
      Accounts.create({
        chain: 1337,
        clientId: 'https://app.example.com',
        plugins: [
          Plugin.from({
            actions: (context) => ({
              commit: () =>
                context.session.change().commit(
                  Session.from({
                    accessToken: 'access-token',
                    expiresAt: Date.now() + 3_600_000,
                    refreshToken: 'refresh-token',
                    user: { email: 'user@example.com', id: 'user_1' },
                  }),
                ),
            }),
            id: 'test',
          }),
        ],
        store,
        url: 'http://127.0.0.1:9',
      })
    const first = create()
    const second = create()
    await Promise.all([first.session.get(), second.session.get()])

    await first.test.commit()
    await expect
      .poll(() => second.session.status.get().session?.refreshToken, {
        timeout: 1_000,
      })
      .toBe('refresh-token')
    // Each later run of the second instance waits for this Web Lock, so the request settles after them.
    await navigator.locks.request(`${name}:exclusive`, async () => {})

    expect(holds).toMatchInlineSnapshot(`[]`)
  })

  test('behavior: an instance that has not read its session adopts the sign-in and the sign-out of another instance on the table with one read of the session each', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]'
    const client = {
      query: (text: string, values: readonly unknown[]) =>
        database.query(text, [...values]),
    }
    // The store of the later instances records their reads of the session. Every store shares
    // `client`, so each instance hears the saves of the others.
    const reads: string[] = []
    const postgres = Postgres.create(client)
    const recorded = Store.from({
      ...postgres,
      getItem(key) {
        if (key === name) reads.push('session')
        return postgres.getItem(key)
      },
    })
    // The plugin commits a session, as a sign-in does, with no request. The session holds no
    // refresh token, so its sign-out sends no request.
    const create = (store: Store.Store) =>
      Accounts.create({
        chain: 1337,
        clientId: 'https://app.example.com',
        plugins: [
          Plugin.from({
            actions: (context) => ({
              commit: () =>
                context.session.change().commit(
                  Session.from({
                    accessToken: 'access-token',
                    expiresAt: Date.now() + 3_600_000,
                    user: { email: 'user@example.com', id: 'user_1' },
                  }),
                ),
            }),
            id: 'test',
          }),
        ],
        store,
        url: 'http://127.0.0.1:9',
      })
    const first = create(Postgres.create(client))
    // Each later instance reads no session before the message, as a tab that shows no session yet.
    const second = create(recorded)
    await first.session.get()

    await first.test.commit()
    await expect
      .poll(() => second.session.status.get().session?.user.id, {
        timeout: 1_000,
      })
      .toBe('user_1')
    const signIn = [...reads]
    reads.length = 0
    const third = create(recorded)
    await first.signOut()
    await expect
      .poll(() => third.session.status.get().status, { timeout: 1_000 })
      .toBe('signedOut')
    await expect
      .poll(() => second.session.status.get().status, { timeout: 1_000 })
      .toBe('signedOut')

    expect({ signIn, signOut: reads }).toMatchInlineSnapshot(`
      {
        "signIn": [
          "session",
        ],
        "signOut": [
          "session",
          "session",
        ],
      }
    `)
  })

  test('behavior: instances that refresh one session at once each hold the lock of other processes once, and send one refresh', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]'
    // Each instance has its own store on the table, as each process of a backend does. Each query
    // records its first word and the entry it names.
    const queries: string[] = []
    const store = () =>
      Postgres.create({
        query: (text, values) => {
          queries.push(
            `${text.split(' ')[0]} ${String(values[0]).replace(name, 'session')}`,
          )
          return database.query(text, [...values])
        },
      })
    await store().setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() - 1_000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const refreshes: string[] = []
    const create = () =>
      Accounts.create({
        chain: 1337,
        clientId: 'https://app.example.com',
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init)
          refreshes.push(
            new URLSearchParams(await request.text()).get('refresh_token')!,
          )
          return Response.json({
            access_token: 'access-token-new',
            expires_in: 300,
            refresh_token: 'refresh-token-new',
            token_type: 'Bearer',
          })
        }) as typeof globalThis.fetch,
        store: store(),
        url: 'http://127.0.0.1:9',
      })
    const instances = [create(), create(), create()]
    await Promise.all(instances.map((accounts) => accounts.session.get()))
    queries.length = 0

    const tokens = await Promise.all(
      instances.map((accounts) => accounts.session.accessToken()),
    )
    // Each later run of the lock waits for this Web Lock, so the request settles after them.
    await navigator.locks.request(`${name}:exclusive`, async () => {})

    expect({
      holds: queries.filter((query) => query.startsWith('with')).length,
      queries: queries.length,
      refreshes,
      tokens,
    }).toMatchInlineSnapshot(`
      {
        "holds": 3,
        "queries": 23,
        "refreshes": [
          "refresh-token",
        ],
        "tokens": [
          "access-token-new",
          "access-token-new",
          "access-token-new",
        ],
      }
    `)
  })

  test('behavior: the holds of a key on three stores of one client wait in memory, so each sends one attempt', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    let attempts = 0
    const client: Postgres.create.Client = {
      query(text, values) {
        if (text.startsWith('with updated as')) attempts += 1
        return database.query(text, [...values])
      },
    }
    const stores = [client, client, client].map((entry) =>
      Postgres.create(entry),
    )
    // The table exists, so no attempt runs again after its creation.
    await stores[0]!.setItem('setup', 'value')
    const waiting: number[] = []

    const results = await Promise.all(
      stores.map((store, index) =>
        store.lock!('key', async () => {
          if (index === 0) {
            await pollAsReplica(database)
            waiting.push(attempts)
          }
          return index
        }),
      ),
    )

    expect({ attempts, results, waiting }).toMatchInlineSnapshot(`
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
  })

  test('behavior: a renewed hold keeps the next hold of the key on the client waiting in memory', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    let attempts = 0
    let renewals = 0
    const store = Postgres.create({
      async query(text, values) {
        if (text.startsWith('with updated as')) attempts += 1
        const result = await database.query(text, [...values])
        if (text.includes('least(')) renewals += 1
        return result
      },
    })

    // The table exists, so no attempt runs again after its creation.
    await store.setItem('setup', 'value')

    // The first renewal runs 10 seconds after the start of the hold.
    const first = store.lock!('key', async () => {
      await expect
        .poll(() => renewals, { interval: 200, timeout: 15_000 })
        .toBe(1)
      await pollAsReplica(database)
      return attempts
    })
    const second = store.lock!('key', () => Promise.resolve(attempts))

    expect(await Promise.all([first, second])).toMatchInlineSnapshot(`
      [
        1,
        2,
      ]
    `)
  }, 30_000)

  test('behavior: a hold whose late attempt finds the lock taken waits in memory again', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const connection = Promise.withResolvers<void>()
    let answered = false
    let attempts = 0
    // The first attempt waits for a connection until the second hold has the lock.
    const store = Postgres.create({
      async query(text, values) {
        if (!text.startsWith('with updated as'))
          return database.query(text, [...values])
        attempts += 1
        if (attempts > 1) return database.query(text, [...values])
        await connection.promise
        const result = await database.query(text, [...values])
        answered = true
        return result
      },
    })
    // The table exists, so no attempt runs again after its creation.
    await store.setItem('setup', 'value')
    const events: string[] = []

    const first = store.lock!('key', () =>
      Promise.resolve(events.push(`first after ${attempts} attempts`)),
    )
    const second = store.lock!('key', async () => {
      connection.resolve()
      await expect.poll(() => answered).toBe(true)
      await pollAsReplica(database)
      events.push(`second after ${attempts} attempts`)
    })
    await Promise.all([first, second])

    expect(events).toMatchInlineSnapshot(`
      [
        "second after 2 attempts",
        "first after 3 attempts",
      ]
    `)
  })

  test('behavior: a hold that lost its lease runs again after the hold of the key that waits on the client', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const store = Postgres.create({
      query: (text, values) => database.query(text, [...values]),
    })
    const events: string[] = []

    const first = store.lock!('key', async (check) => {
      events.push('first')
      // The lease ends on the first run, as for a callback that outlasts it.
      if (events.length === 1)
        await database.query(
          `update tempo_id_store set value = json_build_object('limit', 0, 'token', value::json->>'token', 'until', 0)::text where key = 'key:lock'`,
        )
      await check!()
    })
    const second = store.lock!('key', () =>
      Promise.resolve(events.push('second')),
    )
    await Promise.all([first, second])

    expect(events).toMatchInlineSnapshot(`
      [
        "first",
        "second",
        "first",
      ]
    `)
  })

  test('behavior: a hold whose attempt gets no answer keeps the other holds of the key on the client waiting for at most a second', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    // The first attempt to take the lock gets no answer, such as a query that a pooled connection
    // never sends. It never reaches the database.
    let attempts = 0
    const store = Postgres.create({
      query: (text, values) => {
        if (text.startsWith('with updated as') && attempts++ === 0)
          return new Promise(() => {})
        return database.query(text, [...values])
      },
    })
    // The table exists, so no attempt runs again after its creation.
    await store.setItem('setup', 'value')

    void store.lock!('key', () => Promise.resolve('first'))
    const results = await Promise.all(
      ['second', 'third'].map((name) =>
        store.lock!('key', () => Promise.resolve(name), {
          signal: AbortSignal.timeout(10_000),
        }),
      ),
    )

    expect({ attempts, results }).toMatchInlineSnapshot(`
      {
        "attempts": 3,
        "results": [
          "second",
          "third",
        ],
      }
    `)
  })

  test('behavior: a replica takes the lock of a crashed replica while Tempo ID still replays the tokens of its refresh', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    // The first replica loses its database during the hold, as after a crash, so it neither renews
    // nor releases the lock.
    let lost = false
    const first = Postgres.create({
      async query(text, values) {
        if (lost) throw new Error('connection lost')
        return await database.query(text, [...values])
      },
    })
    const second = Postgres.create({
      query: (text, values) => database.query(text, [...values]),
    })
    let start = 0
    await first.lock!('key', () => {
      start = performance.now()
      lost = true
      return Promise.resolve()
    })

    const waited = await second.lock!('key', () =>
      Promise.resolve(performance.now() - start),
    )

    // Tempo ID replays the tokens for 30 seconds, of which the refresh needs some to send the token.
    // No other replica takes the lock during the refresh request's deadline.
    expect({ replayed: waited < 28_500, waited: waited > Api.refreshTimeout })
      .toMatchInlineSnapshot(`
      {
        "replayed": true,
        "waited": true,
      }
    `)
  }, 60_000)

  test('behavior: the check of a hold passes while the hold keeps its lease, and throws once another replica took it', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const store = Postgres.create({
      query: (text, values) => database.query(text, [...values]),
    })

    const results = await store.lock!('key', async (check) => {
      const held = await check!().then(
        () => 'passed',
        (error: Error) => error.message,
      )
      await database.query(
        `update tempo_id_store set value = '{"token":"other","until":9999999999999}' where key = 'key:lock'`,
      )
      const taken = await check!().then(
        () => 'passed',
        (error: Error) => error.message,
      )
      return { held, taken }
    })

    expect(results).toMatchInlineSnapshot(`
      {
        "held": "passed",
        "taken": "Lost lock: the lease of the hold expired, or another replica took it. Run the step again under a new hold.",
      }
    `)
  })
  test('behavior: a hold whose check throws after another replica took the lease runs `fn` again under a new hold', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const store = Postgres.create({
      query: (text, values) => database.query(text, [...values]),
    })
    const checks: string[] = []

    const result = await store.lock!('key', async (check) => {
      // On the first run, another replica takes the lease for 200 milliseconds.
      if (checks.length === 0)
        await database.query(
          `update tempo_id_store set value = json_build_object('token', 'other', 'until', (extract(epoch from clock_timestamp()) * 1000)::bigint + 200)::text where key = 'key:lock'`,
        )
      await check!().then(
        () => checks.push('passed'),
        (error: Error) => {
          checks.push(error.name)
          throw error
        },
      )
      return 'done'
    })

    expect({ checks, result }).toMatchInlineSnapshot(`
      {
        "checks": [
          "Store.LockLostError",
          "passed",
        ],
        "result": "done",
      }
    `)
  })

  test('behavior: a hold whose check throws twice after another replica took the lease runs its callback again with the first error', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const store = Postgres.create({
      query: (text, values) => database.query(text, [...values]),
    })
    let runs = 0

    // On the first run, another replica takes the lease for 200 milliseconds.
    const result = await store.lock!('name', async (check) => {
      runs += 1
      if (runs === 1)
        await database.query(
          `update tempo_id_store set value = json_build_object('token', 'other', 'until', (extract(epoch from clock_timestamp()) * 1000)::bigint + 200)::text where key = 'name:lock'`,
        )
      const first = await check!().then(
        () => undefined,
        (error: unknown) => error,
      )
      await check!().catch(() => undefined)
      if (first) throw first
      return 'done'
    })

    expect({ result, runs }).toMatchInlineSnapshot(`
      {
        "result": "done",
        "runs": 2,
      }
    `)
  })

  test('behavior: an inner hold rejects with the check of an outer hold, which runs its callback again under a new hold', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const store = Postgres.create({
      query: (text, values) => database.query(text, [...values]),
    })
    let runs = 0

    // On the first run, another replica takes the lease of the outer hold for 200 milliseconds.
    const result = await store.lock!('outer', (outer) =>
      store.lock!('inner', async () => {
        runs += 1
        if (runs === 1)
          await database.query(
            `update tempo_id_store set value = json_build_object('token', 'other', 'until', (extract(epoch from clock_timestamp()) * 1000)::bigint + 200)::text where key = 'outer:lock'`,
          )
        await outer!()
        return 'done'
      }),
    )

    expect({ result, runs }).toMatchInlineSnapshot(`
      {
        "result": "done",
        "runs": 2,
      }
    `)
  })

  test('behavior: a run whose lock and mark the database refuses holds no store lock, and runs', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const { context } = await instance(
      Postgres.create({
        query: (text, values) => database.query(text, [...values]),
      }),
    )
    // A trigger refuses the rows of the lock and of the mark of a run outside it, and keeps every
    // other write, such as the record of the sent token, which keeps the holder's refusal open.
    await database.exec(`
      create function refuse() returns trigger language plpgsql as $$ begin
        if new.key like '%:lock' or new.key like '%:bypassed' then raise exception 'Refused row.'; end if;
        return new;
      end $$;
      create trigger refuse before insert or update on tempo_id_store for each row execute function refuse();
    `)

    const hold = await context.session.exclusive((hold) =>
      Promise.resolve(hold),
    )

    expect(hold).toMatchInlineSnapshot(`
      {
        "store": false,
      }
    `)
  })

  test('behavior: the check of a hold throws after a mark that a run outside the lock wrote just before the hold, whatever the clock of its stamp', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]'
    const store = Postgres.create({
      query: (text, values) => database.query(text, [...values]),
    })
    const contexts: Plugin.Context[] = []
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      plugins: [
        Plugin.from({
          id: 'record',
          setup(context) {
            contexts.push(context)
          },
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()
    const [context] = contexts

    // Another replica, whose clock is two minutes behind, marks the store just before the hold.
    const at = Date.now() - 120_000
    await store.setItem(`${name}:bypassed`, at, {
      expiresAt: at + 86_400_000,
    })

    const check = await context!.session.exclusive((hold) =>
      hold.check!().then(
        () => 'passed',
        (error: Error) => error.name,
      ),
    )

    expect(check).toMatchInlineSnapshot(`"Session.LockBypassedError"`)
  })

  test('behavior: the check of a hold throws after a mark that a run outside the lock wrote since the hold started, whatever the clock of its stamp', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]'
    const store = Postgres.create({
      query: (text, values) => database.query(text, [...values]),
    })
    const contexts: Plugin.Context[] = []
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      plugins: [
        Plugin.from({
          id: 'record',
          setup(context) {
            contexts.push(context)
          },
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()
    const [context] = contexts

    // Another replica, whose clock is two minutes behind, marks the store during the hold.
    const checks = await context!.session.exclusive(async (hold) => {
      const before = await hold.check!().then(
        () => 'passed',
        (error: Error) => error.name,
      )
      const at = Date.now() - 120_000
      await store.setItem(`${name}:bypassed`, at, {
        expiresAt: at + 86_400_000,
      })
      const after = await hold.check!().then(
        () => 'passed',
        (error: Error) => error.name,
      )
      return { after, before }
    })

    expect(checks).toMatchInlineSnapshot(`
      {
        "after": "Session.LockBypassedError",
        "before": "passed",
      }
    `)
  })

  test('error: a hold whose lease ends before each check rejects with the error of the check after 3 holds', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const store = Postgres.create({
      query: (text, values) => database.query(text, [...values]),
    })
    let runs = 0

    const error = await store.lock!('key', async (check) => {
      runs += 1
      // The lease ends with no other replica, as for a callback that outlasts it.
      await database.query(
        `update tempo_id_store set value = json_build_object('limit', 0, 'token', value::json->>'token', 'until', 0)::text where key = 'key:lock'`,
      )
      await check!()
      return 'done'
    }).catch((error: Error) => error.name)

    expect({ error, runs }).toMatchInlineSnapshot(`
      {
        "error": "Store.LockLostError",
        "runs": 3,
      }
    `)
  })

  test('behavior: the check of a hold passes on a client that sends reads to a standby that lacks the lease', async () => {
    const primary = new PGlite()
    const standby = new PGlite()
    onTestFinished(() => primary.close())
    onTestFinished(() => standby.close())
    await Promise.all(
      [primary, standby].map((database) =>
        Postgres.create({
          query: (text, values) => database.query(text, [...values]),
        }).setItem('key', 'value'),
      ),
    )
    // The client sends each `select` to a standby that replays no write, and each other query to
    // the primary.
    const store = Postgres.create({
      query: (text, values) =>
        (text.startsWith('select') ? standby : primary).query(text, [
          ...values,
        ]),
    })
    let runs = 0

    const result = await store.lock!('key', async (check) => {
      runs += 1
      await check!()
      return 'done'
    })

    expect({ result, runs }).toMatchInlineSnapshot(`
      {
        "result": "done",
        "runs": 1,
      }
    `)
  }, 30_000)

  test('behavior: a conditional record of a pending rotation reports the record of the same token that another process wrote since the read of the rotations', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const store = Postgres.create({
      query: (text, values) => database.query(text, [...values]),
    })
    const { context } = await instance(store)
    const read = await context.session.rotations()
    const prepare = (sent: string) =>
      context.session
        .change({ rotations: Promise.resolve(read), sent, update: true })
        .prepare({ atomic: true })

    const alone = await prepare('refresh-token')
    // Another process, such as one of an earlier release whose lease ended, records the token on
    // the list that it read, and sends it.
    await store.setItem(`${name}:rotated`, [
      ...((await store.getItem(`${name}:rotated`)) as readonly unknown[]),
      { at: Date.now(), from: digest('refresh-token-2') },
    ])
    const rival = await prepare('refresh-token-2')

    const entries = (await store.getItem(`${name}:rotated`)) as readonly {
      from: string
      id?: string | undefined
    }[]
    expect({
      alone: alone?.contested,
      entries: entries.map((entry) => ({
        from: entry.from === digest('refresh-token') ? 'first' : 'second',
        own: entry.id === alone?.entry.id || entry.id === rival?.entry.id,
      })),
      rival: rival?.contested,
    }).toMatchInlineSnapshot(`
      {
        "alone": false,
        "entries": [
          {
            "from": "first",
            "own": true,
          },
          {
            "from": "second",
            "own": true,
          },
        ],
        "rival": true,
      }
    `)
  })

  test("behavior: the latest read of the rotations shows the record of another process in place of the refresh's own, also at the same millisecond", async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const store = Postgres.create({
      query: (text, values) => database.query(text, [...values]),
    })
    const { context } = await instance(store)
    const recorded = await context.session
      .change({ sent: 'refresh-token', update: true })
      .prepare({ atomic: true })

    // Another process of an earlier release records the same token at the same millisecond.
    await store.setItem(`${name}:rotated`, [
      { at: recorded!.entry.at, from: recorded!.entry.from },
    ])
    const [entry] = (await context.session.rotations({ latest: true })) ?? []

    expect({
      at: entry?.at === recorded?.entry.at,
      own: entry?.id === recorded?.entry.id,
    }).toMatchInlineSnapshot(`
      {
        "at": true,
        "own": false,
      }
    `)
  })

  test('behavior: the latest read of the rotations returns no stale list to a client that sends reads to a lagging standby', async () => {
    const primary = new PGlite()
    const standby = new PGlite()
    onTestFinished(() => primary.close())
    onTestFinished(() => standby.close())
    await Promise.all(
      [primary, standby].map((database) =>
        Postgres.create({
          query: (text, values) => database.query(text, [...values]),
        }).setItem('key', 'value'),
      ),
    )
    // The client sends each `select` to a standby that replays only the rows that the test copies
    // to it, and each other query to the primary.
    const store = Postgres.create({
      query: (text, values) =>
        (text.startsWith('select') ? standby : primary).query(text, [
          ...values,
        ]),
    })
    const { context } = await instance(store)
    const recorded = await context.session
      .change({ sent: 'refresh-token', update: true })
      .prepare({ atomic: true })
    // The standby replays the record of the refresh, and not the later record of another process.
    const { rows } = await primary.query<{ value: string }>(
      'select value from tempo_id_store where key = $1',
      [`${name}:rotated`],
    )
    await standby.query(
      'insert into tempo_id_store (key, value) values ($1, $2)',
      [`${name}:rotated`, rows[0]!.value],
    )
    await store.setItem(`${name}:rotated`, [
      { at: Date.now(), from: recorded!.entry.from },
    ])

    const stale = await context.session.rotations()
    const latest = await context.session.rotations({ latest: true })

    expect({
      latest: latest?.map((entry) => entry.id === recorded?.entry.id),
      stale: stale?.map((entry) => entry.id === recorded?.entry.id),
    }).toMatchInlineSnapshot(`
      {
        "latest": undefined,
        "stale": [
          true,
        ],
      }
    `)
  }, 30_000)

  test('behavior: withdraw removes the record of a pending rotation, and keeps the mark of a full list', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const store = Postgres.create({
      query: (text, values) => database.query(text, [...values]),
    })
    const { context } = await instance(store)
    // The list holds 8 rotations, so the record pushes the oldest out.
    await store.setItem(
      `${name}:rotated`,
      Array.from({ length: 8 }, (_, index) => ({
        at: index,
        from: digest(`token-${index}`),
        to: `token-${index + 1}`,
      })),
    )
    const change = context.session.change({
      sent: 'refresh-token',
      update: true,
    })
    await change.prepare({ atomic: true })

    await change.withdraw()

    const entries = (await store.getItem(`${name}:rotated`)) as readonly {
      at: number
      truncated?: boolean | undefined
    }[]
    expect(
      entries.map((entry) => ({ at: entry.at, truncated: entry.truncated })),
    ).toMatchInlineSnapshot(`
      [
        {
          "at": 1,
          "truncated": true,
        },
        {
          "at": 2,
          "truncated": undefined,
        },
        {
          "at": 3,
          "truncated": undefined,
        },
        {
          "at": 4,
          "truncated": undefined,
        },
        {
          "at": 5,
          "truncated": undefined,
        },
        {
          "at": 6,
          "truncated": undefined,
        },
        {
          "at": 7,
          "truncated": undefined,
        },
      ]
    `)
  })

  test('behavior: a refresh whose hold loses its lease before the send removes its record of the pending rotation, and rejects after 3 holds', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const store = Postgres.create({
      query: (text, values) => database.query(text, [...values]),
    })
    await store.setItem(name, {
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
    const { accounts } = await instance(store)
    // Each write of the rotations ends the lease of the hold, as a stall past the lease does. No
    // Tempo ID listens at the URL, so a sent refresh fails with a network error.
    await database.exec(`
      create function expire() returns trigger language plpgsql as $$ begin
        if new.key like '%:rotated' then
          update tempo_id_store set value = json_build_object('limit', 0, 'token', value::json->>'token', 'until', 0)::text where key like '%:lock';
        end if;
        return new;
      end $$;
      create trigger expire before insert or update on tempo_id_store for each row execute function expire();
    `)

    const error = await accounts.session
      .refresh()
      .catch((error: Error) => error.name)

    expect({
      error,
      refreshToken: (await accounts.session.get())?.refreshToken,
      rotations: await store.getItem(`${name}:rotated`),
    }).toMatchInlineSnapshot(`
      {
        "error": "Store.LockLostError",
        "refreshToken": "refresh-token",
        "rotations": [],
      }
    `)
  })

  test("behavior: withdraw keeps the pending rotation record when prepare replaced another process's pending record", async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const store = Postgres.create({
      query: (text, values) => database.query(text, [...values]),
    })
    const { context } = await instance(store)
    const read = await context.session.rotations()
    // Another process records a pending rotation of the same token after this refresh read the list.
    await store.setItem(`${name}:rotated`, [
      { at: Date.now(), from: digest('refresh-token'), id: 'other-replica' },
    ])
    const change = context.session.change({
      rotations: Promise.resolve(read),
      sent: 'refresh-token',
      update: true,
    })
    const recorded = await change.prepare({ atomic: true })

    await change.withdraw()

    const entries = (await store.getItem(`${name}:rotated`)) as readonly {
      from: string
      to?: string | undefined
    }[]
    expect({
      contested: recorded?.contested,
      pending: entries.map((entry) => ({
        from: entry.from === digest('refresh-token'),
        to: entry.to,
      })),
    }).toMatchInlineSnapshot(`
      {
        "contested": true,
        "pending": [
          {
            "from": true,
            "to": undefined,
          },
        ],
      }
    `)
  })

  test('behavior: a slow lease check with a fresh bypass mark after a refusal sends no second refresh past the resend window', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const refreshes: string[] = []
    let checks = 0
    const store = Postgres.create({
      async query(text, values) {
        if (text.includes('set value = value')) {
          checks += 1
          // The second lease check runs after the refusal, and stalls past the resend window.
          if (checks === 2)
            await new Promise((resolve) => setTimeout(resolve, 9_500))
        }
        return database.query(text, [...values])
      },
    })
    await store.setItem(name, {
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
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        refreshes.push(
          new URLSearchParams(await request.text()).get('refresh_token')!,
        )
        // Another replica records a fresh bypass mark while the refresh is in flight.
        await store.setItem(`${name}:bypassed`, Date.now())
        return Response.json(
          {
            error: 'invalid_grant',
            error_description: 'invalid refresh token',
          },
          { status: 400 },
        )
      }) as typeof globalThis.fetch,
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()

    const error = await accounts.session
      .refresh()
      .catch((error: Accounts.RequestError) => error.code)

    expect({
      checks,
      error,
      refreshes,
      session: await accounts.session.get(),
    }).toMatchInlineSnapshot(`
      {
        "checks": 2,
        "error": "invalid_grant",
        "refreshes": [
          "refresh-token",
        ],
        "session": undefined,
      }
    `)
  }, 20_000)
})

/** The key of the session of {@link instance} in the store. */
const name =
  'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]'

/** Returns the SHA-256 digest of `token`, as the store's rotations name a refresh token. */
function digest(token: string) {
  return Hash.sha256(Bytes.fromString(token), { as: 'Hex' })
}

/**
 * Returns an instance on `store`, whose session reads the store, and the context of its plugins.
 * No Tempo ID listens at its URL.
 */
async function instance(store: Store.Store) {
  const contexts: Plugin.Context[] = []
  const accounts = Accounts.create({
    chain: 1337,
    clientId: 'https://app.example.com',
    plugins: [
      Plugin.from({
        id: 'record',
        setup(context) {
          contexts.push(context)
        },
      }),
    ],
    store,
    url: 'http://127.0.0.1:9',
  })
  await accounts.session.get()
  return { accounts, context: contexts[0]! }
}

/** Polls for the held lock of 'key' as another replica, and gives up after five attempts. */
async function pollAsReplica(database: PGlite) {
  const controller = new AbortController()
  let attempts = 0
  const replica = Postgres.create({
    query(text, values) {
      attempts += 1
      return database.query(text, [...values])
    },
  })
  const wait = replica.lock!('key', () => Promise.resolve('taken'), {
    signal: controller.signal,
  }).catch(() => 'gave up')
  await expect.poll(() => attempts).toBeGreaterThanOrEqual(5)
  controller.abort()
  expect(await wait).toBe('gave up')
}
