/**
 * Tells whether the browser denies the page its storage. Returns the store that an instance uses
 * there, and the page's Web Locks, which the browser denies with the storage.
 * @module
 */
/* istanbul ignore file -- Only a browser denies storage. */
import type { Store } from '../Store.js'
import * as Memory from '../stores/Memory.js'

/** Marks a store that {@link create} returned. */
const fallback = Symbol('siteStorage.fallback')

/**
 * Returns a store in memory for an instance without `store` where the browser denies the page
 * storage. Returns `undefined` elsewhere. The app chose no store that a page load empties, so
 * {@link replaces} tells it from the app's own `Store.memory()`.
 */
export function create(): Store | undefined {
  if (!denied()) return undefined
  return Object.assign(Memory.create(), { [fallback]: true })
}

/**
 * Returns whether the browser denies the page storage, such as for a user who blocks the site's
 * data, or in a sandboxed iframe with an opaque origin. IndexedDB and Web Locks then reject each
 * request, and only the getter of `sessionStorage` tells so at once. Returns `false` outside a
 * browser, and in a worker, which has no `sessionStorage`.
 */
export function denied() {
  if (typeof indexedDB === 'undefined') return false
  try {
    void globalThis.sessionStorage
    return false
  } catch {
    return true
  }
}

/** Returns whether `store` replaces the default store of an instance, as {@link create} returns it. */
export function replaces(store: Store | undefined) {
  return store !== undefined && fallback in store
}

/**
 * Returns the runtime's Web Locks. Returns `undefined` in a runtime without them, such as React
 * Native, and where the browser denies the page storage, since each request would reject.
 */
export function locks(): LockManager | undefined {
  const { locks } = (globalThis.navigator ?? {}) as { locks?: LockManager }
  return locks && !denied() ? locks : undefined
}
