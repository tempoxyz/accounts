/**
 * Clocks of XState actors.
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
