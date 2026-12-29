/**
 * A store's `lock` on Web Locks, which orders the tabs of an origin on a store without a `lock`.
 * @module
 */
import type { Store } from '../Store.js'
import * as Signal from './Signal.js'

/**
 * Returns a `lock` on `locks`. A browser can suspend a background tab that holds the lock, along
 * with the timer that ends its hold. So a wait rejects once the current holder held the lock for
 * `options.longest`. Each holder starts that time again, so a wait behind several live holders lasts
 * until its turn. Needs neither `AbortSignal.any` nor `AbortSignal.timeout`, which some browsers with
 * Web Locks lack.
 *
 * @example
 * ```ts
 * const { lock } = WebLock.create(navigator.locks, { longest: 11_000 })
 * await lock('registration', async () => await send())
 * ```
 */
export function create(
  locks: Pick<LockManager, 'query' | 'request'>,
  options: create.Options,
): create.ReturnType {
  const { longest } = options
  return {
    async lock(key, fn, options = {}) {
      const { signal } = options
      if (signal?.aborted) throw Signal.aborted(signal)
      const controller = new AbortController()
      let timer: ReturnType<typeof setTimeout> | undefined
      let waiting = true
      const abort = () => controller.abort(Signal.aborted(signal!))
      /** Checks the holder after `ms`. `unnamed` is the tab whose hold had no name at the last check. */
      const schedule = (ms: number, unnamed: string | undefined) => {
        timer = setTimeout(() => {
          check(unnamed).catch((error: unknown) => controller.abort(error))
        }, ms)
      }
      const check = async (unnamed: string | undefined) => {
        const { held = [] } = await locks.query()
        if (!waiting) return
        const name = held.find((lock) => lock.name?.startsWith(`${key}:`))?.name
        const takenAt = name ? Number(name.slice(key.length + 1)) : undefined
        // A tab names its hold just after it takes the lock. A tab that stopped in between never
        // does, so the second such check of the same tab ends the wait.
        const holder = held.find((lock) => lock.name === key)?.clientId
        if (takenAt === undefined && (!holder || holder !== unnamed))
          return schedule(longest, holder)
        const left = (takenAt ?? 0) + longest - Date.now()
        if (left > 0) return schedule(Math.min(left, longest), undefined)
        controller.abort(
          new Error('The holder of the lock did not end it in time.'),
        )
      }
      const settle = () => {
        waiting = false
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
      }
      signal?.addEventListener('abort', abort, { once: true })
      schedule(longest, undefined)
      try {
        return await locks.request(
          key,
          { signal: controller.signal },
          async () => {
            settle()
            // A second lock names the start of the hold, which the waiting tabs read.
            return await locks.request(
              `${key}:${Date.now()}`,
              async () => await fn(),
            )
          },
        )
      } finally {
        settle()
      }
    },
  }
}

export declare namespace create {
  type Options = {
    /** How long one holder may hold the lock before a wait for it rejects, in milliseconds. */
    longest: number
  }

  type ReturnType = {
    /** Runs a function while it holds the lock of a key, as `Store.lock` describes. */
    lock: NonNullable<Store['lock']>
  }
}
