/**
 * Resolves where an instance keeps state across page loads.
 * @module
 */
/* istanbul ignore file -- IndexedDB exists only in a browser. */
import type { Store } from '../Store.js'
import * as IndexedDb from './IndexedDb.js'

/** The default store, opened on first use. */
let indexedDb: IndexedDb.create.ReturnType | undefined

/**
 * Returns whether an instance with `store` keeps no session: outside a browser without `store`,
 * such as a backend's instance, which serves many users.
 */
export function none(store: Store | undefined) {
  return store === undefined && typeof indexedDB === 'undefined'
}

/**
 * Returns whether the instances on `store` receive each other's sign-ins and sign-outs as messages:
 * the tabs of a browser, and the instances on a `local` store with `connect`. Other instances, such
 * as a server's processes on one database, read the store again instead.
 */
export function messaged(store: Store | undefined) {
  if (typeof document !== 'undefined')
    return typeof BroadcastChannel !== 'undefined'
  return store?.local === true && store.connect !== undefined
}

/**
 * Returns `store`, or else IndexedDB in a browser. Returns `undefined` outside a browser without
 * `store`.
 */
export function get(store: Store | undefined) {
  if (store) return store
  return indexedDbOf(store)
}

/**
 * Returns IndexedDB, the default store in a browser, when an instance with `store` uses it, so a
 * caller can delete a value in the transaction of its read.
 */
export function indexedDbOf(store: Store | undefined) {
  if (store) return undefined
  if (typeof indexedDB === 'undefined') return undefined
  return (indexedDb ??= IndexedDb.create())
}
