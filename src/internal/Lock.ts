/**
 * A lock in memory that runs the calls of each name one at a time, for a store in a runtime without
 * Web Locks, such as React Native.
 * @module
 */
import type * as Store from '../Store.js'

/**
 * Returns a lock that runs each call of a name after the earlier calls of that name settle, in the
 * order of the calls. A rejected call releases the lock too. A waiter can retire a hold past its
 * optional lease even if its owner no longer runs. An aborted `options.signal` ends a
 * call's wait, which then rejects with the signal's reason and runs no `fn`. It serves the callers that share the
 * returned function, such as the instances on one store.
 *
 * @example
 * ```ts
 * import { Store } from 'accounts'
 *
 * // `Store.memory` sets its `lock` with `Lock.create`.
 * const store = Store.memory()
 * await store.lock?.('session', async () => 'value')
 * ```
 */
export function create(): NonNullable<Store.Store['lock']> {
  const queues = new Map<string, Set<Turn>>()
  return async function lock(name, fn, options) {
    const signal = options?.signal
    if (signal?.aborted) throw signal.reason

    const queue = queues.get(name) ?? new Set<Turn>()
    queues.set(name, queue)
    const turn: Turn = { lease: options?.lease }
    queue.add(turn)
    if (queue.size === 1) grant(turn)

    try {
      // Reserve the place synchronously, but allow cancellation before the callback starts.
      await Promise.resolve()
      while (true) {
        if (signal?.aborted) throw signal.reason
        // This request might resume after its own grant expired without running its callback.
        if (!queue.has(turn)) return lock(name, fn, options)
        const owner = queue.values().next().value!
        if (owner === turn) {
          grant(turn)
          return await fn()
        }
        // A Worker's time is sampled per request. No waiter arms a timer beyond the full lease.
        const left =
          owner.lease === undefined
            ? undefined
            : Math.min(owner.lease, owner.expiresAt! - performance.now())
        if (left !== undefined && left <= 0) release(owner)
        else await wait(turn, { left, signal })
      }
    } finally {
      release(turn)
    }

    function release(held: Turn) {
      const owner = queue.values().next().value
      if (!queue.delete(held)) return
      const next = queue.values().next().value
      if (!next) queues.delete(name)
      else if (held === owner) {
        grant(next)
        // Each waiter has a relative timer in its own request. Compare durations, not absolute
        // deadlines: a Worker clock can jump between requests without advancing that timer.
        if (
          next.lease !== undefined &&
          (held.lease === undefined || next.lease < held.lease)
        )
          for (const pending of queue) pending.wake?.()
        else next.wake?.()
      }
    }
  }
}

/** A queued or granted call. Only a granted call with a lease has a deadline. */
type Turn = {
  expiresAt?: number
  lease: number | undefined
  wake?: (() => void) | undefined
}

/** Starts the lease at acquisition, not when the call joined the queue. */
function grant(turn: Turn) {
  if (turn.lease !== undefined) turn.expiresAt = performance.now() + turn.lease
}

/** Waits for a grant, a cancellation, or the current owner's deadline in the waiter's request. */
async function wait(turn: Turn, options: wait.Options) {
  const { left, signal } = options
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await new Promise<void>((resolve) => {
      turn.wake = resolve
      if (left !== undefined) timer = setTimeout(resolve, left)
      signal?.addEventListener('abort', resolveWake, { once: true })
    })
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', resolveWake)
    turn.wake = undefined
  }
  function resolveWake() {
    turn.wake?.()
  }
}
declare namespace wait {
  type Options = { left: number | undefined; signal: AbortSignal | undefined }
}
