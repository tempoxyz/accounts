/**
 * Ends the wait for a shared promise at an abort. It imports nothing, so a lazy plugin adds only
 * these functions to the initial load.
 * @module
 */

/**
 * Returns the reason of the aborted `signal`, or an `AbortError` for React Native's `AbortSignal`,
 * which has neither `reason` nor `throwIfAborted`.
 *
 * @example
 * ```ts
 * if (signal.aborted) throw Signal.aborted(signal)
 * ```
 */
export function aborted(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason
  return Object.assign(new Error('The operation was aborted.'), {
    name: 'AbortError',
  })
}

/**
 * Returns whether `options.error` is what an abort of `signal` rejected with: its reason, or for
 * React Native's `AbortSignal`, the `AbortError` that {@link aborted} returns.
 *
 * @example
 * ```ts
 * if (Signal.caused(signal, { error: error.cause })) throw error.cause
 * ```
 */
export function caused(
  signal: AbortSignal,
  options: { error: unknown },
): boolean {
  const { error } = options
  if (!signal.aborted) return false
  if (signal.reason !== undefined) return error === signal.reason
  return error instanceof Error && error.name === 'AbortError'
}

/** Resolves `value`, or rejects with the reason of `options.signal` once it aborts. */
export async function abortable<value>(
  value: Promise<value>,
  options: { signal: AbortSignal | undefined },
): Promise<value> {
  const { signal } = options
  if (!signal) return await value
  if (signal.aborted) {
    // The caller stops waiting, so a later rejection of `value` would otherwise go unhandled.
    value.catch(() => undefined)
    throw aborted(signal)
  }
  let abort: (() => void) | undefined
  try {
    return await Promise.race([
      value,
      new Promise<never>((_, reject) => {
        abort = () => reject(aborted(signal))
        signal.addEventListener('abort', abort, { once: true })
      }),
    ])
  } finally {
    if (abort) signal.removeEventListener('abort', abort)
  }
}
