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
          turn.claimed = true
          grant(turn)
          return await fn()
        }
        // A Worker's time is sampled per request. No waiter arms a timer beyond the full lease.
        const duration = lease(owner)
        const left =
          duration === undefined
            ? undefined
            : Math.min(duration, owner.expiresAt! - performance.now())
        if (left !== undefined && left <= 0) release(owner)
        else {
          const waiting = wait(turn, { left, signal })
          try {
            await waiting.promise
          } finally {
            waiting.dispose()
          }
        }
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
        next.wake?.()
        if (next.lease === undefined) return
        if (held.lease === undefined || next.lease < held.lease) wakeFollowers()
        else {
          // A live successor claims its turn in the microtask scheduled by wake(). If it
          // did not resume, let the followers observe the shorter handoff deadline.
          queueMicrotask(() => {
            if (!next.claimed && queue.values().next().value === next)
              wakeFollowers()
          })
        }

        function wakeFollowers() {
          for (const pending of queue) if (pending !== next) pending.wake?.()
        }
      }
    }
  }
}

/** A queued or granted call. Only a granted call with a lease has a deadline. */
type Turn = {
  claimed?: true
  expiresAt?: number
  lease: number | undefined
  wake?: (() => void) | undefined
}

/** A leased turn gets a short handoff window until its own request starts the callback. */
function lease(turn: Turn) {
  if (turn.claimed || turn.lease === undefined) return turn.lease
  return Math.min(turn.lease, 50)
}

/** Sets the deadline of the current handoff or callback. */
function grant(turn: Turn) {
  const duration = lease(turn)
  if (duration !== undefined) turn.expiresAt = performance.now() + duration
}

/** Waits for a grant, a cancellation, or the current owner's deadline in the waiter's request. */
function wait(turn: Turn, options: wait.Options) {
  const { left, signal } = options
  const promise = new Promise<void>((resolve) => {
    turn.wake = resolve
  })
  const wake = () => turn.wake?.()
  const timer = left === undefined ? undefined : setTimeout(wake, left)
  signal?.addEventListener('abort', wake, { once: true })
  return {
    dispose() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', wake)
      turn.wake = undefined
    },
    promise,
  }
}
declare namespace wait {
  type Options = { left: number | undefined; signal: AbortSignal | undefined }
}
