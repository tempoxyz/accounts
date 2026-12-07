/**
 * The DPoP keys that last as long as their process: the keys that the `dpop` plugin creates
 * outside a browser without a store, or for a shared store, which keeps no private key.
 * `Accounts.create` refuses one beside a store that keeps the session across runs, such as
 * `Store.file`, whose next run could not refresh the tokens that the key bound.
 * @module
 */

/** The DPoP keys that no store keeps. */
const keys = new WeakSet<object>()

/** Marks `dpop` as a DPoP key that lasts as long as its process. */
export function add(dpop: object) {
  keys.add(dpop)
}

/** Returns whether `dpop` is a DPoP key that lasts as long as its process. */
export function has(dpop: object | undefined): boolean {
  return dpop !== undefined && keys.has(dpop)
}
