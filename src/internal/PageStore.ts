/**
 * Tells whether a store keeps its values only in the browser page, which a page load empties.
 * @module
 */
/* istanbul ignore file -- Only a browser page holds such a store. */
import type { Store } from '../Store.js'

/**
 * Returns whether `store` keeps its values only in the browser page: `Store.memory`, which the
 * instance also uses where the browser denies the page storage. Returns `false` outside a page, such
 * as in Node, where the process holds the store for its lifetime.
 */
export function is(store: Store | undefined): boolean {
  return store?.local === true && typeof document !== 'undefined'
}
