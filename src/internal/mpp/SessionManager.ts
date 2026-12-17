/**
 * The session manager of mppx that starts at its first call, which `accounts/mpp` and the default
 * MPP plugin of an instance return before their manager exists.
 * @module
 */
import type { tempo } from 'mppx/client'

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
    const promise = start(() => waiting > 0).then(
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
  // The calls that wait on `start`. A call leaves at its abort or once `start` settles.
  let waiting = 0
  // A request's `init` can clear the signal of its `Request` with `null`, as `fetch` reads it.
  const resolveFor = (signal: AbortSignal | null | undefined) => {
    if (signal?.aborted) return Promise.reject(aborted(signal))
    waiting++
    let left = false
    const leave = () => {
      if (left) return
      left = true
      waiting--
    }
    return new Promise<Manager>((settle, reject) => {
      const abort = () => {
        leave()
        reject(aborted(signal!))
      }
      signal?.addEventListener('abort', abort, { once: true })
      resolve()
        .then(settle, reject)
        .finally(() => {
          leave()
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
  if (init?.signal !== undefined) return init.signal ?? undefined
  return input instanceof Request ? input.signal : undefined
}

/**
 * Returns the reason of an aborted signal, or an `AbortError` for a signal without one, such as
 * the polyfill of React Native.
 */
function aborted(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason
  return Object.assign(new Error('The operation was aborted.'), {
    name: 'AbortError',
  })
}
