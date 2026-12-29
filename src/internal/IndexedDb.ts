/**
 * The default `store` in a browser. IndexedDB keeps a non-extractable `CryptoKey` as it is.
 * @module
 */
/* istanbul ignore file -- IndexedDB exists only in a browser. */
import type { Store } from '../Store.js'

/** Opens a store in the page's IndexedDB. */
export function create(): create.ReturnType {
  // The browser can close the connection, such as when it deletes the site's data, and a closed
  // connection refuses every transaction. The store also closes it for another page that deletes the
  // database. A closed or failed connection opens again at the next request.
  let database: Promise<IDBDatabase> | undefined

  /** Returns the open connection, or opens one. */
  function open() {
    if (database) return database
    const opened = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('tempo-id')
      request.onupgradeneeded = () => request.result.createObjectStore(store)
      request.onsuccess = () => {
        const connection = request.result
        const release = () => {
          if (database === opened) database = undefined
        }
        connection.onclose = release
        // A deletion waits until every connection closes, and each later `open`, such as a new
        // tab's, waits for the deletion. The transactions that started still complete. An open page
        // can hold the stored DPoP key, and a new database would keep its next tokens without the
        // key that binds them. The owner key of the `local` plugin and the key pair of a guest account
        // have no other copy, and the account of each can hold funds. Every page then keeps its
        // connection: one that closed its own would wait for the deletion, which the others block. So
        // every page takes the decision that the first one records. The browser runs readwrite
        // transactions of one store one at a time, also those of other tabs, so a key write lands
        // before the decision, which then keeps it, or after it.
        connection.onversionchange = () => {
          let keep = true
          const transaction = connection.transaction(store, 'readwrite')
          const objectStore = transaction.objectStore(store)
          const recorded = objectStore.get(deletionKey)
          const keys = objectStore.getAllKeys()
          const values = objectStore.getAll()
          values.onsuccess = () => {
            const decision = current(recorded.result)
            keep =
              decision?.keep ??
              keys.result.some((key, index) => isKey(key, values.result[index]))
            if (!decision)
              objectStore.put(
                { at: Date.now(), keep } satisfies Decision,
                deletionKey,
              )
          }
          // A failed decision keeps the connection, as every page did before a decision existed.
          transaction.oncomplete = () => {
            if (keep) return
            release()
            connection.close()
          }
        }
        resolve(connection)
      }
      request.onerror = () => reject(request.error)
    })
    database = opened
    opened.catch(() => {
      if (database === opened) database = undefined
    })
    return opened
  }

  /**
   * Runs one request against the store, and resolves with its result once its transaction commits.
   * A request's success precedes the commit, which can still abort, such as on a full quota.
   */
  async function run<value>(
    mode: IDBTransactionMode,
    fn: (objectStore: IDBObjectStore) => IDBRequest<value>,
  ) {
    const transaction = await (async () => {
      const opened = open()
      try {
        return (await opened).transaction(store, mode)
      } catch (error) {
        // A connection that the browser closes refuses transactions before its `close` event, such
        // as for a write that the abort of an earlier one starts. The refused request never ran.
        if (
          !(error instanceof DOMException) ||
          error.name !== 'InvalidStateError'
        )
          throw error
        if (database === opened) database = undefined
        return (await open()).transaction(store, mode)
      }
    })()
    return new Promise<value>((resolve, reject) => {
      const request = fn(transaction.objectStore(store))
      transaction.oncomplete = () => resolve(request.result)
      transaction.onabort = () => reject(transaction.error ?? request.error)
      transaction.onerror = () => reject(transaction.error ?? request.error)
    })
  }

  return {
    getItem: (key) => run('readonly', (objectStore) => objectStore.get(key)),
    async removeIf(key, fn) {
      // The delete runs in the transaction of the read. The browser runs readwrite transactions
      // whose scopes overlap one at a time, also those of other tabs, so no write lands between.
      await run('readwrite', (objectStore) => {
        const request = objectStore.get(key)
        request.onsuccess = () => {
          if (fn(request.result)) objectStore.delete(key)
        }
        return request
      })
    },
    async removeItem(key) {
      await run('readwrite', (objectStore) => objectStore.delete(key))
    },
    async setExpiring(key, options) {
      const { expiresAt, prefix } = options
      await run('readwrite', (objectStore) => {
        const now = Date.now()
        const sweep = objectStore.openCursor(
          IDBKeyRange.bound(prefix, `${prefix}\uffff`),
        )
        sweep.onsuccess = () => {
          const cursor = sweep.result
          if (!cursor) return
          // An entry of an earlier version holds no expiry, and its writer can still wait on it.
          if (typeof cursor.value !== 'number') cursor.update(expiresAt)
          else if (cursor.value <= now) cursor.delete()
          cursor.continue()
        }
        return objectStore.put(expiresAt, key)
      })
    },
    async setItem(key, value) {
      if (!isKey(key, value)) {
        await run('readwrite', (objectStore) => objectStore.put(value, key))
        return
      }
      // The write reads the decision of a deletion in its own transaction. After a decision to
      // let the deletion through, the database ends, so the key goes to the next one.
      let written = false
      await run('readwrite', (objectStore) => {
        const request = objectStore.get(deletionKey)
        request.onsuccess = () => {
          if (current(request.result)?.keep === false) return
          objectStore.put(value, key)
          written = true
        }
        return request
      })
      if (written) return
      // The next connection opens once the deletion completes, so it holds a new database.
      const closing = database
      database = undefined
      await closing?.then((connection) => connection.close()).catch(() => {})
      await run('readwrite', (objectStore) => objectStore.put(value, key))
    },
  }
}

export declare namespace create {
  type ReturnType = Store & {
    /**
     * Reads the value at `key`, and deletes it in the same transaction when `fn` returns `true`,
     * so a write of another tab lands before the read or after the deletion.
     */
    removeIf: (key: string, fn: (value: unknown) => boolean) => Promise<void>
    /**
     * Writes `options.expiresAt` at `key`, and deletes each entry under `options.prefix` whose expiry
     * passed, in one transaction. An entry under the prefix without an expiry takes `expiresAt`.
     */
    setExpiring: (
      key: string,
      options: {
        /** When a later write under the prefix deletes the entry, in milliseconds. */
        expiresAt: number
        /** The start of the key of each entry that the write sweeps, which starts `key` too. */
        prefix: string
      },
    ) => Promise<void>
  }
}

/** The entry that holds the DPoP key of the `dpop` plugin. */
export const dpopKey = 'tempo-id:dpop'

/** The start of each entry that holds an owner key of the `local` plugin. The app's client ID follows. */
export const ownerKeyPrefix = 'tempo-id:local:'

/** The start of each entry that holds the key pair of a guest account. The deployment and the app follow. */
export const guestKeyPrefix = 'tempo-id:guest:'

/** The decision of the pages on a deletion of the database, which the first page records. */
type Decision = {
  /** When the page recorded it, in milliseconds since the epoch. */
  at: number
  /** Whether every page keeps its connection, which holds the deletion off. */
  keep: boolean
}

/** The entry that holds the decision of the pages on a deletion of the database. */
const deletionKey = 'tempo-id:deletion'

/**
 * The milliseconds that a recorded decision applies. Every page receives the deletion's event at
 * once, so only a decision whose deletion never ran, such as before a crash, is older.
 */
const decisionLifetime = 60_000

/** Returns the decision that `value` holds, or `undefined` without a current one. */
function current(value: unknown): Decision | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { at, keep } = value as Partial<Decision>
  if (typeof at !== 'number' || typeof keep !== 'boolean') return undefined
  if (Date.now() - at > decisionLifetime) return undefined
  return { at, keep }
}

/**
 * Returns whether the entry `key` holds a key that no new database could replace: the DPoP key, the
 * key pair of a guest account, or an owner key, but not the mark of a removed owner key.
 */
function isKey(key: IDBValidKey, value: unknown) {
  if (key === dpopKey) return true
  // The count of a guest account's sessions stays under the prefix after its key pair goes.
  if (String(key).startsWith(guestKeyPrefix))
    return !String(key).endsWith(':revision')
  if (!String(key).startsWith(ownerKeyPrefix)) return false
  return !(typeof value === 'object' && value !== null && 'removed' in value)
}

/** The object store that holds every value. */
const store = 'store'
