/**
 * The clocks of XState actors, and the monotonic time of a read.
 * @module
 */

/**
 * A clock whose timers keep no process alive, such as a CLI that exits after its last send while an
 * actor still waits on a timer.
 */
export const unref = {
  clearTimeout: (id: unknown) =>
    clearTimeout(id as ReturnType<typeof setTimeout>),
  setTimeout(fn: (...args: unknown[]) => void, timeout: number) {
    const timer = setTimeout(fn, timeout)
    ;(timer as { unref?: () => void }).unref?.()
    return timer
  },
}

/**
 * Returns `performance.now()`, or `-Infinity` in a runtime without `performance`, so a comparison
 * with a later time never holds.
 *
 * @example
 * ```ts
 * import * as Clock from './Clock.js'
 *
 * const at = Clock.now()
 * ```
 */
export function now() {
  return globalThis.performance?.now() ?? Number.NEGATIVE_INFINITY
}
