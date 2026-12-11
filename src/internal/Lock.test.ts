/**
 * Tests the order of the calls of the lock in memory, and the end of a wait at an aborted signal.
 * @module
 */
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
