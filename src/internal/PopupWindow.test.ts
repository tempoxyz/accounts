/**
 * Tests {@link PopupWindow.attach}, {@link PopupWindow.read}, and {@link PopupWindow.until}.
 * @module
 */
import { describe, expect, test } from 'vite-plus/test'
import { SupersededError } from '../Accounts.js'
import * as PopupWindow from './PopupWindow.js'

describe('PopupWindow.attach', () => {
  test('attaches a reserved popup non-enumerably so shallow spreads drop it on retry', () => {
    const base = { mode: 'popup' as const, retried: false }
    const reserved: PopupWindow.Reserved = { popup: null }

    const attached = PopupWindow.attach(base, reserved)
    const spread = { ...attached, retried: true }

    expect(PopupWindow.read(base)).toBeUndefined()
    expect(PopupWindow.read(attached)).toBe(reserved)
    expect(Object.keys(attached)).toMatchInlineSnapshot(`
      [
        "mode",
        "retried",
      ]
    `)
    expect(
      Object.prototype.propertyIsEnumerable.call(
        attached,
        PopupWindow.reserved,
      ),
    ).toBe(false)
    expect(PopupWindow.read(spread)).toBeUndefined()
  })

  test('returns the original object when reserved is undefined', () => {
    const base = { mode: 'iframe' as const }

    expect(PopupWindow.attach(base, undefined)).toBe(base)
  })
})

describe('PopupWindow.until', () => {
  test('rejects immediately when signal aborts before the promise settles', async () => {
    const controller = new AbortController()
    let release!: (value: string) => void
    const pending = new Promise<string>((resolve) => {
      release = resolve
    })

    const waiting = PopupWindow.until(pending, controller.signal)
    controller.abort(new DOMException('Cancelled.', 'AbortError'))

    await expect(waiting).rejects.toThrowErrorMatchingInlineSnapshot(
      `[AbortError: Cancelled.]`,
    )
    release('late')
  })

  test('rejects immediately when cancel aborts with SupersededError before the promise settles', async () => {
    const signal = new AbortController()
    const cancel = new AbortController()
    let fail!: (error: Error) => void
    const pending = new Promise<string>((_, reject) => {
      fail = reject
    })

    const waiting = PopupWindow.until(pending, signal.signal, cancel.signal)
    cancel.abort(new SupersededError())

    await expect(waiting).rejects.toBeInstanceOf(SupersededError)
    // A late rejection of the shared promise does not become unhandled.
    fail(new Error('late load failure'))
  })

  test('rejects immediately when a signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort(new SupersededError())

    await expect(
      PopupWindow.until(
        Promise.reject(new Error('load failed')),
        undefined,
        controller.signal,
      ),
    ).rejects.toBeInstanceOf(SupersededError)
  })
})
