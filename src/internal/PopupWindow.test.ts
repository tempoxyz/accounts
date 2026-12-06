/**
 * Tests {@link PopupWindow.until}.
 * @module
 */
import { describe, expect, test } from 'vite-plus/test'
import * as PopupWindow from './PopupWindow.js'

describe('PopupWindow.until', () => {
  test('rejects immediately with the signal reason without waiting for the shared promise', async () => {
    let settle!: (value: string) => void
    const pending = new Promise<string>((resolve) => {
      settle = resolve
    })
    const controller = new AbortController()

    const waiting = PopupWindow.until(pending, controller.signal)
    controller.abort(new Error('cancelled'))

    await expect(waiting).rejects.toThrow('cancelled')

    settle('late')
    await expect(pending).resolves.toBe('late')
  })

  test('rejects with the cancel signal reason when superseded before the promise settles', async () => {
    const pending = new Promise<string>(() => {})
    const signal = new AbortController()
    const cancel = new AbortController()

    const waiting = PopupWindow.until(pending, signal.signal, cancel.signal)
    cancel.abort(new Error('superseded'))

    await expect(waiting).rejects.toThrow('superseded')
  })

  test('rejects synchronously-aborted signals without unhandled rejections on the shared promise', async () => {
    const controller = new AbortController()
    controller.abort(new Error('pre-aborted'))

    await expect(
      PopupWindow.until(
        Promise.reject(new Error('ignored')),
        controller.signal,
      ),
    ).rejects.toThrow('pre-aborted')
  })

  test('preserves settlement order when an earlier caller passes a signal and a later caller does not', async () => {
    let settle!: (value: string) => void
    const pending = new Promise<string>((resolve) => {
      settle = resolve
    })
    const controller = new AbortController()
    const order: string[] = []

    const first = PopupWindow.until(pending, controller.signal).then(() => {
      order.push('first')
    })
    const second = PopupWindow.until(pending).then(() => {
      order.push('second')
    })
    settle('ready')
    await Promise.all([first, second])

    expect(order).toMatchInlineSnapshot(`
      [
        "first",
        "second",
      ]
    `)
  })
})
