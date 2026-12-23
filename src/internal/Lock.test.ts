/**
 * Tests the order of the calls of the lock in memory, and the end of a wait at an aborted signal.
 * @module
 */
import * as AsyncHooks from 'node:async_hooks'
import { describe, expect, test } from 'vite-plus/test'
import { createActor } from 'xstate'
import { getShortestPaths } from 'xstate/graph'

import * as Lock from './Lock.js'

describe('create', () => {
  test('ends a wait at an aborted signal, runs no fn for it, and runs the later calls', async () => {
    const lock = Lock.create()
    const calls: string[] = []
    let release = () => {}
    const first = lock('key', async () => {
      calls.push('first')
      await new Promise<void>((resolve) => (release = resolve))
      return 'first'
    })
    const controller = new AbortController()
    const second = lock(
      'key',
      () => {
        calls.push('second')
        return Promise.resolve('second')
      },
      { signal: controller.signal },
    )
    const third = lock('key', () => {
      calls.push('third')
      return Promise.resolve('third')
    })
    controller.abort(new Error('gave up'))
    await expect(second).rejects.toThrowErrorMatchingInlineSnapshot(
      `[Error: gave up]`,
    )
    release()
    expect(await Promise.all([first, third])).toMatchInlineSnapshot(`
      [
        "first",
        "third",
      ]
    `)
    expect(calls).toMatchInlineSnapshot(`
      [
        "first",
        "third",
      ]
    `)
  })

  test('drains a large unleased backlog in arrival order', async () => {
    const lock = Lock.create()
    const calls: number[] = []
    await Promise.all(
      Array.from({ length: 24_000 }, (_, i) =>
        lock('one', () => Promise.resolve(calls.push(i))),
      ),
    )
    expect(calls.every((call, i) => call === i)).toBe(true)
    expect(calls.length).toBe(24_000)
  })

  test('reclaims idle names without a follower or owner cleanup', async () => {
    const queues: NonNullable<Parameters<typeof Lock.create>[0]> = new Map()
    const lock = Lock.create(queues)
    const end = Promise.withResolvers<void>()
    const expired = Promise.withResolvers<void>()
    const calls = Array.from({ length: 140 }, (_, i) =>
      lock(String(i), () => expired.promise, { lease: 20 }),
    )
    const live = lock('live', () => end.promise, { lease: 60_000 })
    const indefinite = lock('indefinite', () => end.promise)
    try {
      expect(queues.size).toBe(142)
      await expect
        .poll(() => [...queues.keys()], { timeout: 5000 })
        .toEqual(['live', 'indefinite'])
      const replacement = lock('0', () => end.promise)
      expired.resolve()
      await Promise.all(calls)
      expect([...queues.keys()]).toEqual(['live', 'indefinite', '0'])
      end.resolve()
      await Promise.all([live, indefinite, replacement])
      expect(queues.size).toBe(0)
    } finally {
      expired.resolve()
      end.resolve()
    }
  })

  test('keeps one timer per waiting request across registration handoffs', async () => {
    const lock = Lock.create()
    const timers = await countResources('Timeout', () =>
      Promise.all(
        Array.from({ length: 32 }, () =>
          lock('key', () => Promise.resolve(), { lease: 60_000 }),
        ),
      ),
    )

    // One shared sweep timer and one recovery timer per queued request.
    expect(timers).toMatchInlineSnapshot(`32`)
  })

  test('arms at most two timers per waiting request when each owner shortens its lease at the end', async () => {
    const lock = Lock.create()
    const timers = await countResources('Timeout', () =>
      Promise.all(
        Array.from({ length: 32 }, () =>
          lock(
            'key',
            async (_, renew) => {
              await Promise.resolve()
              renew(1_000)
            },
            { lease: 60_000 },
          ),
        ),
      ),
    )

    // One shared sweep timer, and per queued request one timer and one for its shorter deadline.
    expect(timers).toMatchInlineSnapshot(`63`)
  })

  test('does not schedule follower checks when a handoff cannot shorten the lease', async () => {
    const lock = Lock.create()
    const checks = await countResources('Microtask', () =>
      Promise.all(
        Array.from({ length: 16 }, () =>
          lock('key', () => Promise.resolve(), { lease: 50 }),
        ),
      ),
    )

    expect(checks).toMatchInlineSnapshot(`0`)
  })

  test('arms a new timer for a shorter lease even when its absolute deadline moves forward', async () => {
    const lock = Lock.create()
    const first = lock(
      'key',
      async () => {
        // Let the clock advance farther than the difference between the two leases.
        const at = Date.now()
        await expect.poll(Date.now).toBeGreaterThan(at + 1)
      },
      { lease: 60_000 },
    )
    const second = lock('key', () => Promise.resolve(), { lease: 59_999 })
    const third = countResources('Timeout', () =>
      lock('key', () => Promise.resolve()),
    )

    const [, , timers] = await Promise.all([first, second, third])

    expect(timers).toMatchInlineSnapshot(`2`)
  })

  test.each([undefined, 60_000])(
    'observes an earlier deadline after an owner with lease %s',
    async (lease) => {
      const lock = Lock.create()
      const firstStarted = Promise.withResolvers<void>()
      const endFirst = Promise.withResolvers<void>()
      const endSecond = Promise.withResolvers<void>()
      const first = lock(
        'key',
        () => {
          firstStarted.resolve()
          return endFirst.promise
        },
        { lease },
      )
      const second = lock('key', () => endSecond.promise, { lease: 20 })
      const third = lock('key', () => Promise.resolve('third'), {
        signal: AbortSignal.timeout(2_000),
      })

      await firstStarted.promise
      endFirst.resolve()
      try {
        expect(await third).toMatchInlineSnapshot(`"third"`)
      } finally {
        endSecond.resolve()
        await Promise.all([first, second])
      }
    },
  )

  test('retires only the expired owner and ignores its late release', async () => {
    const lock = Lock.create()
    const endFirst = Promise.withResolvers<void>()
    const secondStarted = Promise.withResolvers<void>()
    const endSecond = Promise.withResolvers<void>()
    const calls: string[] = []
    const first = lock('key', () => endFirst.promise, { lease: 20 })
    const second = lock(
      'key',
      async () => {
        calls.push('second')
        secondStarted.resolve()
        await endSecond.promise
        calls.push('second ended')
      },
      { lease: 10_000 },
    )
    const third = lock('key', () => Promise.resolve(calls.push('third')))

    await secondStarted.promise
    endFirst.resolve()
    await first
    // A new arrival after the old callback's cleanup still queues behind the live owner.
    const fourth = lock('key', () => Promise.resolve(calls.push('fourth')))
    endSecond.resolve()
    await Promise.all([second, third, fourth])

    expect(calls).toMatchInlineSnapshot(`
      [
        "second",
        "second ended",
        "third",
        "fourth",
      ]
    `)
  })

  test('keeps the next call waiting past the lease of a call that renews it', async () => {
    const lock = Lock.create()
    const calls: string[] = []
    const first = lock(
      'key',
      async (_, renew) => {
        renew(60_000)
        // Let the clock pass the first lease, after which a waiter would retire an unrenewed call.
        const at = Date.now()
        await expect.poll(Date.now).toBeGreaterThan(at + 100)
        calls.push('first ended')
      },
      { lease: 20 },
    )
    const second = lock('key', () => Promise.resolve(calls.push('second')))

    await Promise.all([first, second])

    expect(calls).toMatchInlineSnapshot(`
      [
        "first ended",
        "second",
      ]
    `)
  })

  test('wakes a waiter at once when its owner shortens the lease', async () => {
    const queues: NonNullable<Parameters<typeof Lock.create>[0]> = new Map()
    const lock = Lock.create(queues)
    const end = Promise.withResolvers<void>()
    const calls: string[] = []
    const first = lock(
      'key',
      async (_, renew) => {
        // The waiter arms its timer for the full lease first.
        await expect.poll(() => queues.get('key')?.waiters.size).toBe(1)
        renew(0)
        await end.promise
        calls.push('first ended')
      },
      { lease: 60_000 },
    )
    // The sweep of expired leases runs each second, later than this wait ends.
    const second = lock('key', () => Promise.resolve(calls.push('second')), {
      signal: AbortSignal.timeout(500),
    })

    try {
      await second
    } finally {
      end.resolve()
      await first
    }

    expect(calls).toMatchInlineSnapshot(`
      [
        "second",
        "first ended",
      ]
    `)
  })

  test('wakes the later calls when the next call does not resume after its owner shortens the lease', async () => {
    const queues: NonNullable<Parameters<typeof Lock.create>[0]> = new Map()
    const lock = Lock.create(queues)
    const end = Promise.withResolvers<void>()
    const calls: string[] = []
    const first = lock(
      'key',
      async (_, renew) => {
        await expect.poll(() => queues.get('key')?.waiters.size).toBe(2)
        // The next call no longer resumes, such as a Worker request that its client dropped.
        const next = queues.get('key')!.head!.next!
        const resume = next.wake!
        next.wake = () => {}
        renew(0)
        await end.promise
        next.wake = resume
        resume()
        calls.push('first ended')
      },
      { lease: 60_000 },
    )
    const second = lock('key', () => Promise.resolve(calls.push('second')), {
      lease: 60_000,
    })
    // The sweep of expired leases runs each second, later than this wait ends.
    const third = lock('key', () => Promise.resolve(calls.push('third')), {
      signal: AbortSignal.timeout(500),
    })

    try {
      await third
    } finally {
      end.resolve()
      await Promise.all([first, second])
    }

    expect(calls).toMatchInlineSnapshot(`
      [
        "third",
        "first ended",
        "second",
      ]
    `)
  })

  test('keeps the shorter lease of an owner for the later calls when the next call gives up', async () => {
    const queues: NonNullable<Parameters<typeof Lock.create>[0]> = new Map()
    const lock = Lock.create(queues)
    const controller = new AbortController()
    const end = Promise.withResolvers<void>()
    const calls: string[] = []
    const first = lock(
      'key',
      async (_, renew) => {
        await expect.poll(() => queues.get('key')?.waiters.size).toBe(2)
        renew(300)
        // The next call arms its timer for the shorter lease, then gives up before it ends.
        await expect.poll(() => queues.get('key')?.waiters.size).toBe(2)
        controller.abort(new Error('gave up'))
        await end.promise
        calls.push('first ended')
      },
      { lease: 60_000 },
    )
    const second = lock('key', () => Promise.resolve(calls.push('second')), {
      signal: controller.signal,
    }).catch((error: Error) => error.message)
    // The sweep of expired leases runs each second, later than this wait ends.
    const third = lock('key', () => Promise.resolve(calls.push('third')), {
      signal: AbortSignal.timeout(800),
    })

    try {
      await third
    } finally {
      end.resolve()
      await first
    }

    expect([calls, await second]).toMatchInlineSnapshot(`
      [
        [
          "third",
          "first ended",
        ],
        "gave up",
      ]
    `)
  })

  test('hands the lock to the next call at a renewal of 0, which no later renewal restores', async () => {
    const queues: NonNullable<Parameters<typeof Lock.create>[0]> = new Map()
    const lock = Lock.create(queues)
    const end = Promise.withResolvers<void>()
    const calls: string[] = []
    const first = lock(
      'key',
      async (_, renew) => {
        await expect.poll(() => queues.get('key')?.waiters.size).toBe(1)
        // The holder learns that its lock is gone, then renews again before the waiter resumes.
        calls.push(`held ${renew(60_000)}, ${renew(0)}, ${renew(60_000)}`)
        await end.promise
        calls.push('first ended')
      },
      { lease: 60_000 },
    )
    // The sweep of expired leases runs each second, later than this wait ends.
    const second = lock('key', () => Promise.resolve(calls.push('second')), {
      signal: AbortSignal.timeout(500),
    })

    try {
      await second
    } finally {
      end.resolve()
      await first
    }

    expect(calls).toMatchInlineSnapshot(`
      [
        "held true, false, false",
        "second",
        "first ended",
      ]
    `)
  })

  test('returns from a renewal whether a call without a lease still holds the lock', async () => {
    const lock = Lock.create()
    const renewals: boolean[] = []
    const first = lock('key', async (_, renew) => {
      renewals.push(renew(60_000), renew(0))
      await second
      renewals.push(renew(60_000))
    })
    const second = lock('key', () => Promise.resolve())
    await first

    expect(renewals).toMatchInlineSnapshot(`
      [
        true,
        false,
        false,
      ]
    `)
  })

  test('rejects without a wait for a signal that already aborted', async () => {
    const lock = Lock.create()
    const controller = new AbortController()
    controller.abort(new Error('gave up'))
    let ran = false
    await expect(
      lock(
        'key',
        () => {
          ran = true
          return Promise.resolve()
        },
        { signal: controller.signal },
      ),
    ).rejects.toThrowErrorMatchingInlineSnapshot(`[Error: gave up]`)
    expect(ran).toBe(false)
  })

  test('keeps a call whose signal aborts after fn starts', async () => {
    const lock = Lock.create()
    const controller = new AbortController()
    const result = lock(
      'key',
      () => {
        controller.abort(new Error('gave up'))
        return Promise.resolve('done')
      },
      { signal: controller.signal },
    )
    expect(await result).toBe('done')
  })
})

describe('sweepPass', () => {
  test('revisits existing names despite a fresh arrival at every visit', () => {
    const names = new Set(['owner', 'other'])
    const pass = Lock.sweepPass(names)
    const visited: string[] = []
    // Cap the test too: a native iterator never finishes under these arrivals.
    for (const name of pass) {
      visited.push(name)
      names.add(String(visited.length))
      if (visited.length === 5) break
    }
    expect([visited, Lock.sweepPass(names).next().value])
      .toMatchInlineSnapshot(`
      [
        [
          "owner",
          "other",
        ],
        "owner",
      ]
    `)
  })
})

describe('machines.lease', () => {
  test('starts the full lease at claim and retires its owner at the deadline', () => {
    const actor = createActor(Lock.machines.lease, { input: 1000 }).start()
    actor.send({ at: 100, type: 'turn.granted' })
    const granted = actor.getSnapshot()
    actor.send({ at: 130, type: 'turn.claimed' })
    actor.send({ at: 1129, type: 'lease.checked' })
    const owned = actor.getSnapshot()
    actor.send({ at: 1130, type: 'lease.checked' })

    expect([
      granted.value,
      granted.context.expiresAt,
      owned.value,
      owned.context.expiresAt,
      actor.getSnapshot().value,
    ]).toMatchInlineSnapshot(`
        [
          "granted",
          150,
          "owned",
          1130,
          "retired",
        ]
      `)
  })

  test('retires an unclaimed grant at the shorter handoff deadline', () => {
    const actor = createActor(Lock.machines.lease, { input: 10 }).start()
    actor.send({ at: 5, type: 'turn.granted' })
    actor.send({ at: 14, type: 'lease.checked' })
    const live = actor.getSnapshot()
    actor.send({ at: 15, type: 'lease.checked' })

    expect([
      live.value,
      actor.getSnapshot().value,
      actor.getSnapshot().context.expiresAt,
    ]).toMatchInlineSnapshot(`
        [
          "granted",
          "retired",
          15,
        ]
      `)
  })

  test('restarts the lease of its owner at a renewal', () => {
    const actor = createActor(Lock.machines.lease, { input: 1000 }).start()
    actor.send({ at: 0, type: 'turn.granted' })
    actor.send({ at: 10, type: 'turn.claimed' })
    actor.send({ at: 500, lease: 30_000, type: 'lease.renewed' })
    actor.send({ at: 30_499, type: 'lease.checked' })
    const owned = actor.getSnapshot()
    actor.send({ at: 30_500, type: 'lease.checked' })

    expect([
      owned.value,
      owned.context,
      Lock.machines.duration(owned),
      actor.getSnapshot().value,
    ]).toMatchInlineSnapshot(`
      [
        "owned",
        {
          "expiresAt": 30500,
          "lease": 30000,
        },
        30000,
        "retired",
      ]
    `)
  })

  test('cancels a queued call before it receives a grant', () => {
    const actor = createActor(Lock.machines.lease, { input: 1000 }).start()
    actor.send({ type: 'call.ended' })

    expect(actor.getSnapshot().value).toMatchInlineSnapshot(`"retired"`)
  })

  test('reaches every state on its shortest paths and handles every input', () => {
    type Snapshot = Lock.machines.lease.Snapshot
    type Event = Lock.machines.lease.Event
    const inputs = {
      'call.ended': (s) =>
        s.status === 'active' ? [{ type: 'call.ended' }] : [],
      'lease.checked': (s) =>
        s.matches('granted') || s.matches('owned')
          ? [{ at: s.context.expiresAt, type: 'lease.checked' }]
          : [],
      'lease.renewed': (s) =>
        s.matches('owned')
          ? [{ at: 20, lease: 1000, type: 'lease.renewed' }]
          : [],
      'turn.claimed': (s) =>
        s.matches('granted') ? [{ at: 10, type: 'turn.claimed' }] : [],
      'turn.granted': (s) =>
        s.matches('queued') ? [{ at: 0, type: 'turn.granted' }] : [],
    } satisfies Record<Event['type'], (s: Snapshot) => Event[]>
    const events = (s: Snapshot): Event[] =>
      Object.values(inputs).flatMap((input): Event[] => input(s))
    const paths = getShortestPaths(Lock.machines.lease, {
      events,
      input: 1000,
      serializeState: (s) => JSON.stringify(s.value),
    })
    const handled = paths.flatMap(({ state }) =>
      events(state)
        .filter((event) => state.can(event))
        .map((event) => event.type),
    )

    expect(paths.map(({ state }) => state.value).sort()).toMatchInlineSnapshot(`
      [
        "granted",
        "owned",
        "queued",
        "retired",
      ]
    `)
    expect([...new Set(handled)].sort()).toEqual(Object.keys(inputs).sort())
  })
})

/** Counts native resources allocated by one request, excluding the runner and other requests. */
async function countResources(
  kind: 'Microtask' | 'Timeout',
  fn: () => Promise<unknown>,
) {
  const scope = new AsyncHooks.AsyncLocalStorage<boolean>()
  let count = 0
  const hook = AsyncHooks.createHook({
    init(_id, type) {
      if (type === kind && scope.getStore()) count++
    },
  }).enable()
  try {
    await scope.run(true, fn)
  } finally {
    hook.disable()
  }
  return count
}
