/**
 * Tests {@link PopupWindow.attach}, {@link PopupWindow.read}, and {@link PopupWindow.until}.
 * @module
 */
import { describe, expect, test } from 'vite-plus/test'
import * as PopupWindow from './PopupWindow.js'

describe('PopupWindow.attach', () => {
  test('attaches non-enumerably and does not propagate across object spread or prototype inheritance', () => {
    const base = { mode: 'popup' as const }
    const reserved: PopupWindow.Reserved = { popup: {} as Window }

    const attached = PopupWindow.attach(base, reserved)
    const spread = { ...attached, retried: true }
    const inherited = Object.create(attached) as typeof attached

    expect(attached).toBe(base)
    expect(PopupWindow.read(attached)).toBe(reserved)
    expect(Object.keys(attached)).toMatchInlineSnapshot(`
      [
        "mode",
      ]
    `)
    expect(JSON.stringify(attached)).toBe('{"mode":"popup"}')
    expect(PopupWindow.read(spread)).toBeUndefined()
    expect(PopupWindow.read(inherited)).toBeUndefined()
  })

  test('returns the original object when no reservation is passed', () => {
    const base = { mode: 'popup' as const }

    expect(PopupWindow.attach(base, undefined)).toBe(base)
    expect(PopupWindow.read(base)).toBeUndefined()
  })
})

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

  test('rejects immediately when the reserved popup is already closed without unhandled rejections', async () => {
    const popup = { closed: true } as Window

    await expect(
      PopupWindow.until(
        Promise.reject(new Error('ignored')),
        undefined,
        undefined,
        { noun: 'sign-in', popup },
      ),
    ).rejects.toThrow('The user closed the sign-in.')
  })

  test('rejects when the reserved popup closes before the shared promise settles', async () => {
    const pending = new Promise<string>(() => {})
    const popup = { closed: false }

    const waiting = PopupWindow.until(pending, undefined, undefined, {
      noun: 'revocation',
      popup: popup as Window,
    })
    popup.closed = true

    await expect(waiting).rejects.toThrow('The user closed the revocation.')
  })

  test('rejects if the reserved popup closed before the shared promise resolved', async () => {
    let settle!: (value: string) => void
    const pending = new Promise<string>((resolve) => {
      settle = resolve
    })
    const popup = { closed: false }

    const waiting = PopupWindow.until(pending, undefined, undefined, {
      noun: 'change',
      popup: popup as Window,
    })
    popup.closed = true
    settle('loaded')

    await expect(waiting).rejects.toThrow('The user closed the change.')
  })
})
