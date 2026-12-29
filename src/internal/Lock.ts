/**
 * A lock in memory that runs the calls of each name one at a time, for a store in a runtime without
 * Web Locks, such as React Native.
 * @module
 */
import {
  type ActorRefFrom,
  assertEvent,
  assign,
  createActor,
  setup,
  type SnapshotFrom,
} from 'xstate'

import type * as Store from '../Store.js'
import * as Clock from './Clock.js'

/**
 * Returns a lock that runs each call of a name after the earlier calls of that name settle, in the
 * order of the calls. A rejected call releases the lock too. A waiter can retire a hold past its
 * optional lease even if its owner no longer runs. `fn` receives no `check`, and a `renew` that
 * restarts the lease of its call at the given milliseconds, and returns whether the call still holds
 * the lock. An aborted `options.signal` ends a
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
export function create(queues = new Map<string, Queue>()): create.ReturnType {
  const expiring = new Set<Queue>()
  let pass: Generator<Queue> | undefined
  let scheduled: { at: number } | undefined

  function schedule(delay: number) {
    const ticket = { at: performance.now() + delay }
    scheduled = ticket
    Clock.unref.setTimeout(() => {
      if (scheduled === ticket) sweep()
    }, delay)
  }

  function sweep() {
    const now = performance.now()
    pass ??= sweepPass(expiring)
    for (let i = 0; i < 64; i++) {
      const entry = pass.next()
      if (entry.done) {
        pass = undefined
        break
      }
      const queue = entry.value
      release(queue, queue.head!, { at: now, type: 'lease.checked' })
    }
    if (expiring.size) schedule(pass ? 1 : 1000)
    else pass = scheduled = undefined
  }

  function grantOwner(queue: Queue, owner: Turn) {
    owner.lease?.send({ at: performance.now(), type: 'turn.granted' })
    if (owner.lease) {
      expiring.add(queue)
      if (!scheduled) schedule(1000)
    } else expiring.delete(queue)
  }

  function release(queue: Queue, held: Turn, event: machines.lease.Event) {
    if (held.lease) {
      if (held.lease.getSnapshot().status === 'done') return
      held.lease.send(event)
      if (held.lease.getSnapshot().status !== 'done') return
    }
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
      queues.delete(queue.name)
      expiring.delete(queue)
    } else if (held === owner) {
      grantOwner(queue, next)
      queue.waiters.delete(next)
      next.wake?.()
      const state = next.lease?.getSnapshot()
      if (!state || machines.duration(state) >= queue.longest) return
      if (state.context.lease < queue.longest) wakeWaiters(queue)
      else {
        // A live successor claims its turn in the microtask scheduled by wake(). If it
        // did not resume, let the followers observe the shorter handoff deadline.
        queueMicrotask(() => {
          if (next.lease?.getSnapshot().matches('granted')) wakeWaiters(queue)
        })
      }
    }
  }

  function wakeWaiters(queue: Queue) {
    // Only a request that resumes and waits again needs another notification.
    queue.longest = 0
    for (const pending of queue.waiters) pending.wake?.()
    queue.waiters.clear()
  }

  return async function lock(name, fn, options) {
    const signal = options?.signal
    if (signal?.aborted) throw signal.reason

    // A Worker may drop the scheduled timer with its request. Any name can resume its sweep.
    if (scheduled && performance.now() >= scheduled.at) sweep()
    const queue: Queue = queues.get(name) ?? {
      longest: 0,
      name,
      waiters: new Set<Turn>(),
    }
    queues.set(name, queue)
    const lease = options?.lease
    const turn: Turn = {
      lease:
        lease !== undefined && Number.isFinite(lease)
          ? createActor(machines.lease, { input: lease }).start()
          : undefined,
      previous: queue.tail,
    }
    if (queue.tail) queue.tail.next = turn
    else queue.head = turn
    queue.tail = turn
    if (queue.head === turn) grantOwner(queue, turn)

    try {
      // Reserve the place synchronously, but allow cancellation before the callback starts.
      await Promise.resolve()
      while (true) {
        if (signal?.aborted) throw signal.reason
        // This request might resume after its own grant expired without running its callback.
        if (turn.lease?.getSnapshot().status === 'done')
          return lock(name, fn, options)
        const owner = queue.head!
        if (owner === turn) {
          turn.lease?.send({ at: performance.now(), type: 'turn.claimed' })
          // A lock in memory has no holder in another process, so it passes no `check`.
          return await fn(undefined, (lease) => {
            const at = performance.now()
            turn.lease?.send({ at, lease, type: 'lease.renewed' })
            // A lease that ended hands the lock to the next call at once, and no later renewal
            // restores it.
            if (lease <= 0) release(queue, turn, { at, type: 'lease.checked' })
            // Each waiter armed its timer for at most `queue.longest`, so a shorter lease wakes
            // every waiter, and none depends on another to observe the earlier deadline.
            if (
              turn.lease?.getSnapshot().matches('owned') &&
              lease < queue.longest
            )
              wakeWaiters(queue)
            // A release takes the call off the head of the queue, also for a call without a lease.
            return queue.head === turn
          })
        }
        // A Worker's time is sampled per request. No waiter arms a timer beyond the full lease.
        const state = owner.lease?.getSnapshot()
        const now = performance.now()
        const duration = state && machines.duration(state)
        const left = state && Math.min(duration!, state.context.expiresAt - now)
        if (left !== undefined && left <= 0)
          release(queue, owner, { at: now, type: 'lease.checked' })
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
      release(queue, turn, { type: 'call.ended' })
    }
  }
}

export declare namespace create {
  type ReturnType = <result>(
    name: string,
    /**
     * Runs once the call holds the lock. `renew(lease)` restarts the lease of the call at `lease`
     * milliseconds, such as when the holder confirms a lock of its own. A `lease` of 0 or less
     * ends the hold at once, and the next call runs. After the lease ended, `renew` does nothing.
     * It returns whether the call still holds the lock.
     */
    fn: (
      check: undefined,
      renew: (lease: number) => boolean,
    ) => Promise<result>,
    options?: Store.lock.Options,
  ) => Promise<result>
}

/**
 * Walks at most the initial number of names without copying the index. New names can extend a
 * native Set iterator forever, preventing the next pass from revisiting an earlier owner.
 */
export function* sweepPass<T>(entries: ReadonlySet<T>) {
  let remaining = entries.size
  for (const entry of entries) {
    if (!remaining) return
    remaining--
    yield entry
  }
}

/** The FIFO and the requests still waiting for a deadline change. */
type Queue = {
  head?: Turn | undefined
  /** Upper bound on the lease durations observed since the last notification. */
  longest: number
  name: string
  tail?: Turn | undefined
  waiters: Set<Turn>
}

/** A queued or granted call. Only a granted call with a lease has a deadline. */
type Turn = {
  lease: machines.lease.Actor | undefined
  next?: Turn | undefined
  previous?: Turn | undefined
  wake?: (() => void) | undefined
}

/**
 * Returns whether the code runs in workerd, whose requests each end with their own work, so a
 * request can disappear while it holds a lock in memory.
 *
 * @example
 * ```ts
 * const signal = Lock.workerd() ? AbortSignal.timeout(40_000) : undefined
 * ```
 */
export function workerd(): boolean {
  return typeof Reflect.get(globalThis, 'WebSocketPair') === 'function'
}

/** Waits for a grant, a cancellation, or the current owner's deadline in the waiter's request. */
function wait(turn: Turn, options: wait.Options) {
  const { left, signal } = options
  const promise = new Promise<void>((resolve) => {
    turn.wake = resolve
  })
  const wake = () => turn.wake?.()
  // Workerd ends a request that waits only on another request's promise. Give the waiter a
  // timer of its own without imposing a deadline on an owner that has no lease.
  const delay = left ?? (workerd() ? 30_000 : undefined)
  const timer = delay === undefined ? undefined : setTimeout(wake, delay)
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

/** The lifecycle of a call with a finite lease. */
export namespace machines {
  const handoff = 50

  /** A grant reserves a short window for the waiting request to claim its full lease. */
  export const lease = setup({
    actions: {
      claim: assign((args) => {
        assertEvent(args.event, 'turn.claimed')
        return { expiresAt: args.event.at + args.context.lease }
      }),
      grant: assign((args) => {
        assertEvent(args.event, 'turn.granted')
        return {
          expiresAt: args.event.at + Math.min(handoff, args.context.lease),
        }
      }),
      renew: assign((args) => {
        assertEvent(args.event, 'lease.renewed')
        return {
          expiresAt: args.event.at + args.event.lease,
          lease: args.event.lease,
        }
      }),
    },
    guards: {
      expired: (args) => {
        assertEvent(args.event, 'lease.checked')
        return (
          args.context.lease <= 0 || args.event.at >= args.context.expiresAt
        )
      },
    },
    types: {
      context: {} as lease.Context,
      events: {} as lease.Event,
      input: {} as number,
    },
  }).createMachine({
    context: (args) => ({ expiresAt: Infinity, lease: args.input }),
    initial: 'queued',
    on: { 'call.ended': '.retired' },
    states: {
      granted: {
        on: {
          'lease.checked': { guard: 'expired', target: 'retired' },
          'turn.claimed': { actions: 'claim', target: 'owned' },
        },
      },
      owned: {
        on: {
          'lease.checked': { guard: 'expired', target: 'retired' },
          'lease.renewed': { actions: 'renew' },
        },
      },
      queued: {
        on: { 'turn.granted': { actions: 'grant', target: 'granted' } },
      },
      retired: { type: 'final' },
    },
  })

  /** Types of the leased turn. */
  export declare namespace lease {
    /** The actor of one finite turn. */
    type Actor = ActorRefFrom<typeof lease>
    /** The deadline the runner observes in its own request. */
    type Context = {
      /** The instant the current grant or ownership expires. */
      expiresAt: number
      /** The full duration from the claim, or from the last renewal. */
      lease: number
    }
    /** The input from the request that runs, cancels, or checks a call. */
    type Event =
      | { type: 'call.ended' }
      | { at: number; type: 'lease.checked' }
      | { at: number; lease: number; type: 'lease.renewed' }
      | { at: number; type: 'turn.claimed' }
      | { at: number; type: 'turn.granted' }
    /** The state of one call. */
    type Snapshot = SnapshotFrom<typeof lease>
  }

  /** The longest a waiter needs to wait in its own request. */
  export function duration(snapshot: lease.Snapshot) {
    if (snapshot.matches('granted'))
      return Math.min(handoff, snapshot.context.lease)
    return snapshot.context.lease
  }
}
