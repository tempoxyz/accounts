/**
 * The session manager of mppx that starts at its first call, which `accounts/mpp` and the default
 * MPP plugin of an instance return before their manager exists.
 * @module
 */
import type { tempo } from 'mppx/client'
import * as Signal from '../Signal.js'

/** A session manager of mppx. */
export type Manager = ReturnType<typeof tempo.session.manager>

/**
 * Returns a session manager that creates its manager with `start` at its first request, stream, or
 * top-up, and forwards each call to it. Before then, it reads as a manager without a channel, and
 * `close` settles nothing. A failed `start`, such as without a session, rejects that call, and the
 * next call starts again. An abort of the `signal` of a request or stream rejects its wait for
 * `start` with the signal's reason, or an `AbortError` without one. The start continues for the
 * other calls. `start` reads with `waiting` whether a request, stream, or top-up still waits on it.
 */
export function deferred(
  start: (waiting: () => boolean) => Promise<Manager>,
): Manager {
  // One value of three cases: no start yet, the start in progress, or the manager that it created.
  // A failed start returns to none, so the next call starts again.
  let current:
    | { manager: Manager; status: 'ready' }
    | { promise: Promise<Manager>; status: 'starting' }
    | undefined
  const manager = () =>
    current?.status === 'ready' ? current.manager : undefined
  const resolve = () => {
    if (current?.status === 'ready') return Promise.resolve(current.manager)
    if (current?.status === 'starting') return current.promise
    const promise = start(() => waiters.size > 0).then(
      (value) => {
        current = { manager: value, status: 'ready' }
        return value
      },
      (error: unknown) => {
        current = undefined
        throw error
      },
    )
    current = { promise, status: 'starting' }
    return promise
  }
  // The calls that wait on `start`. A call leaves at its abort, or once `start` settles.
  const waiters = new Set<object>()
  // A request's `init` can clear the signal of its `Request` with `null`, as `fetch` reads it.
  const resolveFor = (signal: AbortSignal | null | undefined) => {
    if (signal?.aborted) return Promise.reject(Signal.aborted(signal))
    const waiter = {}
    waiters.add(waiter)
    return new Promise<Manager>((settle, reject) => {
      const abort = () => {
        waiters.delete(waiter)
        reject(Signal.aborted(signal!))
      }
      signal?.addEventListener('abort', abort, { once: true })
      resolve()
        .then(settle, reject)
        .finally(() => {
          waiters.delete(waiter)
          signal?.removeEventListener('abort', abort)
        })
    })
  }
  return {
    get channelId() {
      return manager()?.channelId
    },
    async close() {
      if (!current) return undefined
      const started = await resolve().catch(() => undefined)
      return started?.close()
    },
    get cumulative() {
      return manager()?.cumulative ?? 0n
    },
    async fetch(...args) {
      return (await resolveFor(signalOf(...args))).fetch(...args)
    },
    get opened() {
      return manager()?.opened ?? false
    },
    async sse(...args) {
      return (await resolveFor(signalOf(...args))).sse(...args)
    },
    get state() {
      return manager()?.state ?? { status: 'idle' }
    },
    async topUp(...args) {
      return (await resolveFor(undefined)).topUp(...args)
    },
    async ws(...args) {
      return (await resolveFor(args[1]?.signal)).ws(...args)
    },
  }
}

/**
 * Returns the abort signal of a request: the one of its `init`, or else of its `Request`. A `null`
 * signal of `init` clears the one of the `Request`, as `fetch` reads it.
 */
export function signalOf(
  input: RequestInfo | URL | undefined,
  init?: { signal?: AbortSignal | null | undefined },
) {
  const signal = init?.signal
  if (signal !== undefined) return signal ?? undefined
  // A request of another Fetch implementation or realm fails `instanceof Request`, so its shape
  // decides. A `URL` has no `url`, and `fetch` reads no `signal` that an app adds to one.
  if (typeof input !== 'object' || !('signal' in input) || !('url' in input))
    return undefined
  return input.signal ?? undefined
}
