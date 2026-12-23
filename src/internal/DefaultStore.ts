/**
 * Resolves where an instance keeps state across page loads.
 * @module
 */
/* istanbul ignore file -- IndexedDB exists only in a browser. */
import type { Store } from '../Store.js'
import * as Memory from '../stores/Memory.js'
import * as IndexedDb from './IndexedDb.js'
import * as SiteStorage from './SiteStorage.js'

/** The default store, opened on first use. */
let indexedDb: IndexedDb.create.ReturnType | undefined

/** The store of a page whose browser denies storage, created on first use. */
let memory: Store | undefined

/**
 * Returns the store in memory that takes the place of IndexedDB where the browser denies the page
 * storage, which every instance of the page shares. Returns `undefined` elsewhere.
 */
export function fallback() {
  if (!SiteStorage.denied()) return undefined
  return (memory ??= Memory.create())
}

/**
 * Returns whether an instance with `store` keeps no session: outside a browser without `store`,
 * such as a backend's instance, which serves many users.
 */
export function none(store: Store | undefined) {
  return store === undefined && typeof indexedDB === 'undefined'
}

/**
 * Returns `store`, or else IndexedDB in a browser, or the store in memory where the browser denies
 * IndexedDB. Returns `undefined` outside a browser without `store`.
 */
export function get(store: Store | undefined) {
  return store ?? fallback() ?? indexedDbOf(store)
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
