/**
 * A lock in memory that runs the calls of each name one at a time, for a store in a runtime without
 * Web Locks, such as React Native.
 * @module
 */
import type * as Store from '../Store.js'
import * as Clock from './Clock.js'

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
export function create(
  queues = new Map<string, Queue>(),
): NonNullable<Store.Store['lock']> {
  const expiring = new Map<string, Queue>()
  let cursor: MapIterator<[string, Queue]> | undefined
  let scheduled: { at: number } | undefined

  function schedule(delay: number) {
    const ticket = { at: performance.now() + delay }
    scheduled = ticket
    Clock.unref.setTimeout(() => {
      if (scheduled === ticket) sweep()
    }, delay)
  }

  // Reclaim idle names in batches. Contended names recover in their waiters' requests.
  function sweep() {
    scheduled = undefined
    const now = performance.now()
    cursor ??= expiring.entries()
    for (let i = 0; i < 64; i++) {
      const entry = cursor.next()
      if (entry.done) {
        cursor = undefined
        break
      }
      const [name, queue] = entry.value
      const owner = queue.head!
      if (owner.next || owner.expiresAt! > now) continue
      queue.head = queue.tail = undefined
      expiring.delete(name)
      queues.delete(name)
    }
    if (expiring.size) schedule(cursor ? 1 : 1000)
    else cursor = undefined
  }

  return async function lock(name, fn, options) {
    const signal = options?.signal
    if (signal?.aborted) throw signal.reason

    // A Worker may drop the scheduled timer with its request. Any name can resume its sweep.
    if (scheduled && performance.now() >= scheduled.at) sweep()
    const queue: Queue = queues.get(name) ?? {
      longest: 0,
      waiters: new Set<Turn>(),
    }
    queues.set(name, queue)
    const turn: Turn = { lease: options?.lease }
    turn.previous = queue.tail
    if (queue.tail) queue.tail.next = turn
    else queue.head = turn
    queue.tail = turn
    if (queue.head === turn) grantOwner(turn)

    try {
      // Reserve the place synchronously, but allow cancellation before the callback starts.
      await Promise.resolve()
      while (true) {
        if (signal?.aborted) throw signal.reason
        // This request might resume after its own grant expired without running its callback.
        if (!turn.previous && queue.head !== turn)
          return lock(name, fn, options)
        const owner = queue.head!
        if (owner === turn) {
          turn.claimed = true
          grantOwner(turn)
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
          queue.longest = Math.max(queue.longest, duration ?? Infinity)
          queue.waiters.add(turn)
          const waiting = wait(turn, { left, signal })
          try {
            await waiting.promise
          } finally {
            queue.waiters.delete(turn)
            waiting.dispose()
          }
        }
      }
    } finally {
      release(turn)
    }

    function grantOwner(owner: Turn) {
      const duration = lease(owner)
      if (duration !== undefined) owner.expiresAt = performance.now() + duration
      if (Number.isFinite(owner.expiresAt)) {
        expiring.set(name, queue)
        if (!scheduled) schedule(1000)
      } else expiring.delete(name)
    }

    function release(held: Turn) {
      const owner = queue.head
      if (held.previous) held.previous.next = held.next
      else if (held === owner) queue.head = held.next
      else return
      if (held.next) held.next.previous = held.previous
      else queue.tail = held.previous
      held.previous = held.next = undefined
      queue.waiters.delete(held)
      const next = queue.head
      if (!next) {
        queues.delete(name)
        expiring.delete(name)
      } else if (held === owner) {
        grantOwner(next)
        queue.waiters.delete(next)
        next.wake?.()
        if (next.lease === undefined || lease(next)! >= queue.longest) return
        if (next.lease < queue.longest) wakeFollowers()
        else {
          // A live successor claims its turn in the microtask scheduled by wake(). If it
          // did not resume, let the followers observe the shorter handoff deadline.
          queueMicrotask(() => {
            if (!next.claimed && queue.head === next) wakeFollowers()
          })
        }

        function wakeFollowers() {
          // Only a request that resumes and waits again needs another notification.
          queue.longest = 0
          for (const pending of queue.waiters) pending.wake?.()
          queue.waiters.clear()
        }
      }
    }
  }
}

/** The FIFO and the requests still waiting for a deadline change. */
type Queue = {
  head?: Turn | undefined
  /** Upper bound on the lease durations observed since the last notification. */
  longest: number
  tail?: Turn | undefined
  waiters: Set<Turn>
}

/** A queued or granted call. Only a granted call with a lease has a deadline. */
type Turn = {
  claimed?: true
  expiresAt?: number
  lease: number | undefined
  next?: Turn | undefined
  previous?: Turn | undefined
  wake?: (() => void) | undefined
}

/** A leased turn gets a short handoff window until its own request starts the callback. */
function lease(turn: Turn) {
  if (turn.claimed || turn.lease === undefined) return turn.lease
  return Math.min(turn.lease, 50)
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
