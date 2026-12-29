/**
 * The default `store` in a browser. IndexedDB keeps a non-extractable `CryptoKey` as it is.
 * @module
 */
/* istanbul ignore file -- IndexedDB exists only in a browser. */
import type { Store } from '../Store.js'

/** Opens a store in the page's IndexedDB. */
export function create(): create.ReturnType {
  // The browser can close the connection, such as when it deletes the site's data, and a closed
  // connection refuses every transaction. A closed or failed connection opens again at the next
  // request.
  let database: Promise<IDBDatabase> | undefined

  /** Returns the open connection, or opens one. */
  function open() {
    if (database) return database
    const opened = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('tempo-id')
      request.onupgradeneeded = () => request.result.createObjectStore(store)
      request.onsuccess = () => {
        request.result.onclose = () => {
          if (database === opened) database = undefined
        }
        resolve(request.result)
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

/** The object store that holds every value. */
const store = 'store'
