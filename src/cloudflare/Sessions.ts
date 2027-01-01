/**
 * A backend's sessions that live outside the process: `durableObject`, in the Durable Objects of
 * a namespace.
 * @module
 */
import { PendingNotFoundError } from '../Accounts.js'
import * as BackendSessions from '../internal/BackendSessions.js'
import * as Dpop from '../internal/Dpop.js'
import type { backend } from '../plugins/backend.js'
import type { sessions } from './DurableObject.js'
import * as Rpc from './Rpc.js'

/**
 * The longest name of a Durable Object that the object reads as `ctx.id.name`, in UTF-8 bytes. An
 * object of a longer name reads no name, so it throws at each call and never holds a session.
 */
const maxNameSize = 1024

/**
 * How long a read or an end waits before it calls an object that reset again, in milliseconds. The
 * object can reset while Tempo ID rotates its refresh token, and Tempo ID refuses that token until
 * the rotation ends. The wait is as long as the one before the first resend of a refresh, so most
 * rotations end within it.
 */
const resetDelay = 1_000

/**
 * Returns the `sessions` of the `backend` plugin, which reaches each session in the Durable Object of
 * `namespace` that its session ID names, whose class `DurableObject.sessions` returns. An object's
 * name holds the app's client ID beside the session ID, so one namespace serves several apps.
 *
 * The plugin calls the returned function once with the instance's `clientId`, `dpop`, `issuer`, `scope`, and
 * `url`. It returns the operations of the sessions, each of which calls the RPC method of the same
 * name on the object of its session ID, with the instance's `issuer`, `scope` and `url`. The object uses each
 * of the two that its `config` does not name. The object signs each DPoP proof with the `dpop` of
 * its `config`, since no `CryptoKey` crosses RPC. Each call thus names the thumbprint of the
 * instance's DPoP key, and the object refuses a call that issues or uses tokens if `config` holds
 * another DPoP key, or none. `cancel`, `end`, `close`, `link`, and `unlink` sign no proof, so they pass.
 * `close`, `link`, and `unlink` call the object of the session's `sid`, which holds the index of
 * its session IDs. `end` with `sid` calls `endSid`, and `end` with `revoke: false` calls
 * `discard`. `end` without `sid` then calls `unlinkTag` on the object of the ended session's `sid`
 * with the tag that the plugin gave both the session and its entry at the sign-in, so each sign-in again leaves no entry in
 * the index, and a session that a sign-in saves again under the ID keeps its own. Its `store` keeps
 * each entry in the object that the entry's key names, so every
 * request's instance shares the `viem` plugin's marks of registered access keys. The object of a
 * key also holds the `lock` of the key, so the instances of several isolates attach the key
 * authorization of an access key one at a time. A hold ends when its `fn` settles, or when the
 * request of its isolate ends. An object of an
 * earlier release lacks `cancel`, `close`, `discard`, `endSid`, `issue`, `link`, `redeem`, `take`, `unlink`, `unlinkTag`, and the
 * methods of `store`, so those calls throw. Its `start` drops `loginHint` and `prompt` without an
 * error, so during a rollout such a sign-in reuses the browser's Tempo ID session, and a silent
 * sign-in of `handler.authenticate` may show Tempo ID's sign-in page. Deploy the object before a
 * page that runs `authenticate` in `silent` mode. Such an object drops `organization` too, and its
 * `complete` checks no organization, so the tokens of such a sign-in name no organization. An
 * object of this release refuses the callback of a sign-in that named `organization` with tokens
 * of another organization, or none.
 *
 * A value that is no session ID, or whose object name exceeds 1024 bytes, such as the value of a
 * crafted cookie, names no session, since no object stores one under it. `cancel`, `get`, `headers`,
 * `end`, and `take` then return without a call, and `complete` throws
 * `Accounts.PendingNotFoundError`, as for any other unknown ID. The plugin's `start` and `save`
 * refuse such an `id` before they call an object.
 *
 * A deployment or a fault of the runtime resets an object, which rejects its calls in progress.
 * `get`, `headers`, and `end` with `revoke: false` then call the object once more after one
 * second. A repeated `end` without a revocation finds the session ended, or ends it. No other
 * operation repeats its call, since the first call can have changed the session. An `end` that
 * revokes can have revoked the refresh token, and a second revocation counts as a reuse.
 *
 * @throws {Accounts.PendingNotFoundError} From a returned operation, when an object returns it.
 * @throws {Accounts.RedirectUriRequiredError} From `start`, when neither the call nor the instance
 * names a `redirectUri`.
 * @throws {Accounts.RequestError} From a returned operation, for a refusal that an object returns,
 * and with `invalid_dpop_proof` and status 400 when the instance's DPoP key differs from the DPoP
 * key of the object's `config`.
 * @throws {Permissions.TokenUnknownError} From `start`, when an object refuses the access key, as
 * `Permissions.resolve` does. The error keeps its class and message across RPC, as the other errors
 * of `Permissions` do.
 *
 * @example
 * ```ts
 * import { Accounts } from 'accounts'
 * import { DurableObject, Sessions } from 'accounts/cloudflare'
 * import { backend } from 'accounts/plugins'
 *
 * type Env = {
 *   CLIENT_ID: string
 *   CLIENT_SECRET: string
 *   SESSIONS: Sessions.durableObject.Namespace
 * }
 *
 * export const SESSIONS = DurableObject.sessions((env: Env) => ({
 *   clientSecret: env.CLIENT_SECRET,
 * }))
 *
 * // In each request of the Worker:
 * const accounts = Accounts.create({
 *   clientId: env.CLIENT_ID,
 *   clientSecret: env.CLIENT_SECRET,
 *   plugins: [backend({ sessions: Sessions.durableObject(env.SESSIONS) })],
 * })
 * ```
 */
export function durableObject(
  namespace: durableObject.Namespace,
): backend.Sessions.Adapter {
  return (app) => {
    // Each object that holds a session uses the instance's Tempo ID, unless its `config` names one.
    const { scope, url: tempoIdUrl } = app
    // No `CryptoKey` crosses RPC, so each call names the instance's DPoP key by its thumbprint,
    // and the object refuses the call if its own DPoP key differs.
    const jkt = app.dpop && Dpop.thumbprint(app.dpop)
    const settings = { issuer: app.issuer, jkt, scope, tempoIdUrl }
    const stub = (id: string) =>
      namespace.getByName(Rpc.name({ clientId: app.clientId, id }))
    const index = (sid: string) =>
      namespace.getByName(Rpc.indexName({ clientId: app.clientId, sid }))
    /**
     * Returns whether the object of `id` can hold a session: `id` is a session ID, which the
     * object's `start` and `save` require, and the object can read its name.
     */
    const named = (id: string) =>
      BackendSessions.validId(id) &&
      new TextEncoder().encode(Rpc.name({ clientId: app.clientId, id }))
        .byteLength <= maxNameSize
    return {
      async cancel(options) {
        if (!named(options.id)) return true
        return Rpc.unwrap(
          await stub(options.id).cancel({ ...options, ...settings }),
        )
      },
      async complete(options) {
        if (!named(options.id)) throw new PendingNotFoundError()
        const { pending, ...rest } = options
        const call = { ...rest, ...settings }
        // An object of an earlier release reads no `pending`, and would find no sign-in in its
        // store. It has no `redeem`, so a sealed sign-in's call throws there instead.
        return current(
          Rpc.fromWire(
            Rpc.unwrap(
              pending
                ? await stub(options.id).redeem({ ...call, pending })
                : await stub(options.id).complete(call),
            ),
          ),
          options.id,
        )
      },
      async end(options) {
        const { id, issuedAt, revoke, sid } = options
        if (!named(id)) return
        // Only an end without a revocation calls an object that reset again. The first call can have
        // revoked the refresh token, and Tempo ID reads a second revocation of it as a reuse.
        const call = <value>(fn: () => Promise<value>) =>
          revoke === false ? recall(fn) : fn()
        // An object of an earlier release reads only `id` from `end` and `discard`, and would end a
        // session of another `sid`. It has no `endSid`, so a call with `sid` throws there instead,
        // and a logout token's retry ends the session.
        if (sid !== undefined)
          Rpc.unwrap(
            await call(() =>
              stub(id).endSid({
                id,
                issuedAt,
                ...settings,
                revoke,
                sid,
              }),
            ),
          )
        else {
          // An object of an earlier release reads only `id` from `end`, and would revoke. It has no
          // `discard`, so the call throws instead. An object that reads no `issuedAt` from `discard`
          // or `end` ends the session of any issue.
          const ended = Rpc.unwrap(
            await call(() =>
              revoke === false
                ? stub(id).discard({ id, issuedAt, ...settings })
                : stub(id).end({ id, issuedAt, ...settings }),
            ),
          )
          // The object of the `sid` drops the entry of the tag, so each sign-in again of the `sid`
          // leaves no entry. An entry that a sign-in links again under the ID holds another tag, and
          // stays. A failed write keeps the entry, which a logout token drops, and `end` still
          // resolves. An object of an earlier release returns no tag. An index object of an earlier
          // release lacks `unlinkTag`, and its `unlink` would drop the entry of any tag, so the call
          // throws and the entry stays.
          if (ended?.tag !== undefined)
            await index(ended.sid)
              .unlinkTag({
                id,
                ...settings,
                sid: ended.sid,
                tag: ended.tag,
              })
              .then(Rpc.unwrap)
              .catch(() => undefined)
        }
      },
      async get(options) {
        if (!named(options.id)) return undefined
        const wire = Rpc.unwrap(
          await recall(() => stub(options.id).get({ ...options, ...settings })),
        )
        return wire && current(Rpc.fromWire(wire), options.id)
      },
      async headers(options) {
        if (!named(options.id)) return undefined
        return Rpc.unwrap(
          await recall(() =>
            stub(options.id).headers({
              ...options,
              ...settings,
            }),
          ),
        )
      },
      async issue(options) {
        Rpc.unwrap(await stub(options.id).issue({ ...options, ...settings }))
      },
      async close(options) {
        return Rpc.unwrap(
          await index(options.sid).close({
            ...options,
            ...settings,
          }),
        )
      },
      async link(options) {
        return Rpc.unwrap(
          await index(options.sid).link({
            ...options,
            ...settings,
          }),
        )
      },
      async save(options) {
        const { session, tag } = options
        const saved = Rpc.unwrap(
          await stub(options.id).save({
            id: options.id,
            ...settings,
            session: Rpc.toWire(session),
            ...(tag ? { tag } : {}),
          }),
        )
        // An object of an earlier release returns only `id`, while a deployment runs both releases.
        const sid =
          saved.sid ??
          ('idToken' in session
            ? BackendSessions.sessionId(session.idToken)
            : undefined)
        return { ...saved, ...(sid ? { sid } : {}) }
      },
      async start(options) {
        return Rpc.unwrap(
          await stub(options.id).start({
            ...options,
            ...settings,
            permissionsErrors: true,
          }),
        )
      },
      // Each entry, such as a mark of a registered access key, lives in the object that its key
      // names. Each key starts with `tempo-id:`, which no session ID of the plugin holds, so no entry
      // shares a session's object.
      store: {
        async getItem(key) {
          return Rpc.unwrap(await stub(key).getItem({ key }))
        },
        // Each isolate holds its own memory, so the object of the key holds the lock, and the
        // instances of two isolates attach the key authorization of one access key one at a time.
        async lock(key, fn, options = {}) {
          const { signal } = options
          signal?.throwIfAborted()

          // `fn` runs in this isolate, so its result and its error keep their class.
          let status: 'running' | 'waiting' = 'waiting'
          let result: ReturnType<typeof fn> | undefined
          const held = stub(key)
            .lock({ key }, async () => {
              // A waiter that gave up runs no `fn`, and the next hold takes the lock at once.
              if (signal?.aborted) return
              status = 'running'
              // A synchronous throw of `fn` rejects `result` too, so its error never crosses the RPC.
              try {
                result = fn()
              } catch (error) {
                result = Promise.reject(error)
              }
              await result.then(
                () => undefined,
                () => undefined,
              )
            })
            .then(Rpc.unwrap)
          // An abort ends only the wait. Once `fn` runs, the call waits for it.
          await new Promise<void>((resolve, reject) => {
            const abort = () => {
              if (status === 'waiting') reject(signal!.reason)
            }
            signal?.addEventListener('abort', abort, { once: true })
            // The chain never rejects, since `resolve` and `reject` settle the outer promise.
            void held
              .then(resolve, reject)
              .finally(() => signal?.removeEventListener('abort', abort))
          }).catch((error: unknown) => {
            // A call that ends after `fn` started returns the result of `fn`.
            if (!result) throw error
          })
          return await result!
        },
        async removeItem(key) {
          Rpc.unwrap(await stub(key).removeItem({ key }))
        },
        async setItem(key, value, options = {}) {
          Rpc.unwrap(await stub(key).setItem({ ...options, key, value }))
        },
      },
      async take(options) {
        if (!named(options.id)) return undefined
        return Rpc.unwrap(
          await stub(options.id).take({ ...options, ...settings }),
        )
      },
      async unlink(options) {
        Rpc.unwrap(
          await index(options.sid).unlink({
            ...options,
            ...settings,
          }),
        )
      },
    }
  }
}

export declare namespace durableObject {
  /**
   * The Durable Object namespace of the class that `DurableObject.sessions` returns, as the plugin
   * calls it: the Worker's binding. The function calls only `getByName` on it.
   */
  type Namespace = {
    /** Returns the stub of the object that `name` names. */
    getByName: (name: string) => Stub
  }

  /** The RPC methods of an object that the plugin calls. */
  type Stub = Omit<sessions.Instance, 'alarm'>
}

/**
 * Returns the result of `fn`, a read or an end without a revocation of an object's session, and calls `fn` once more
 * after {@link resetDelay} if the object reset during the first call. The object's storage records
 * the send of a refresh that the reset ended, so each read after the reset sends a refused token
 * again. A stub that threw can stay broken, so `fn` takes a new stub at each call. An overloaded
 * object receives no second call.
 */
async function recall<value>(fn: () => Promise<value>): Promise<value> {
  try {
    return await fn()
  } catch (error) {
    if (!reset(error)) throw error
    await new Promise((resolve) => setTimeout(resolve, resetDelay))
    return fn()
  }
}

/**
 * Returns whether `error` is the runtime's error of a call that a reset of the object ended. The
 * runtime marks it with `durableObjectReset`, or with `retryable` for a transient fault.
 */
function reset(error: unknown) {
  if (typeof error !== 'object' || error === null) return false
  const { durableObjectReset, overloaded, retryable } = error as Record<
    string,
    unknown
  >
  if (overloaded === true) return false
  return durableObjectReset === true || retryable === true
}

/**
 * Returns `session` with `id` and `method`. An object of an earlier release returns a Tempo ID
 * session without both, while a deployment runs both releases.
 */
function current<session extends backend.Session.Cookie>(
  session: session,
  id: string,
): session {
  if ((session as { method?: string | undefined }).method) return session
  return { ...session, id, method: 'tempo-id' }
}
