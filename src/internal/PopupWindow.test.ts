/**
 * Tests {@link PopupWindow.attach}, {@link PopupWindow.read}, and {@link PopupWindow.until}.
 * @module
 */
import { describe, expect, test } from 'vite-plus/test'
import * as PopupWindow from './PopupWindow.js'

describe('PopupWindow.attach', () => {
  test('attaches without mutating the input and does not propagate across object spread', () => {
    const base = { mode: 'popup' as const }
    const reserved: PopupWindow.Reserved = { popup: null }

    const attached = PopupWindow.attach(base, reserved)
    const spread = { ...attached, retried: true }

    expect(PopupWindow.read(base)).toBeUndefined()
    expect(PopupWindow.read(attached)).toBe(reserved)
    expect(Object.keys(attached)).toMatchInlineSnapshot(`
      [
        "mode",
      ]
    `)
    expect(Object.getOwnPropertySymbols(attached)).toEqual([])
    expect(PopupWindow.read(spread)).toBeUndefined()
  })

  test('preserves inherited properties, non-enumerable properties, frozen inputs, own __proto__ keys, and lazy getters', () => {
    const proto = {
      mode: 'popup' as const,
      signal: new AbortController().signal,
    }
    const input = Object.create(proto) as {
      accessKey?: string
      boom?: string
      mode: 'popup'
      signal: AbortSignal
    }
    let getterCalls = 0
    Object.defineProperty(input, 'accessKey', {
      enumerable: false,
      value: '0xabc',
    })
    Object.defineProperty(input, 'boom', {
      enumerable: true,
      get() {
        getterCalls += 1
        throw new Error('getter should not run during attach')
      },
    })
    Object.defineProperty(input, '__proto__', {
      enumerable: true,
      value: { polluted: true },
    })
    Object.freeze(input)
    const reserved: PopupWindow.Reserved = { popup: null }

    const attached = PopupWindow.attach(input, reserved)

    expect(getterCalls).toBe(0)
    expect(PopupWindow.read(attached)).toBe(reserved)
    expect(attached.mode).toBe('popup')
    expect(attached.signal).toBe(proto.signal)
    expect(attached.accessKey).toBe('0xabc')
    expect(Object.getPrototypeOf(attached)).toBe(proto)
    expect(
      Object.getOwnPropertyDescriptor(attached, '__proto__')?.value,
    ).toEqual({
      polluted: true,
    })
  })

  test('returns the original object when no reservation is passed', () => {
    const base = { mode: 'popup' as const }

    expect(PopupWindow.attach(base, undefined)).toBe(base)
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
})
