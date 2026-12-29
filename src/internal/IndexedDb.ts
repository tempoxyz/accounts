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
  // The writes in progress of a key that a deletion must wait for.
  let keyWrites = 0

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
        // key that binds them. The owner key of the `local` plugin has no other copy, and its account
        // can hold funds. Every page then keeps its connection: one that closed its own would wait for
        // the deletion, which the others block. The entries tell each page the same.
        connection.onversionchange = () => {
          const request = connection
            .transaction(store)
            .objectStore(store)
            .getAllKeys()
          request.onsuccess = () => {
            // A write that started after this read can still commit, and the deletion would erase it.
            if (keyWrites > 0 || request.result.some(isKey)) return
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
    async setItem(key, value) {
      const held = isKey(key)
      if (held) keyWrites += 1
      try {
        await run('readwrite', (objectStore) => objectStore.put(value, key))
      } finally {
        if (held) keyWrites -= 1
      }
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
  }
}

/** The entry that holds the DPoP key of the `dpop` plugin. */
export const dpopKey = 'tempo-id:dpop'

/** The start of each entry that holds an owner key of the `local` plugin. The app's client ID follows. */
export const ownerKeyPrefix = 'tempo-id:local:'

/** Returns whether the entry `key` holds a key that no new database could replace. */
function isKey(key: IDBValidKey) {
  return key === dpopKey || String(key).startsWith(ownerKeyPrefix)
}

/** The object store that holds every value. */
const store = 'store'
