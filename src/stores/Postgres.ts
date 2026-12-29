/**
 * A store in a Postgres table, as `Store.postgres` returns it.
 * @module
 */
import { Bytes, Hash } from 'ox'
import { createActor } from 'xstate'
import * as Broadcast from '../internal/Broadcast.js'
import * as Clock from '../internal/Clock.js'
import * as Lock from '../internal/Lock.js'
import * as Signal from '../internal/Signal.js'
import * as StoreValue from '../internal/StoreValue.js'
import type * as Store from '../Store.js'
import * as Redis from './Redis.js'

/** Thrown by the check of a hold of `lock` after the hold lost its lease, such as to another replica. */
class LockLostError extends Error {
  override readonly name = 'Store.LockLostError'

  constructor() {
    super(
      'Lost lock: the lease of the hold expired, or another replica took it. Run the step again under a new hold.',
    )
  }
}

/**
 * Returns a store in a Postgres table. If a query finds no table (`42P01`), the store creates the
 * table and an index on `expires_at`, and runs the query again, so a store on a table that exists
 * sends no other query. If a database reset drops the table, the same store creates it again.
 * The table holds `key text primary key`,
 * `value text not null`, and `expires_at bigint`, in whole milliseconds, so a fraction of `expiresAt`
 * rounds up. Replicas that first use a new table at the same time all succeed, though only one of
 * them creates it. A client in a transaction whose first query finds no table rejects with that
 * refusal, since Postgres aborts the transaction at it. Create the table before such a client uses it.
 * Each value is stored as ox's `Json`, so a `bigint` survives. A write with an expiry deletes the
 * expired rows in a query beside it, and a read skips them. `takeItem` reads and deletes in one
 * `delete … returning`, so replicas that share the table take each value once. `update` writes only
 * if the row still holds the value it read, so replicas that share the table write the logout
 * index of a `sid` without losing each other's sessions, in a read and a write. `lock` holds a
 * row with a 27-second lease on the database's clock, and renews the lease each 9 seconds while the
 * hold runs, until the lease ends 117 seconds after the hold starts. So replicas that share the
 * table refresh a session's token once, also when the refresh outlasts the lease. The holds of a key
 * on the stores of one `client` and table wait in memory, so each sends one attempt, and only a hold
 * that waits for another replica sends more. Its pause before each further attempt is a twentieth of
 * its wait so far, from 10 to 100 milliseconds. If an attempt gets no answer within
 * 1 second, the next hold sends its own. `lock` passes
 * `fn` a check, which reads the lease in one write on the primary, and throws once the hold lost it.
 * `lock` then runs `fn` again under a new hold, up to 3 holds in all, and then rejects with the
 * check's error. A refusal of a refresh token under a hold whose check passes is final while the
 * table holds the refresh's own record of the pending rotation, so the refresh sends no retry. A crashed
 * holder's lock expires within 27 seconds, and a hung holder's at about 117 seconds. If the holder
 * crashed after Tempo ID answered its refresh within 9 seconds, the next refresh thus still receives
 * the new tokens, which Tempo ID returns again for 30 seconds. A slower answer renews the lease, so
 * the lock can outlast them. The instances on
 * one table hear each other's saved changes in memory through `connect`, also through another store
 * of the same `client`, so a sign-out empties the session of every such instance in the process at
 * once. An instance in another process reads the sign-out from the table at its next refresh.
 *
 * `client` is any client with `query(text, values)`, such as a `pg` pool. Its refusals hold the
 * SQLSTATE in `code`, `errno`, or `meta.code`.
 *
 * Do not expose the table to other roles. Each row holds a refresh token, and an access key's
 * private key.
 *
 * @throws {Error} When `options.table` is not a table name, or a schema and a table name. The
 * function throws before any query.
 * @throws {StoreValue.InvalidValueError} When a read finds a row that holds no valid JSON, such as
 * after a hand edit. The error quotes none of the row.
 * @throws {TypeError} When `setItem` receives a value that has no JSON form, such as a value with a
 * cycle, or a `CryptoKey`. In a browser, a session's access key is a non-extractable `CryptoKey`,
 * so a sign-in that generates its access key rejects with this error before any request. Keep a
 * browser's session in the default store.
 *
 * @example
 * ```ts
 * import { Accounts, Store } from 'accounts'
 * import { backend } from 'accounts/plugins'
 * import { Pool } from 'pg'
 *
 * const accounts = Accounts.create({
 *   clientId: process.env.CLIENT_ID!,
 *   clientSecret: process.env.CLIENT_SECRET!,
 *   plugins: [
 *     backend({
 *       store: Store.postgres(
 *         new Pool({ connectionString: process.env.DATABASE_URL }),
 *       ),
 *     }),
 *   ],
 * })
 * ```
 */
export function create(
  client: create.Client,
  options: create.Options = {},
): Store.Store {
  const { table: name = 'tempo_id_store' } = options
  if (!/^[a-z_]\w*(\.[a-z_]\w*)?$/i.test(name))
    throw new Error(
      `Invalid table: ${name}. Name a table, or a schema and a table, of letters, digits, and underscores.`,
    )
  const parts = name.split('.')
  const table = parts.map((part) => `"${part}"`).join('.')
  const index = `"${indexName(parts.at(-1) ?? name)}"`
  const { connect, queue } = shared(client, { table })

  // The creation of the table, which the first query that finds no table starts, and which the
  // queries of the store that find no table share. A table that exists needs no `create`, so a role
  // with only read and write rights on it works.
  let created: Promise<unknown> | undefined
  function createTable() {
    // One block creates the table and its index. Its lock, which holds until the transaction ends,
    // makes the creates of replicas run in turn, since creates that run at once refuse each other or
    // deadlock, also with `if not exists`. A refusal from a store without the lock is caught in the
    // database. The table name is a checked identifier, so the block holds no input.
    created ??= client
      .query(
        `do $$ begin perform pg_advisory_xact_lock(hashtext('${table}')); begin create table if not exists ${table} (key text primary key, value text not null, expires_at bigint); exception when duplicate_object or duplicate_table or unique_violation then null; end; begin create index if not exists ${index} on ${table} (expires_at) where expires_at is not null; exception when duplicate_object or duplicate_table or unique_violation then null; end; end $$`,
        [],
      )
      .finally(() => {
        created = undefined
      })
    return created
  }

  /**
   * Runs the query. If it finds no table (`42P01`), which Postgres refuses before the query runs, the
   * store creates an absent table and runs the query once more, also if another replica created the
   * table since the refusal. A store on a table that exists thus sends no query before its first
   * operation, such as the store that a Worker creates for each request. Any other refusal rejects
   * without a second run, since the query may have run. If the read of the table fails, such as in a
   * transaction that the refusal aborted, the query's own refusal rejects.
   */
  async function query(text: string, values: readonly unknown[]) {
    try {
      return await client.query(text, values)
    } catch (error) {
      if (!undefinedTable(error)) throw error
      const absent = await client
        .query('select to_regclass($1) is null as absent', [table])
        .then(
          ({ rows }) => (rows as readonly { absent: boolean }[])[0]?.absent,
          () => undefined,
        )
      if (absent === undefined) throw error
      if (absent) await createTable()
      return client.query(text, values)
    }
  }

  // Each replica holds its own client, so a lock in memory orders no other replica's runs, such as
  // two refreshes of one session's token. The lock is a row whose value holds a token and a lease,
  // which a hold takes only once no other lease holds it. One call runs in one turn of the queue in
  // memory. A call that lost its turn or its lease ends, so `lock` waits in the queue again.
  async function hold<result>(
    key: string,
    fn: (check: () => Promise<void>) => Promise<result>,
    options: {
      renew: (lease: number) => boolean
      signal: AbortSignal | undefined
    },
  ): Promise<HoldOutcome<result>> {
    const name = `${key}:lock`
    // The lease uses the database's clock at execution, so clock skew between replicas and a wait
    // for a pooled connection extend no lease. Its row has no `expires_at`, so the sweep of
    // expired rows, which uses the replica's clock, never deletes a held lock.
    const now = `(extract(epoch from clock_timestamp()) * 1000)::bigint`
    // `limit` is the deadline of the hold on the database's clock, past which no renewal extends
    // the lease.
    const value = `json_build_object('limit', ${now} + $4::bigint, 'token', $2::text, 'until', ${now} + $3::bigint)::text`
    // The end of the lease that the last confirmed statement set, at the latest, on the monotonic
    // clock, which a step of the wall clock does not move.
    let expiry = 0
    // Each hold writes a token of its own, so a holder whose lease expired deletes no lock that
    // another replica took since.
    const token = crypto.randomUUID()
    const waiting = performance.now()
    while (true) {
      // A waiter that gave up takes no lock, and sends no further attempt.
      options.signal?.throwIfAborted()
      // A refused `on conflict do update` still locks the row of the holder. If the client of this
      // replica runs inside a transaction, that lock blocks the release of the holder until the
      // transaction ends. So the `update` takes only an expired lease, since it locks only the
      // rows that match, and the insert does nothing on a conflict. One statement runs both, so
      // each attempt of a waiter is one round trip. The insert runs only if the `update` took no
      // row.
      // A failed attempt can still have taken the lock, such as one whose reply the connection
      // lost, so it gives the lock back before it rejects, and no later hold waits on its lease.
      const at = performance.now()
      const taken = await query(
        `with updated as (update ${table} set value = ${value}, expires_at = null where key = $1 and coalesce((value::json->>'until')::bigint, 0) <= ${now} returning key), inserted as (insert into ${table} (key, value, expires_at) select $1, ${value}, null where not exists (select 1 from updated) on conflict (key) do nothing returning key) select key from updated union all select key from inserted`,
        [name, token, lease, holdLimit],
      ).catch(async (error: unknown) => {
        await client
          .query(
            `delete from ${table} where key = $1 and value::json->>'token' = $2`,
            [name, token],
          )
          .catch(() => undefined)
        throw error
      })
      if (taken.rows.length > 0) {
        expiry = at + lease
        break
      }
      // The holds of the key on the stores of the client keep waiting while this hold polls for
      // another replica. A hold whose turn ended sends no further attempt, since the next hold
      // sends its own.
      if (!options.renew(attemptLease)) return { type: 'turn.lost' }
      // Keep the process alive only while the hold still waits for another attempt.
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Signal.abortable(
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, pause(performance.now() - waiting))
          }),
          { signal: options.signal },
        )
      } finally {
        clearTimeout(timer)
      }
    }
    // An attempt in flight at the abort can still take the lock, which then goes back at once, so
    // a waiter that gave up runs no fn and holds no lock.
    if (options.signal?.aborted) {
      await client
        .query(
          `delete from ${table} where key = $1 and value::json->>'token' = $2`,
          [name, token],
        )
        .catch(() => undefined)
      options.signal.throwIfAborted()
    }
    options.renew(expiry - performance.now())
    const deadline = expiry - lease + holdLimit
    // A hold that runs longer than the lease, such as a slow refresh, renews it, so no other replica
    // takes the lock and sends the same refresh token. The renewals follow those of `Store.redis`.
    // Each renewal caps the lease at the deadline of the hold, and extends only a live lease, both
    // on the database's clock when the query runs. So a renewal that waits for a pooled connection
    // or a row lock neither passes the deadline nor revives an expired lease, and the lock of a
    // hold that never settles expires at about 117 seconds.
    const renewal = createActor(
      Redis.machines.renewal.provide({
        actions: {
          // The timer of the next renewal does not wait on this one. A failed renewal leaves the
          // lease, which the next renewal extends, or which expires.
          renew: () => {
            const at = performance.now()
            // Only a renewal that the database confirms during the hold renews the turn in
            // memory, and one that finds the lease gone ends it, so the holds of the key on the
            // client's stores wait no longer than other replicas.
            void client
              .query(
                `update ${table} set value = json_build_object('limit', (value::json->>'limit')::bigint, 'token', $2::text, 'until', least(${now} + $3::bigint, (value::json->>'limit')::bigint))::text where key = $1 and value::json->>'token' = $2 and (value::json->>'until')::bigint > ${now} returning key`,
                [name, token, lease],
              )
              .then(({ rows }) => {
                if (renewal.getSnapshot().status === 'done') return
                if (rows.length > 0) expiry = Math.min(at + lease, deadline)
                options.renew(rows.length > 0 ? expiry - performance.now() : 0)
              })
              .catch(() => undefined)
          },
        },
      }),
      // The renewals keep no process alive, as those of `Store.redis`.
      { clock: Clock.unref },
    ).start()
    // The check reads the lease on the database's clock. A lease that ended never returns to the
    // hold, since a renewal extends only a live lease and a new hold writes its own token. So a
    // check that passes shows that no other replica held the lock since the hold started.
    // The check is a write that changes no value, so a client that sends reads to a standby
    // sends it to the primary, and it reads the latest lease.
    // Only the error of this hold's check runs `fn` again. A nested hold's check, such as that of
    // an outer lock, rejects the hold with its error, so no hold repeats `fn` without end.
    let lost: LockLostError | undefined
    const check = async () => {
      const { rows } = await query(
        `update ${table} set value = value where key = $1 and value::json->>'token' = $2 and (value::json->>'until')::bigint > ${now} returning key`,
        [name, token],
      )
      if (rows.length > 0) return
      // Each failed check throws the same error, so a later check keeps the replay.
      lost ??= new LockLostError()
      throw lost
    }
    try {
      return { result: await fn(check), type: 'settled' }
    } catch (error) {
      if (lost !== undefined && error === lost)
        return { error: lost, type: 'lease.lost' }
      throw error
    } finally {
      renewal.send({ type: 'hold.end' })
      // The holds of the key on the client's stores wait at most `attemptLease` for the answer
      // to the release. Then the next hold sends its own attempt, which the database refuses
      // while the lock stays.
      options.renew(Math.min(attemptLease, expiry - performance.now()))
      // A failed release leaves the lease, which expires within `lease`.
      await client
        .query(
          `delete from ${table} where key = $1 and value::json->>'token' = $2`,
          [name, token],
        )
        .catch(() => undefined)
    }
  }

  return {
    // The instances on the table in this process hear the saved changes of each other through it,
    // also through another store of the same client, such as one that each module of an app
    // creates. A runtime without `WeakRef` has no `connect`, so its instances read sign-outs from
    // the table instead.
    ...(connect ? { connect } : {}),
    async getItem(key) {
      const { rows } = await query(
        `select value from ${table} where key = $1 and (expires_at is null or expires_at > $2)`,
        [key, Date.now()],
      )
      const [row] = rows as readonly { value: string }[]
      return row ? StoreValue.parse(row.value) : undefined
    },
    json: true,
    // The holds of a key on the stores of the client wait in memory, so each takes the lock row
    // with one attempt, and only a hold that waits for another replica polls. Each answer of the
    // database to the hold renews its turn: an attempt for `attemptLease`, and the lock and each
    // renewal that the database confirms until the lease ends, counted from the statement's start.
    // The release gets `attemptLease`. So a hold whose statement gets no answer, or whose lease
    // ended, frees the queue no later than the database.
    // A hold that lost its lease runs `fn` again under a new hold, as `Store.file` does after a
    // takeover, so a step that calls the check repeats instead of failing. After `holdAttempts`
    // holds, the call rejects with the check's error, so a callback that outlasts each lease ends.
    // Each hold waits in memory for a turn of its own.
    async lock(key, fn, options) {
      const signal = options?.signal
      let holds = 0
      while (true) {
        const outcome = await queue(
          key,
          (_, renew) => hold(key, fn, { renew, signal }),
          { lease: attemptLease, signal },
        )
        if (outcome.type === 'settled') return outcome.result
        if (outcome.type === 'turn.lost') continue
        holds += 1
        if (holds === holdAttempts) throw outcome.error
      }
    },
    async removeItem(key) {
      await query(`delete from ${table} where key = $1`, [key])
    },
    async setItem(key, value, options = {}) {
      const { expiresAt } = options
      // Serialization throws before any query starts, so no query is left without a handler. The
      // column holds whole milliseconds, so a fraction rounds up, and the row never expires early.
      const values = [
        key,
        StoreValue.stringify(value),
        expiresAt === undefined ? null : Math.ceil(expiresAt),
      ]
      // The alias distinguishes a table named `excluded` from the proposed row of `on conflict`.
      const upsert = `insert into ${table} as target (key, value, expires_at) values ($1, $2, $3) on conflict (key) do update set value = excluded.value, expires_at = excluded.expires_at`
      if (expiresAt === undefined) {
        await query(upsert, values)
        return
      }
      // Only entries with an expiry, such as redirects in progress, expire, so their writes sweep.
      // The sweep is a statement of its own, so no write holds its row locks while it waits on its
      // own row, and it runs beside the write, so it adds no round trip. A client in a transaction
      // runs the sweep first, with the written key, so every transaction locks rows in the order
      // of the sweep. A failed sweep fails no write, since a read skips the rows that it leaves.
      const [, write] = await Promise.allSettled([
        query(`delete from ${table} where expires_at <= $1`, [Date.now()]),
        query(upsert, values),
      ])
      if (write.status === 'rejected') throw write.reason
    },
    async update(key, fn) {
      // The text of the row that the previous attempt read, or `null` for no row.
      let previous: string | null | undefined
      // The attempts in a row whose write matched no row while the read value stayed the same.
      let unchanged = 0
      while (true) {
        const now = Date.now()
        const { rows } = await query(
          `select value from ${table} where key = $1 and (expires_at is null or expires_at > $2)`,
          [key, now],
        )
        const [row] = rows as readonly { value: string }[]
        // A write that matched no row while the read value stayed the same is a refusal, such as
        // by a row-level security policy, or a peer that wrote the key and then restored it. A
        // peer rarely does so three times in a row, so the third such attempt rejects.
        unchanged =
          previous !== undefined && previous === (row?.value ?? null)
            ? unchanged + 1
            : 0
        if (unchanged >= 3)
          throw new Error(
            'Refused write: the conditional write of the store matched no row. Grant the role update and delete on the table.',
          )
        const { expiresAt, result, value } = fn(
          row ? StoreValue.parse(row.value) : undefined,
        )
        // Serialization throws before the write starts, so no query is left without a handler. A
        // value without a JSON form, such as a function, rejects, and never deletes the row.
        const next =
          value === undefined
            ? undefined
            : (StoreValue.stringify(value) as string | undefined)
        if (value !== undefined && next === undefined)
          throw new TypeError(
            'Unserializable value: the value has no JSON form. Write a value that JSON holds.',
          )
        const expires = expiresAt === undefined ? null : Math.ceil(expiresAt)
        // Each write lands only if the row still holds the text that `fn` read, in one
        // statement, so of concurrent updates that read one value only one writes, and each
        // other reads again. A row that expired counts as absent, also one that expired after
        // the read, so the write reads the clock again.
        const at = Date.now()
        const write = () => {
          if (row && next === undefined)
            return query(
              `delete from ${table} where key = $1 and value = $2 and (expires_at is null or expires_at > $3) returning key`,
              [key, row.value, at],
            )
          if (row)
            return query(
              `update ${table} set value = $2, expires_at = $3 where key = $1 and value = $4 and (expires_at is null or expires_at > $5) returning key`,
              [key, next, expires, row.value, at],
            )
          if (next === undefined)
            // An absent entry that stays absent is already written.
            return { rows: [key] }
          return query(
            `insert into ${table} as target (key, value, expires_at) values ($1, $2, $3) on conflict (key) do update set value = excluded.value, expires_at = excluded.expires_at where target.expires_at <= $4 returning key`,
            [key, next, expires, at],
          )
        }
        // A write with an expiry sweeps the expired rows beside it, as `setItem` does, in the same
        // order. A failed sweep fails no write.
        const [, written] = await Promise.allSettled([
          expires === null || next === undefined
            ? undefined
            : query(`delete from ${table} where expires_at <= $1`, [at]),
          write(),
        ])
        if (written.status === 'rejected') throw written.reason
        if (written.value.rows.length > 0) return result
        previous = row?.value ?? null
      }
    },
    async takeItem(key) {
      // One statement reads and deletes the row, so of concurrent calls only one returns it.
      const { rows } = await query(
        `delete from ${table} where key = $1 returning value, expires_at`,
        [key],
      )
      const [row] = rows as readonly {
        expires_at: number | string | null
        value: string
      }[]
      if (!row) return undefined
      if (row.expires_at !== null && Number(row.expires_at) <= Date.now())
        return undefined
      return StoreValue.parse(row.value)
    },
  }
}

/**
 * How long a hold of `lock` keeps the lock without a renewal, in milliseconds, unless it releases
 * it first. A holder renews it each third of the lease while its `fn` runs. The lease is longer
 * than `refreshTimeout` in `Api.ts`, so no other replica sends the token of a refresh in flight, also if
 * each renewal fails. It is shorter than the 30 seconds in which a rotated token returns the same
 * tokens, so a refresh that waited for the lock of a holder that crashed before its first renewal
 * still recovers them.
 */
const lease = 27_000

/**
 * Milliseconds after the start of a hold past which no renewal extends its lease, so a hold whose
 * `fn` never settles frees the lock for other replicas.
 */
const holdLimit = 120_000

/**
 * The most holds that one call of `lock` takes, the first and each after a lost lease, before it
 * rejects with the error of the check.
 */
const holdAttempts = 3

/** How the turn of a hold ended: `fn` settled, its check found no lease, or the queue passed it on. */
type HoldOutcome<result> =
  | { error: LockLostError; type: 'lease.lost' }
  | { result: result; type: 'settled' }
  | { type: 'turn.lost' }

/**
 * Milliseconds that the holds of a key on the stores of one client wait in memory for an answer to
 * the attempt of the hold before them, after which the next hold sends an attempt of its own.
 */
const attemptLease = 1_000

/**
 * Returns the milliseconds until the next attempt of a hold that has waited `waited` milliseconds
 * for another replica. The pause is a twentieth of the wait, so it adds at most about 5 % to a wait.
 * It stays between 10 and 100 milliseconds, so a short wait ends at once, and a long wait, such as
 * for the lease of a crashed replica, sends few queries.
 */
function pause(waited: number) {
  return Math.min(Math.max(waited / 20, 10), 100)
}

/**
 * The property of a client that holds the memory of each of its tables, by the quoted table name.
 * The client owns the registry, so a client that the app drops frees it.
 */
const connections = Symbol('postgres.connections')

/**
 * Returns the memory of `options.table` of `client`, which each store of the pair shares, such as
 * the stores that an app creates for each request. A client that holds no new property, such as a
 * frozen wrapper or a Proxy that forwards reads to another object, gives each store its own.
 */
function shared(client: create.Client, options: { table: string }) {
  const { table } = options
  const owner = client as {
    [connections]?: Map<string, ReturnType<typeof state>>
  }
  // `Reflect.defineProperty` reports a refusal instead of throwing. A configurable property lets a
  // Proxy's `get` trap return another value without breaking the Proxy's invariants.
  if (!owner[connections])
    Reflect.defineProperty(client, connections, {
      configurable: true,
      value: new Map(),
    })
  const tables = owner[connections]
  if (!tables) return state()
  const current = tables.get(table) ?? state()
  tables.set(table, current)
  return current
}

/** Creates the memory of one table of a client. */
function state() {
  return {
    // The listeners of each key. A runtime without `WeakRef` holds no listener, so its instances
    // read sign-outs from the table instead.
    connect: typeof WeakRef === 'function' ? Broadcast.create() : undefined,
    // The holds of each key, which wait in memory for the holds before them on the client's stores.
    queue: Lock.create(),
  }
}

/**
 * Returns the name of the index on `expires_at` of the table `name`. Postgres keeps the first 63
 * bytes of an identifier, so a longer name could name the table itself, and `if not exists` would
 * then skip the index. A name that does not fit keeps 31 characters of the table, and 16 hex digits
 * of its SHA-256 hash.
 */
function indexName(name: string) {
  const suffix = '_expires_at_idx'
  if (name.length + suffix.length <= 63) return `${name}${suffix}`
  const hash = Hash.sha256(Bytes.fromString(name), { as: 'Hex' }).slice(2, 18)
  return `${name.slice(0, 31)}_${hash}${suffix}`
}

/**
 * Returns whether `error` is Postgres's refusal of a query that names no table (`42P01`). Clients
 * hold the SQLSTATE in `code`, as `pg` and `postgres` do, in `errno`, as Bun's `SQL` does, or in
 * `meta.code`, as Prisma does.
 */
function undefinedTable(error: unknown) {
  if (typeof error !== 'object' || error === null) return false
  const { code, errno, meta } = error as {
    code?: unknown
    errno?: unknown
    meta?: { code?: unknown } | undefined
  }
  return code === '42P01' || errno === '42P01' || meta?.code === '42P01'
}

export declare namespace create {
  /**
   * A Postgres client with positional parameters, such as a `pg` pool or client. For `postgres`,
   * pass `{ query: async (text, values) => ({ rows: await sql.unsafe(text, values as postgres.ParameterOrJSON<never>[]) }) }`.
   * The cast is necessary, since `sql.unsafe` takes a mutable array of its own parameter type.
   *
   * Create such a wrapper once and pass the same object to each store, since the stores of one
   * object share `connect` and the holds of `lock` that wait in memory.
   */
  type Client = {
    /** Runs `text` with the positional `values`, and resolves with the rows. */
    query: (
      text: string,
      values: readonly unknown[],
    ) => Promise<{ rows: readonly unknown[] }>
  }

  type Options = {
    /**
     * The table, optionally with its schema, such as `auth.sessions`. Each part holds only letters,
     * digits, and underscores. SQL names such as `excluded` also work. Defaults to `tempo_id_store`.
     */
    table?: string | undefined
  }
}
