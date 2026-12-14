/**
 * Tests the order of the calls of the lock in memory, and the end of a wait at an aborted signal.
 * @module
 */
import * as AsyncHooks from 'node:async_hooks'
import { describe, expect, test } from 'vite-plus/test'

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
