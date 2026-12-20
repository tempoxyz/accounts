/**
 * A store in a Durable Object's storage, as `Store.durableObject` returns it.
 * @module
 */
import * as Expiry from '../internal/Expiry.js'
import * as Lock from '../internal/Lock.js'
import type * as Store from '../Store.js'

/**
 * Returns a store in a Durable Object's storage, which keeps each value as it is.
 * `DurableObject.sessions` uses it for each session, so an app needs this store only for a Durable
 * Object of its own. An entry with an expiry sets the object's alarm to the earliest expiry, and
 * the object's `alarm` handler calls the returned `alarm`, which deletes the expired entries. A
 * read skips an expired entry before the alarm runs. Workerd has no Web Locks, so the store holds a
 * `lock` and a `connect` in memory: the instances on one store send one refresh, and a sign-out of
 * one empties the session of the others at once. The store sets `local`, since only the object
 * reads its storage, so an instance's `session.refresh` that Tempo ID refuses throws after one
 * request. The store sets `durable`, since the object's storage keeps each value after a restart of
 * the object. A Durable Object's storage refuses a `CryptoKey`, so the store keeps a guest account's
 * key pair as a P256 private key, and the `dpop` plugin its private key as a JWK. Create one store
 * for each object, such as in a field of its class.
 *
 * @example
 * ```ts
 * import { Store } from 'accounts/cloudflare'
 * import { DurableObject } from 'cloudflare:workers'
 *
 * export class Cache extends DurableObject<Env> {
 *   store = Store.durableObject(this.ctx.storage)
 *
 *   // An entry with an expiry sets the alarm that deletes it.
 *   alarm() {
 *     return this.store.alarm()
 *   }
 * }
 * ```
 */
export function create(storage: create.Storage): create.ReturnType {
  // Runs the reads and writes of the alarm one at a time, so no call sets it from a stale read.
  const alarms = Lock.create()
  // Runs the `removeItem`, `setItem`, and `takeItem` calls of each key one at a time.
  const writes = Lock.create()

  // The listeners of each key. A `WeakRef` holds no instance that the app dropped, such as one
  // that the object creates for each request.
  const listeners = new Map<string, Set<WeakRef<(message: unknown) => void>>>()

  /** Delivers each message posted at a key to the other listeners of that key. */
  function connect(key: string, listener: (message: unknown) => void) {
    const set =
      listeners.get(key) ?? new Set<WeakRef<(message: unknown) => void>>()
    listeners.set(key, set)
    // Each connection and each post drops the references of collected listeners.
    for (const ref of set) if (!ref.deref()) set.delete(ref)
    set.add(new WeakRef(listener))
    // The function holds `listener`, so the instance that holds the function keeps its listener.
    return (message: unknown) => {
      for (const ref of set) {
        const peer = ref.deref()
        if (!peer) set.delete(ref)
        else if (peer !== listener) queueMicrotask(() => peer(message))
      }
    }
  }

  return {
    alarm() {
      return alarms('alarm', async () => {
        const expiries = await storage.list<number>({ prefix: expiryPrefix })
        const now = Date.now()
        const expired: string[] = []
        let next: number | undefined
        for (const [name, expiresAt] of expiries) {
          if (expiresAt <= now) {
            expired.push(
              name,
              `${valuePrefix}${name.slice(expiryPrefix.length)}`,
            )
            continue
          }
          if (next === undefined || expiresAt < next) next = expiresAt
        }
        // An alarm can fire more than once, so it deletes only expired entries, and sets the next one.
        await Promise.all(
          Array.from(
            { length: Math.ceil(expired.length / deleteLimit) },
            (_, index) =>
              storage.delete(
                expired.slice(index * deleteLimit, (index + 1) * deleteLimit),
              ),
          ),
        )
        // The next alarm waits for the deletions: if one fails, the alarm throws before it sets a later
        // time, so the runtime retries it, and the retry deletes the expired entries.
        if (next !== undefined) await storage.setAlarm(next)
      })
    },
    // The instances in the object hear each other's saved changes through it. A Worker with a
    // compatibility date before 2025-05-05 has no `WeakRef`, so its instances read sign-outs from
    // the store instead.
    ...(typeof WeakRef === 'function' ? { connect } : {}),
    // The object's storage keeps each value after a restart of the object, so the `dpop` plugin
    // keeps its private key there, and the next start refreshes the session.
    durable: true,
    async getItem(key) {
      const entry = await storage.get<Expiry.Entry<unknown>>(
        `${valuePrefix}${key}`,
      )
      if (!entry || Expiry.expired(entry)) return undefined
      return entry.value
    },
    // Only the object reads its storage, so a refusal of a refresh token is final.
    local: true,
    // The instances in the object order their refreshes and `sid` index writes through it.
    lock: Lock.create(),
    async removeItem(key) {
      await writes(key, () =>
        storage.delete([`${valuePrefix}${key}`, `${expiryPrefix}${key}`]),
      )
    },
    // Of overlapping calls of a key, the `delete` of a call without an expiry never removes the
    // expiry that a later call wrote. Each write runs in the lock of the alarm, so an alarm that
    // listed the key's earlier expiry deletes no value that a write sets while it runs.
    async setItem(key, value, options = {}) {
      const { expiresAt } = options
      const entry = { expiresAt, value } satisfies Expiry.Entry<unknown>

      await writes(key, () =>
        alarms('alarm', async () => {
          if (expiresAt === undefined) {
            // The delete waits for the value. If the storage refuses the value, the earlier value
            // keeps its expiry, so the alarm still deletes it.
            await storage.put(`${valuePrefix}${key}`, entry)
            await storage.delete([`${expiryPrefix}${key}`])
            return
          }

          // One `put` writes the value and its expiry, so the storage commits both or neither. The
          // alarm read runs beside the `put`, and the alarm is set only once the `put` succeeds.
          const put = storage.put({
            [`${expiryPrefix}${key}`]: expiresAt,
            [`${valuePrefix}${key}`]: entry,
          })
          // The `await` below takes `put`, so its rejection reaches the caller.
          put.catch(() => {})
          // The locks wait for `put` to settle, also when the read of the alarm fails or throws.
          const read = (async () => storage.getAlarm())()
          read.catch(() => {})
          await put
          const alarm = await read
          // An earlier alarm stays, since it sets the next alarm when it runs.
          if (alarm === null || expiresAt < alarm)
            await storage.setAlarm(expiresAt)
        }),
      )
    },
    // The object is the only writer of its storage, and `writes` runs the calls of a key one at a
    // time, so of concurrent calls, also of several requests, only one reads the value.
    takeItem(key) {
      return writes(key, async () => {
        const entry = await storage.get<Expiry.Entry<unknown>>(
          `${valuePrefix}${key}`,
        )
        if (!entry) return undefined
        await storage.delete([`${valuePrefix}${key}`, `${expiryPrefix}${key}`])
        if (Expiry.expired(entry)) return undefined
        return entry.value
      })
    },
  }
}

export declare namespace create {
  /**
   * The methods of a Durable Object's `ctx.storage` that the store calls. The store keeps each
   * value under a key that starts with `value:`, and each expiry under a key that starts with
   * `expires:`.
   */
  type Storage = {
    /** Deletes the values at `keys`. */
    delete: (keys: string[]) => Promise<unknown>
    /** Reads the value at `key`. */
    get: <value>(key: string) => Promise<value | undefined>
    /** Returns the alarm's time, in milliseconds, or `null`. */
    getAlarm: () => Promise<number | null>
    /** Lists the values whose keys start with `options.prefix`. */
    list: <value>(options: { prefix: string }) => Promise<Map<string, value>>
    /** Writes `value` at `key`, or each value of `entries` at its key in one atomic write. */
    put: {
      (key: string, value: unknown): Promise<void>
      (entries: Record<string, unknown>): Promise<void>
    }
    /** Sets the alarm, in milliseconds. */
    setAlarm: (scheduledTime: number) => Promise<void>
  }

  /** A {@link Store.Store} with `alarm` and `takeItem`. */
  type ReturnType = Store.Store & {
    /**
     * Deletes the expired entries, and sets the alarm for the earliest expiry left. One call to the
     * storage deletes up to 64 expired entries. An alarm can fire more than once, so a second call
     * deletes nothing new.
     */
    alarm: () => Promise<void>
    /** Reads the value at `key` and deletes it in one step. Of concurrent calls, one receives it. */
    takeItem: (key: string) => Promise<unknown>
  }
}

/** The most keys that one `delete` of a Durable Object's storage takes. */
const deleteLimit = 128

/**
 * The key prefixes of each entry's expiry and value in a Durable Object's storage. Every key of the
 * store takes one, so a caller's key never names an expiry.
 */
const expiryPrefix = 'expires:'
const valuePrefix = 'value:'
