/**
 * A store in Redis, as `Store.redis` returns it.
 * @module
 */
import { Hex } from 'ox'
import {
  type ActorRefFrom,
  assign,
  createActor,
  type SnapshotFrom,
  setup,
} from 'xstate'
import * as Broadcast from '../internal/Broadcast.js'
import * as Clock from '../internal/Clock.js'
import * as Lock from '../internal/Lock.js'
import * as Signal from '../internal/Signal.js'
import * as StoreValue from '../internal/StoreValue.js'
import type * as Store from '../Store.js'

/**
 * Returns a store in Redis. Each value is stored as ox's `Json`, so a `bigint` survives. An entry
 * with an expiry expires in Redis at `expiresAt`, through `SET` with `PXAT`, which takes whole
 * milliseconds, so a fraction rounds up. The store sends `GET`, `SET`, and `DEL` with each key as it
 * is, such as `tempo-id:session:<id>`. `takeItem` reads and deletes with one `GETDEL`, so replicas
 * that share the database take each value once. `lock` holds the key `<key>:lock` with a lease of
 * 27 seconds, set to a token of the hold with `SET` and `NX`, renews the lease each 9 seconds
 * while the hold runs, until the lease ends 117 seconds after the hold starts, and releases it with
 * an `EVAL` that deletes only that token. The holds of a key on the stores of one `client` wait in
 * memory, so each sends one `SET`, and only a hold that waits for another process sends more. Its
 * pause before each further `SET` is a twentieth of its wait so far, from 10 to 100 milliseconds. If
 * an attempt gets no answer within 1 second, the next hold sends its own. A crashed holder's lock
 * expires within 27 seconds, and a hung holder's at about 117 seconds. If the holder crashed after
 * Tempo ID answered its refresh within 9 seconds, the next refresh thus still receives the new
 * tokens, which Tempo ID returns again for 30 seconds. A slower answer renews the lease, so the lock
 * can outlast them.
 * `update` reads with `GET` and writes with an `EVAL` that sets
 * the key only if it still holds the value read and no `lock` holds the key, and reads again otherwise. On
 * Redis Cluster, where the key and its lock occupy two hash slots, `update` writes under `lock`,
 * with the same `EVAL` on the key alone, so a holder whose lease expired overwrites no later write.
 * So the `backend` plugin's replicas write the logout index of each `sid` in a read and a write, without the lock, and a
 * logout token ends every session of the `sid`. The store needs Redis 6.2 or later. The instances on
 * the stores of one `client` hear each other's saved changes in memory through `connect`. So a
 * sign-out empties the session of each such instance in the process at once. An instance in another
 * process reads the sign-out from Redis at its next refresh.
 *
 * `client` is any client with `sendCommand(args)`, such as a `redis` client.
 *
 * Use a Redis server with TLS and authentication. Each value holds a refresh token, and an access
 * key's private key.
 *
 * @throws {Error} When the client rejects a command, such as a refusal of a read-only replica. The
 * message holds only the command's name and the leading error code of the refusal, such as
 * `SET failed with READONLY.`, since a client such as `ioredis` attaches the command to its error,
 * and a refusal such as `ERR unknown command` quotes the key and the value.
 *
 * @throws {StoreValue.InvalidValueError} When a read finds a value that holds no valid JSON, such
 * as after a hand edit. The error quotes none of the value.
 * @throws {TypeError} When `setItem` receives a value that has no JSON form, such as a value with a
 * cycle, a `CryptoKey`, or a top-level `undefined`. It rejects before any command, also for an
 * `expiresAt` that passed, so the stored entry stays. In a browser, a session's access key is a
 * non-extractable `CryptoKey`, so a sign-in that generates its access key rejects with this error
 * before any request, and the emailed code stays valid. Keep a browser's session in the default
 * store.
 *
 * @example
 * ```ts
 * import { Accounts, Store } from 'accounts'
 * import { backend } from 'accounts/plugins'
 * import { createClient } from 'redis'
 *
 * const redis = await createClient({ url: process.env.REDIS_URL }).connect()
 * const accounts = Accounts.create({
 *   clientId: process.env.CLIENT_ID!,
 *   clientSecret: process.env.CLIENT_SECRET!,
 *   plugins: [backend({ store: Store.redis(redis) })],
 * })
 * ```
 */
export function create(client: create.Client): Store.Store {
  // A command holds a session's ID in its key, and a refresh token in its value. The client's error
  // can attach the command, and some refusals quote it, so a rejection keeps only the error code.
  async function send(args: string[]) {
    try {
      return await client.sendCommand(args)
    } catch (error) {
      const code = (() => {
        if (!(error instanceof Error)) return undefined
        // An `ioredis` Cluster client with auto-pipelining refuses a command whose keys occupy two
        // hash slots before it sends it, with a message of its own, where Redis answers `CROSSSLOT`.
        if (error.message === crossSlot) return 'CROSSSLOT'
        return /^[A-Z][A-Z0-9_]*\b/.exec(error.message)?.[0]
      })()
      throw new Error(
        code ? `${args[0]} failed with ${code}.` : `${args[0]} failed.`,
      )
    }
  }

  // Redis Cluster refuses a script whose keys occupy two hash slots, such as an entry and its lock.
  // After such a refusal, `update` writes under `lock`, as a replica without `update` does.
  let slots: 'one' | 'split' = 'one'

  async function getItem(key: string) {
    const value = await send(['GET', key])
    return typeof value === 'string' ? StoreValue.parse(value) : undefined
  }

  // The holds of a key on the stores of the client wait in memory, so each takes the lock in Redis
  // with one attempt, and only a hold that waits for another process polls. Each answer of Redis to
  // the hold renews its turn: a refusal for the pause plus `attemptLease`, and the lock and each renewal that
  // Redis confirms until the lock in Redis expires, counted from the command's start. The release
  // gets `attemptLease`. So a hold whose command gets no answer, or whose lock in Redis expired,
  // frees the queue no later than Redis.
  const { connect, queue } = shared(client)

  function lock<result>(
    key: string,
    fn: () => Promise<result>,
    options?: Store.lock.Options,
  ) {
    return queue(
      key,
      (_, renew) => hold(key, fn, { renew, signal: options?.signal }),
      { lease: attemptLease, signal: options?.signal },
    )
  }

  // Each replica holds its own client, so a lock in memory orders no other replica's writes, such
  // as two sign-ins of one `sid` that rewrite its logout index at once.
  async function hold<result>(
    key: string,
    fn: () => Promise<result>,
    options: {
      renew: (lease: number) => void
      signal: AbortSignal | undefined
    },
  ) {
    const name = `${key}:lock`
    // Each hold sets a token of its own, so a holder whose lease expired deletes no lock that
    // another replica took since.
    const token = crypto.randomUUID()
    // A failed attempt can still have taken the lock, such as one whose reply the connection lost,
    // so it gives the lock back before it rejects, and no later hold waits on its lease.
    const attempt = () =>
      send(['SET', name, token, 'NX', 'PX', String(lease)]).catch(
        async (error: unknown) => {
          await send(['EVAL', release, '1', name, token]).catch(() => undefined)
          throw error
        },
      )
    // The start of the attempt that took the lock, from which its lease in Redis runs. The turn in
    // memory counts on the monotonic clock, which a step of the wall clock does not move.
    const taken = await (async () => {
      const waiting = performance.now()
      while (true) {
        // A waiter that gave up during the pause sends no further attempt.
        options.signal?.throwIfAborted()
        const at = performance.now()
        if ((await attempt()) === 'OK') return at
        // The next attempt needs its full lease after the pause. Otherwise a slow reply lets a
        // second caller start a poll for the same lock.
        const delay = pause(performance.now() - waiting)
        options.renew(delay + attemptLease)
        // An abort ends the pause at once, and its timer, which would keep the process alive.
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          await Signal.abortable(
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, delay)
            }),
            { signal: options.signal },
          )
        } finally {
          clearTimeout(timer)
        }
      }
    })()
    // An attempt in flight at the abort can still take the lock, which then goes back at once, so a
    // waiter that gave up runs no fn and holds no lock.
    if (options.signal?.aborted) {
      await send(['EVAL', release, '1', name, token]).catch(() => undefined)
      options.signal.throwIfAborted()
    }
    // A hold that runs longer than the lease, such as a slow refresh, renews it, so no other replica
    // takes the lock and sends the same refresh token. A crashed holder renews nothing, so its lock
    // expires within `lease`. Each renewal caps the lease at the deadline of the hold, also if a
    // timer runs late, so the lock of a hold that never settles expires at `holdLimit`.
    const deadline = Date.now() + holdLimit
    // The end of the lease in Redis that the last confirmed command set, at the latest.
    let expiry = taken + lease
    options.renew(expiry - performance.now())
    const renewal = createActor(
      machines.renewal.provide({
        actions: {
          // The timer of the next renewal does not wait on this one. A failed renewal leaves the
          // lease, which the next renewal extends, or which expires.
          renew: () => {
            const at = performance.now()
            const left = Math.min(lease, deadline - Date.now())
            if (left <= 0) return
            // Only a renewal that Redis confirms during the hold renews the turn in memory, and one
            // that finds the lock gone ends it, so the holds of the key on the client's stores wait
            // no longer than other processes. A client can return the integer reply as a string or
            // a `bigint`, and a reply of another shape renews nothing.
            void send(['EVAL', renew, '1', name, token, String(left)])
              .then((reply) => {
                if (renewal.getSnapshot().status === 'done') return
                if (reply === 0 || reply === '0' || reply === 0n)
                  return options.renew(0)
                if (reply !== 1 && reply !== '1' && reply !== 1n) return
                expiry = at + left
                options.renew(expiry - performance.now())
              })
              .catch(() => undefined)
          },
        },
      }),
      // The renewals keep no process alive, such as a CLI whose last fill was never signed, so the
      // process exits once `fn` waits on nothing else, and its lease expires within `lease`.
      { clock: Clock.unref },
    ).start()
    try {
      return await fn()
    } finally {
      renewal.send({ type: 'hold.end' })
      // The holds of the key on the client's stores wait at most `attemptLease` for the answer to
      // the release. Then the next hold sends its own attempt, which Redis refuses while the lock stays.
      options.renew(Math.min(attemptLease, expiry - performance.now()))
      // A failed release leaves the lease, which expires within `lease`.
      await send(['EVAL', release, '1', name, token]).catch(() => undefined)
    }
  }

  async function removeItem(key: string) {
    await send(['DEL', key])
  }

  async function setItem(
    key: string,
    value: unknown,
    options: { expiresAt?: number | undefined } = {},
  ) {
    const { expiresAt } = options
    // Serialization throws before any command, also for a write that only deletes.
    const text = StoreValue.stringify(value)
    // JSON has no form of a top-level `undefined`, function, or symbol, so its text is `undefined`.
    if (text === undefined)
      throw new TypeError(
        'Unserializable value: the value has no JSON form, such as `undefined` or a function. Call `removeItem` to delete the entry.',
      )
    // Redis refuses an expiry that is not in the future, and the entry would expire at once.
    if (expiresAt !== undefined && expiresAt <= Date.now()) {
      await send(['DEL', key])
      return
    }
    await send([
      'SET',
      key,
      text,
      // `PXAT` takes whole milliseconds, so a fraction rounds up, and the entry never expires early.
      ...(expiresAt === undefined
        ? []
        : ['PXAT', String(Math.ceil(expiresAt))]),
    ])
  }

  const update: NonNullable<Store.Store['update']> = (key, fn) =>
    slots === 'split' ? lock(key, () => write(key, fn)) : write(key, fn)

  /**
   * Reads the entry at `key`, and writes the `value` that `fn` returns with `swap`, only if the
   * entry still holds the value read, and reads again otherwise. On Redis Cluster, `update` holds
   * `lock`, so the script names only the entry's key, since the lock's key occupies another slot.
   */
  async function write<result>(
    key: string,
    fn: (value: unknown) => Store.update.Return<result>,
  ): Promise<result> {
    const keys = slots === 'split' ? [key] : [key, `${key}:lock`]
    // The text that the previous attempt read, and the attempts in a row whose write found another
    // value while that text stayed the same.
    let read: unknown
    let unchanged = 0
    while (true) {
      const previous = await send(['GET', key])
      // A peer rarely writes the key and then restores it three times in a row, so the third such
      // refusal rejects, such as for a client that alters an argument of each command.
      unchanged = read !== undefined && previous === read ? unchanged + 1 : 0
      read = previous ?? null
      if (unchanged >= 3)
        throw new Error(
          'Refused write: the conditional write of the store found another value three times. Send each argument of a command as it is.',
        )
      const { expiresAt, result, value } = fn(
        typeof previous === 'string' ? StoreValue.parse(previous) : undefined,
      )
      // Serialization throws before the write, so a value without a JSON form never deletes the
      // entry.
      const next =
        value === undefined
          ? undefined
          : (StoreValue.stringify(value) as string | undefined)
      if (value !== undefined && next === undefined)
        throw new TypeError(
          'Unserializable value: the value has no JSON form. Write a value that JSON holds.',
        )
      // An absent entry that stays absent is already written.
      if (typeof previous !== 'string' && next === undefined) return result
      // An expiry that passed deletes the entry, as `setItem` does.
      const expired = expiresAt !== undefined && expiresAt <= Date.now()
      const written = await send([
        'EVAL',
        swap,
        String(keys.length),
        ...keys,
        typeof previous === 'string' ? previous : '',
        typeof previous === 'string' ? '1' : '0',
        next === undefined || expired ? '' : next,
        expiresAt === undefined ? '' : String(Math.ceil(expiresAt)),
      ]).catch((error: unknown) => {
        if (
          error instanceof Error &&
          error.message === 'EVAL failed with CROSSSLOT.'
        )
          return 'split'
        throw error
      })
      if (written === 'OK') return result
      if (written === 'split') {
        slots = 'split'
        return update(key, fn)
      }
      if (written === 'LOCKED') {
        // The holder of the lock can write the same text again, which is no refusal.
        read = undefined
        await new Promise((resolve) => setTimeout(resolve, 10))
        continue
      }
      if (written !== 'CHANGED')
        throw new Error(
          'Unexpected reply: the conditional write of the store returned no status. Return each status reply as a string.',
        )
    }
  }

  return {
    // The instances on the stores of the client in this process hear the saved changes of each other
    // through it. A runtime without `WeakRef`, such as a Worker with a compatibility date before
    // 2025-05-05, has no `connect`, so its instances read sign-outs from Redis instead.
    ...(connect ? { connect } : {}),
    getItem,
    json: true,
    lock,
    removeItem,
    async removeItemIf(key, matches) {
      // A replica may keep returning an old value after the primary receives a replacement.
      for (let attempt = 0; attempt < 3; attempt++) {
        const text = await send(['GET', key])
        if (typeof text !== 'string') return undefined
        const value = StoreValue.parse(text)
        if (!matches(value)) return value
        // Redis exposes sha1hex in Lua. A fresh prefix binds the comparison to this read.
        // The command names only the session key and carries no part of the session.
        const nonce = crypto.randomUUID()
        const hash = await crypto.subtle.digest(
          'SHA-1',
          new TextEncoder().encode(nonce + text),
        )
        const reply = await send([
          'EVAL',
          remove,
          '1',
          key,
          nonce,
          Hex.fromBytes(new Uint8Array(hash)).slice(2),
        ])
        if (reply === 'OK') return undefined
        if (reply !== 'CHANGED')
          throw new Error('Unexpected conditional deletion reply.')
      }
      throw new Error(
        'Refused deletion: the store found another value three times.',
      )
    },
    setItem,
    async takeItem(key) {
      const value = await send(['GETDEL', key])
      return typeof value === 'string' ? StoreValue.parse(value) : undefined
    },
    update,
  }
}

/**
 * The memory of each client, by the client object itself. The map holds no client that the app
 * dropped, and reads or writes no property of a client, so no trap of a Proxy client runs.
 */
const states = new WeakMap<create.Client, ReturnType<typeof state>>()

/**
 * Returns the memory of `client`, which each store of the same client object shares, such as the
 * stores that an app creates for each request. Another object, such as one from
 * `Object.create(client)` or another Proxy of the same target, gets its own.
 */
function shared(client: create.Client) {
  const current = states.get(client) ?? state()
  states.set(client, current)
  return current
}

/** Creates the memory of one client. */
function state() {
  return {
    // The listeners of each key. A runtime without `WeakRef` holds no listener.
    connect: typeof WeakRef === 'function' ? Broadcast.create() : undefined,
    // The holds of each key, which wait in memory for the holds before them on the client's stores.
    queue: Lock.create(),
  }
}

/** The refusal of an `ioredis` Cluster client for a command whose keys occupy two hash slots. */
const crossSlot =
  'All the keys in a pipeline command should belong to the same slot'

/**
 * Milliseconds that the holds of a key on one store wait in memory for an answer to the attempt of
 * the hold before them, after which the next hold sends an attempt of its own.
 */
const attemptLease = 1_000

/**
 * Returns the milliseconds until the next attempt of a hold that has waited `waited` milliseconds
 * for another process. The pause adds at most a twentieth to the wait. A long wait, such as for a
 * payment at a slow endpoint, sends few commands.
 */
function pause(waited: number) {
  return Math.min(100, Math.max(10, waited / 20))
}

/**
 * Milliseconds that a `lock` holds without a renewal, so the lock of a crashed holder expires. A
 * holder renews it each third of the lease while its `fn` runs. The lease is longer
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

/** Milliseconds between two renewals of a lease, a third of `lease`. */
const renewalInterval = lease / 3

/**
 * Writes `ARGV[3]` to the key `KEYS[1]`, with the expiry `ARGV[4]` if any, or deletes it for an empty
 * `ARGV[3]`, only if the key still holds `ARGV[1]`, or is absent for an `ARGV[2]` of `0`. A
 * `lock` of the key, at `KEYS[2]` if the caller names it, also refuses the write, so a replica that
 * writes the key under `lock` with `setItem`, such as a replica of an earlier version, overwrites no update. Returns
 * the status `OK` for a write, `LOCKED` for a held lock, and `CHANGED` for another value. A status
 * reply stays a string in each client, which can map an integer reply to a string or a `bigint`.
 */
const swap = [
  "if KEYS[2] and redis.call('EXISTS', KEYS[2]) == 1 then return redis.status_reply('LOCKED') end",
  "local current = redis.call('GET', KEYS[1])",
  "if (ARGV[2] == '0' and current) or (ARGV[2] == '1' and current ~= ARGV[1]) then return redis.status_reply('CHANGED') end",
  "if ARGV[3] == '' then redis.call('DEL', KEYS[1])",
  "elseif ARGV[4] == '' then redis.call('SET', KEYS[1], ARGV[3])",
  "else redis.call('SET', KEYS[1], ARGV[3], 'PXAT', ARGV[4]) end",
  "return redis.status_reply('OK')",
].join(' ')

/** Deletes the entry only if the digest still matches the bytes that the caller read. */
const remove = [
  "local value = redis.call('GET', KEYS[1])",
  "if value and redis.sha1hex(ARGV[1] .. value) ~= ARGV[2] then return redis.status_reply('CHANGED') end",
  "if value then redis.call('DEL', KEYS[1]) end",
  "return redis.status_reply('OK')",
].join(' ')

/** Extends the lease of the lock to `ARGV[2]` only if it still holds the token of the hold. */
const renew =
  "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('PEXPIRE', KEYS[1], ARGV[2]) end return 0"

/** Deletes the lock only if it still holds the token of the hold that releases it. */
const release =
  "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0"

export declare namespace create {
  /**
   * A Redis client that sends a raw command, such as a `redis` client. For `ioredis`, pass
   * `{ sendCommand: (args) => client.call(...args) }`, and share that object between the stores of
   * the app, so they share `connect` and the holds of `lock` that wait in memory.
   *
   * A client object addresses one Redis database. A client that picks its database at each command,
   * such as from the tenant of the request, lets an instance read another tenant's session.
   */
  type Client = {
    /** Sends one command, such as `['GET', key]`, and resolves with its reply. */
    sendCommand: (args: string[]) => Promise<unknown>
  }
}

export namespace machines {
  /**
   * The machine of the renewals of one hold of `lock`. In `renewing`, each `renewalInterval` renews
   * the lease while the renewed lease ends within `holdLimit` of the start of the hold. The tenth
   * renewal, at 90 seconds, extends the lease to 117 seconds, so a hold whose `fn` never settles
   * frees the lock at about 117 seconds.
   *
   * | State      | Meaning                                                            |
   * | ---------- | ------------------------------------------------------------------ |
   * | `renewing` | The hold runs, and the next interval renews the lease.             |
   * | `lapsing`  | The hold runs past its renewals, and its lease expires unrenewed.  |
   * | `released` | The hold ended, so no renewal follows. The actor stops.            |
   */
  export const renewal = setup({
    actions: {
      /** Counts a renewal. */
      count: assign((args) => ({ renewals: args.context.renewals + 1 })),
      /** Extends the lease of the lock to `lease`, at most to the deadline of the hold, if the lock still holds the token of the hold. `create` provides it. */
      renew: () => {},
    },
    delays: { renewalInterval },
    guards: {
      /** Whether the lease that the next renewal extends ends within `holdLimit` of the start of the hold. */
      renewable: (args) =>
        (args.context.renewals + 1) * renewalInterval + lease <= holdLimit,
    },
    types: {
      context: {} as renewal.Context,
      events: {} as renewal.Event,
    },
  }).createMachine({
    context: { renewals: 0 },
    id: 'renewal',
    initial: 'renewing',
    states: {
      lapsing: {
        on: { 'hold.end': { target: 'released' } },
      },
      released: { type: 'final' },
      renewing: {
        after: {
          renewalInterval: [
            {
              actions: ['count', 'renew'],
              guard: 'renewable',
              // A reentry starts the timer of the next renewal.
              reenter: true,
              target: 'renewing',
            },
            { target: 'lapsing' },
          ],
        },
        on: { 'hold.end': { target: 'released' } },
      },
    },
  })

  export declare namespace renewal {
    /** The machine's context. */
    type Context = {
      /** The count of renewals of the hold's lease. */
      renewals: number
    }

    /** An event of a hold. */
    type Event = {
      /** The `fn` of the hold settled, and the holder releases the lock. */
      type: 'hold.end'
    }

    /** A running machine. */
    type Actor = ActorRefFrom<typeof renewal>

    /** A snapshot of the machine. */
    type Snapshot = SnapshotFrom<typeof renewal>
  }
}
