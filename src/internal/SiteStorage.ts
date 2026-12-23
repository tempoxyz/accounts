/**
 * Tells whether the browser denies the page its storage, and returns the page's Web Locks, which
 * the browser denies with it.
 * @module
 */
/* istanbul ignore file -- Only a browser denies storage. */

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

/**
 * Returns the runtime's Web Locks. Returns `undefined` in a runtime without them, such as React
 * Native, and where the browser denies the page storage, since each request would reject.
 */
export function locks(): LockManager | undefined {
  const { locks } = (globalThis.navigator ?? {}) as { locks?: LockManager }
  return locks && !denied() ? locks : undefined
}
