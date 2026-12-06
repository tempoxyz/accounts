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
 * Returns the `sessions` of the `backend` plugin, which reaches each session in the Durable Object of
 * `namespace` that its session ID names, whose class `DurableObject.sessions` returns. An object's
 * name holds the app's client ID beside the session ID, so one namespace serves several apps.
 *
 * The plugin calls the returned function once with the instance's `clientId`, `dpop`, `scope`, and
 * `url`. It returns the operations of the sessions, each of which calls the RPC method of the same
 * name on the object of its session ID, with the instance's `scope` and `url`. The object uses each
 * of the two that its `config` does not name. The object signs each DPoP proof with the `dpop` of
 * its `config`, since no `CryptoKey` crosses RPC. Each call thus names the thumbprint of the
 * instance's DPoP key, and the object refuses a call that issues or uses tokens if `config` holds
 * another DPoP key, or none. `end`, `close`, `link`, and `unlink` sign no proof, so they pass.
 * `close`, `link`, and `unlink` call the object of the session's `sid`, which holds the index of
 * its session IDs. `end` with `sid` calls `endSid`, and `end` with `revoke: false` calls
 * `discard`. `end` without `sid` then calls `unlink` on the object of the ended session's `sid`
 * with the tag that `save` or `complete` gave its entry, so each sign-in again leaves no entry in
 * the index, and a session that a sign-in saves again under the ID keeps its own. Its `store` keeps
 * each entry in the object that the entry's key names, so every
 * request's instance shares the `viem` plugin's marks of registered access keys. An object of an
 * earlier release lacks `close`, `discard`, `endSid`, `issue`, `link`, `redeem`, `take`, `unlink`, and the
 * methods of `store`, so those calls throw. Its `start` drops `loginHint` and `prompt` without an
 * error, so during a rollout such a sign-in reuses the browser's Tempo ID session, and a silent
 * sign-in of `handler.authenticate` may show Tempo ID's sign-in page. Deploy the object before a
 * page that runs `authenticate` in `silent` mode.
 *
 * A value that is no session ID, or whose object name exceeds 1024 bytes, such as the value of a
 * crafted cookie, names no session, since no object stores one under it. `get`, `headers`,
 * `end`, and `take` then return without a call, and `complete` throws
 * `Accounts.PendingNotFoundError`, as for any other unknown ID. The plugin's `start` and `save`
 * refuse such an `id` before they call an object.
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
    // The tag of each session ID that `complete` or `save` stored, which the next `link` of the ID
    // writes to its entry. The object of the session keeps the tag, and `end` returns it, so
    // `unlink` removes only the entry of the ended session. A call that throws, or returns no
    // `sid`, has no `link`, so the map drops its tag.
    const tags = new Map<string, string>()
    /** Stores a new tag of `id` for `run`, and drops it unless `run` returns a `sid`. */
    async function tagged<result extends { sid?: string | undefined }>(
      id: string,
      run: (tag: string) => Promise<result>,
    ) {
      const tag = crypto.randomUUID()
      tags.set(id, tag)
      const drop = () => {
        if (tags.get(id) === tag) tags.delete(id)
      }
      try {
        const result = await run(tag)
        if (!result.sid) drop()
        return result
      } catch (error) {
        drop()
        throw error
      }
    }
    return {
      async complete(options) {
        if (!named(options.id)) throw new PendingNotFoundError()
        const { pending, ...rest } = options
        return tagged(options.id, async (tag) => {
          const call = { ...rest, jkt, scope, tag, tempoIdUrl }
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
        })
      },
      async end(options) {
        const { id, issuedAt, revoke, sid } = options
        if (!named(id)) return
        // An object of an earlier release reads only `id` from `end` and `discard`, and would end a
        // session of another `sid`. It has no `endSid`, so a call with `sid` throws there instead,
        // and a logout token's retry ends the session.
        if (sid !== undefined)
          Rpc.unwrap(
            await stub(id).endSid({
              id,
              issuedAt,
              jkt,
              revoke,
              scope,
              sid,
              tempoIdUrl,
            }),
          )
        else {
          // An object of an earlier release reads only `id` from `end`, and would revoke. It has no
          // `discard`, so the call throws instead. An object that reads no `issuedAt` from `discard`
          // or `end` ends the session of any issue.
          const ended = Rpc.unwrap(
            revoke === false
              ? await stub(id).discard({ id, issuedAt, jkt, scope, tempoIdUrl })
              : await stub(id).end({ id, issuedAt, jkt, scope, tempoIdUrl }),
          )
          // The object of the `sid` drops the entry of the tag, so each sign-in again of the `sid`
          // leaves no entry. An entry that a sign-in links again under the ID holds another tag, and
          // stays. A failed write keeps the entry, which a logout token drops, and `end` still
          // resolves. An object of an earlier release returns no tag.
          if (ended)
            await index(ended.sid)
              .unlink({
                ids: [id],
                jkt,
                scope,
                sid: ended.sid,
                tag: ended.tag,
                tempoIdUrl,
              })
              .then(Rpc.unwrap)
              .catch(() => undefined)
        }
      },
      async get(options) {
        if (!named(options.id)) return undefined
        const wire = Rpc.unwrap(
          await stub(options.id).get({ ...options, jkt, scope, tempoIdUrl }),
        )
        return wire && current(Rpc.fromWire(wire), options.id)
      },
      async headers(options) {
        if (!named(options.id)) return undefined
        return Rpc.unwrap(
          await stub(options.id).headers({
            ...options,
            jkt,
            scope,
            tempoIdUrl,
          }),
        )
      },
      async issue(options) {
        Rpc.unwrap(
          await stub(options.id).issue({ ...options, jkt, scope, tempoIdUrl }),
        )
      },
      async close(options) {
        return Rpc.unwrap(
          await index(options.sid).close({
            ...options,
            jkt,
            scope,
            tempoIdUrl,
          }),
        )
      },
      async link(options) {
        const tag = tags.get(options.id)
        tags.delete(options.id)
        return Rpc.unwrap(
          await index(options.sid).link({
            ...options,
            jkt,
            scope,
            ...(tag ? { tag } : {}),
            tempoIdUrl,
          }),
        )
      },
      async save(options) {
        const { session } = options
        return tagged(options.id, async (tag) => {
          const saved = Rpc.unwrap(
            await stub(options.id).save({
              id: options.id,
              jkt,
              scope,
              session: Rpc.toWire(session),
              tag,
              tempoIdUrl,
            }),
          )
          // An object of an earlier release returns only `id`, while a deployment runs both
          // releases.
          const sid =
            saved.sid ??
            ('idToken' in session
              ? BackendSessions.sessionId(session.idToken)
              : undefined)
          return { ...saved, ...(sid ? { sid } : {}) }
        })
      },
      async start(options) {
        return Rpc.unwrap(
          await stub(options.id).start({
            ...options,
            jkt,
            permissionsErrors: true,
            scope,
            tempoIdUrl,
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
          await stub(options.id).take({ ...options, jkt, scope, tempoIdUrl }),
        )
      },
      async unlink(options) {
        Rpc.unwrap(
          await index(options.sid).unlink({
            ...options,
            jkt,
            scope,
            tempoIdUrl,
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
