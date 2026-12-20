/**
 * The messages in memory between the instances on one store, for a store in a runtime without a
 * page's `BroadcastChannel`, such as React Native or Node.
 * @module
 */
import type * as Store from '../Store.js'

/**
 * Returns a store's `connect`, which delivers each message at a key to the other listeners of that
 * key, each in a later microtask. It serves the callers that share the returned function, such as
 * the instances on one store. A `WeakRef` holds each listener, so the function holds no instance
 * that the app dropped, such as one that a server creates for each request.
 *
 * @example
 * ```ts
 * import { Store } from 'accounts'
 *
 * // `Store.memory` sets its `connect` with `Broadcast.create`.
 * const store = Store.memory()
 * const post = store.connect?.('session', (message) => console.log(message))
 * ```
 */
export function create(): NonNullable<Store.Store['connect']> {
  const listeners = new Map<string, Set<WeakRef<(message: unknown) => void>>>()
  return (key, listener) => {
    const set =
      listeners.get(key) ?? new Set<WeakRef<(message: unknown) => void>>()
    listeners.set(key, set)
    // Each connection and each post drops the references of collected listeners, so the set
    // holds about as many references as live instances, also where no instance posts.
    for (const ref of set) if (!ref.deref()) set.delete(ref)
    // A listener runs in the async context of its connection, not of the post. So a client that
    // picks its database from an `AsyncLocalStorage`, such as one per tenant, reads the listener's
    // own database.
    const run = snapshot()
    const bound = run ? (message: unknown) => run(listener, message) : listener
    set.add(new WeakRef(bound))
    // The function holds `bound`, so the instance that holds the function keeps its listener.
    return (message) => {
      for (const ref of set) {
        const peer = ref.deref()
        if (!peer) set.delete(ref)
        // A page's channel delivers to every tab but the sender, in a later task.
        else if (peer !== bound) queueMicrotask(() => peer(message))
      }
    }
  }
}

/**
 * Returns a function that runs a callback in the current async context of Node's
 * `AsyncLocalStorage`, or `undefined` in a runtime without it, such as a browser.
 */
function snapshot() {
  const process = Reflect.get(globalThis, 'process') as
    | Partial<Pick<NodeJS.Process, 'getBuiltinModule'>>
    | undefined
  return process
    ?.getBuiltinModule?.('node:async_hooks')
    ?.AsyncLocalStorage?.snapshot()
}
