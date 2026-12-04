/**
 * Synchronous popup window helpers shared between initial entrypoints and lazy approval actions, so
 * a popup can open within the user gesture before a lazy action chunk loads.
 * @module
 */
/* istanbul ignore file -- The popup window exists only in a browser. */
import type { Config } from '../Accounts.js'
import * as FrameTrust from './FrameTrust.js'

/** Non-enumerable symbol holding a reserved popup on internal action options. */
const reservation = Symbol('accounts.popup')

/** A popup window reserved synchronously within a user gesture. */
export type Reserved = {
  /** The pre-opened popup window, or `null` if the browser blocked `window.open`. */
  popup: Window | null
}

/**
 * Returns whether the page holds a user gesture, within which a popup blocker accepts `window.open`.
 * A browser without `navigator.userActivation` counts as holding one, so its call opens the popup.
 */
export function activated() {
  return navigator.userActivation?.isActive ?? true
}

/**
 * Attaches a reserved popup to an internal action options object as a non-enumerable symbol
 * property, so `Object.keys`, `JSON.stringify`, and object spreads do not forward it to retries.
 */
export function attach<options extends object>(
  options: options,
  value: Reserved | undefined,
): options {
  if (value === undefined) return options
  return Object.defineProperty(options, reservation, {
    configurable: true,
    enumerable: false,
    value,
  })
}

/**
 * Opens `url` in a popup centered on the window, or returns `null` when the browser blocks it. Each
 * of Tempo ID's pages in the popup then fits the window's height to its content.
 */
export function openPopup(url: string) {
  // The content column of Tempo ID's pages, 384 pixels, and 24 pixels of padding at each side.
  const width = 432
  // About the height of the sign-in, the first page, so its fit moves the window little.
  const height = 420
  const left = window.screenX + (window.outerWidth - width) / 2
  const top = window.screenY + (window.outerHeight - height) / 2
  return window.open(
    url,
    '_blank',
    `popup,width=${width},height=${height},left=${left},top=${top}`,
  )
}

/** Reads a reserved popup attached to `options`, if any. */
export function read(options: object): Reserved | undefined {
  return Object.prototype.hasOwnProperty.call(options, reservation)
    ? (options as { [reservation]?: Reserved })[reservation]
    : undefined
}

/**
 * Opens a blank popup within the user gesture before a lazy action chunk loads, when the call will
 * present directly in a popup. Returns `undefined` when no popup should open now (outside a browser,
 * already aborted, offline, origin mismatch, or an implicit popup outside a user gesture or on a
 * frame-capable browser).
 */
export function reserve(
  auth: Config,
  options: {
    /** Whether the call falls back to a popup without an explicit `mode: 'popup'`. */
    fallback?: boolean | undefined
    mode?: 'iframe' | 'popup' | undefined
    redirectUri?: string | undefined
    signal?: AbortSignal | undefined
  },
): Reserved | undefined {
  if (typeof document === 'undefined') return undefined
  if (options.signal?.aborted) return undefined
  if (navigator.onLine === false) return undefined
  const redirectUri =
    options.redirectUri ??
    auth.redirectUri ??
    new URL('/', window.location.href).href
  try {
    if (new URL(redirectUri).origin !== window.location.origin) return undefined
  } catch {
    return undefined
  }
  if (
    options.mode !== 'popup' &&
    !(activated() && (options.fallback || !FrameTrust.frames(auth)))
  )
    return undefined
  return { popup: openPopup('about:blank') }
}

/**
 * Awaits `promise` until `signal` or `cancel` aborts, without cancelling the shared `promise`
 * (such as a lazy chunk import). Rejects with the aborting signal's `reason`, or an `AbortError`
 * when its `reason` is absent. Preserves settlement order across callers with and without a signal.
 */
export function until<value>(
  promise: Promise<value>,
  signal?: AbortSignal,
  cancel?: AbortSignal,
): Promise<value> {
  const signals = [signal, cancel].filter(
    (entry): entry is AbortSignal => entry !== undefined,
  )
  if (signals.length === 0) return promise.then((value) => value)
  const reason = (entry: AbortSignal) => {
    if (entry.reason !== undefined) return entry.reason
    const error = new Error('The operation was aborted.')
    error.name = 'AbortError'
    return error
  }
  const aborted = signals.find((entry) => entry.aborted)
  if (aborted) {
    promise.catch(() => undefined)
    return Promise.reject(reason(aborted))
  }
  return new Promise<value>((resolve, reject) => {
    const cleanup = () => {
      for (const [entry, onAbort] of listeners)
        entry.removeEventListener('abort', onAbort)
    }
    const listeners = signals.map((entry) => {
      const onAbort = () => {
        cleanup()
        reject(reason(entry))
      }
      entry.addEventListener('abort', onAbort, { once: true })
      return [entry, onAbort] as const
    })
    promise.then(
      (value) => {
        cleanup()
        resolve(value)
      },
      (error) => {
        cleanup()
        reject(error)
      },
    )
  })
}
