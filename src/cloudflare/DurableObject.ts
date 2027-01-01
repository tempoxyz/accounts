/**
 * Runs a backend's sessions on Cloudflare Workers, in one Durable Object for each session ID, and an
 * API's connections, in one Durable Object for each connection.
 * @module
 */
/* istanbul ignore file -- The class runs only in workerd, which the suite reaches through a test Worker. */
import * as Workers from 'cloudflare:workers'
import * as Accounts from '../Accounts.js'
import * as InternalConnections from '../internal/Connections.js'
import * as BackendSessions from '../internal/BackendSessions.js'
import * as Dpop from '../internal/Dpop.js'
import type * as Pending from '../internal/Pending.js'
import * as Rpc from './Rpc.js'
import * as Store from './Store.js'

/**
 * Returns a Durable Object class that holds an API's connections on Cloudflare Workers, which
 * `Connections.durableObject` reaches. Each object holds one user's connection of an app, so
 * concurrent requests of a connection redeem its allowance once, or one app's prepared access keys
 * from the access key endpoint, since an access key request names the app but no user. The prepared
 * access keys stay in the app's object until a redemption claims them. The object's storage holds
 * the access keys' private keys through `Store.durableObject`, and its `alarm` deletes expired
 * entries.
 *
 * An object's name holds the API's client ID and resource beside the app's client ID and the
 * user's ID, so one class serves several APIs. `config` returns the configuration of the API's
 * OAuth app `clientId` from the Worker's bindings, in each object and never at module scope, and
 * throws for an API that the Worker does not serve. The object passes `clientId` itself. Without a
 * `url` of `config`, the object uses the `url` of the Worker's instance.
 *
 * The Worker verifies each token before it calls an object. The object connects at Tempo ID.
 *
 * The Worker's Wrangler configuration binds the class with a SQLite migration:
 *
 * ```jsonc
 * {
 *   "durable_objects": {
 *     "bindings": [{ "class_name": "CONNECTIONS", "name": "CONNECTIONS" }],
 *   },
 *   "migrations": [{ "new_sqlite_classes": ["CONNECTIONS"], "tag": "v1" }],
 * }
 * ```
 *
 * @throws {Accounts.RequestError} In an object, for a refusal of `accounts.connections`. The
 * refusal reaches the Worker's call.
 * @throws {AccessToken.InvalidError} In the Worker, before a call reaches an object.
 *
 * @example
 * ```ts
 * import { Accounts } from 'accounts'
 * import { Connections, DurableObject } from 'accounts/cloudflare'
 * import { viem } from 'accounts/plugins'
 *
 * type Env = {
 *   API_CLIENT_ID: string
 *   API_CLIENT_SECRET: string
 *   CONNECTIONS: Connections.durableObject.Namespace
 * }
 *
 * export const CONNECTIONS = DurableObject.connections(
 *   (env: Env, options: { clientId: string }) => {
 *     if (options.clientId !== env.API_CLIENT_ID) throw new Error('Unknown API.')
 *     return { clientSecret: env.API_CLIENT_SECRET }
 *   },
 * )
 *
 * // In each request of the Worker:
 * const accounts = Accounts.create({
 *   clientId: env.API_CLIENT_ID,
 *   clientSecret: env.API_CLIENT_SECRET,
 *   connections: Connections.durableObject(env.CONNECTIONS, {
 *     resource: 'https://api.example/mcp',
 *   }),
 *   plugins: [viem()],
 * })
 * const { connection } = await accounts.connections.connect({ accessToken })
 * ```
 */
export function connections<env>(
  config: (env: env, options: { clientId: string }) => connections.Config,
): connections.Class<env> {
  return class Connections extends Workers.DurableObject<env> {
    /** The object's storage, which holds its connection or its app's prepared access keys. */
    #store = Store.durableObject(this.ctx.storage)
    /** The connections in the object's storage, which the first call creates. An alarm needs none. */
    #instance: InternalConnections.create.ReturnType | undefined
    /** The prepared access keys in the object's storage, one instance so its claims run in turn. */
    #prepared: InternalConnections.pending.ReturnType | undefined

    /** Deletes the expired entries. An alarm can fire more than once, which changes nothing. */
    alarm() {
      return this.#store.alarm()
    }

    get(options: connections.Call<InternalConnections.create.get.Options>) {
      return Rpc.wrap(() => this.#connections(options).get(options))
    }

    prepare(options: InternalConnections.pending.prepare.Options) {
      return Rpc.wrap(() => this.#pending().prepare(options))
    }

    read(options: InternalConnections.pending.read.Options) {
      return Rpc.wrap(() => this.#pending().read(options))
    }

    remove(options: InternalConnections.pending.read.Options) {
      return Rpc.wrap(() => this.#pending().remove(options))
    }

    // A stub's own `connect` opens a TCP socket, so the RPC method that connects has another name.
    resolve(
      options: connections.Call<InternalConnections.create.connect.Options>,
    ) {
      return Rpc.wrap(() => this.#connections(options).connect(options))
    }

    /**
     * Returns the connections of the API that the object's name holds. Without a `url` of
     * `config`, the connections use `tempoIdUrl`, the Tempo ID of the Worker's instance.
     */
    #connections(call: connections.Call<object>) {
      if (this.#instance) return this.#instance
      const { apiClientId, resource } = Rpc.parseConnectionName(
        this.ctx.id.name,
      )
      const configured = config(this.env, { clientId: apiClientId })
      this.#instance = InternalConnections.create(
        Accounts.create({
          ...configured,
          clientId: apiClientId,
          url: configured.url ?? call.tempoIdUrl,
        }).config,
        { resource, store: this.#store },
      )
      return this.#instance
    }

    /** Returns the prepared access keys of the app that the object's name holds. */
    #pending() {
      if (this.#prepared) return this.#prepared
      const { resource } = Rpc.parseConnectionName(this.ctx.id.name)
      this.#prepared = InternalConnections.pending(this.#store, { resource })
      return this.#prepared
    }
  }
}

export declare namespace connections {
  /**
   * The Durable Object class, whose instances serve the RPC methods of {@link Instance}. The
   * object of a connection serves `resolve` and `get`. The object of
   * an app serves `prepare`, `read`, and `remove`. The Worker's entry exports the class under the
   * name of its binding.
   */
  type Class<env> = new (
    ctx: never,
    env: env,
  ) => Workers.DurableObject<env> & Instance

  /** The RPC methods of an object, which `Connections.durableObject` calls. */
  type Instance = {
    /** Deletes the expired entries. */
    alarm: () => Promise<void>
    /** Returns the stored connection, or `undefined` without a live access key. */
    get: (
      options: Call<InternalConnections.create.get.Options>,
    ) => Promise<Rpc.Result<InternalConnections.Connection | undefined>>
    /** Generates an access key for a verified access key request of the object's app. */
    prepare: (
      options: InternalConnections.pending.prepare.Options,
    ) => Promise<Rpc.Result<InternalConnections.pending.prepare.ReturnType>>
    /** Returns the unexpired prepared access keys of the object's app. */
    read: (
      options: InternalConnections.pending.read.Options,
    ) => Promise<Rpc.Result<readonly InternalConnections.Pending[]>>
    /** Discards prepared access keys of the object's app. */
    remove: (
      options: InternalConnections.pending.read.Options,
    ) => Promise<Rpc.Result<void>>
    /** Returns the connection of a verified token. A stub's own `connect` opens a TCP socket. */
    resolve: (
      options: Call<InternalConnections.create.connect.Options>,
    ) => Promise<
      Rpc.Result<
        | InternalConnections.create.connect.ReturnType
        | InternalConnections.create.connect.Unclaimed
      >
    >
  }

  /**
   * The options of a connection's RPC method, with the Tempo ID of the Worker's instance, which
   * `Connections.durableObject` sends with each call.
   */
  type Call<options> = options & {
    /**
     * The `url` of the Worker's instance. The object's connections use it without a `url` of
     * `config`. Absent from a Worker of an earlier release.
     */
    tempoIdUrl?: string | undefined
  }

  /**
   * The API's configuration: the client authentication of its OAuth app, and its URLs. Without
   * `url`, the object uses the `url` of the Worker's instance.
   */
  type Config = Pick<
    Accounts.create.Options,
    'clientAssertion' | 'clientSecret' | 'fetch' | 'url'
  >
}

/**
 * Returns a Durable Object class that holds a backend's sessions on Cloudflare Workers: each
 * object holds the session of the session ID that names it. The `backend` plugin reaches the
 * objects through `Sessions.durableObject`. Every request of a session reaches one object, so
 * concurrent requests share one refresh. The object's storage holds the session, its pending
 * redirect, and its challenges through `Store.durableObject`. An object whose name holds an entry's
 * key in place of a session ID holds that entry of the plugin's `store`, such as a mark of a
 * registered access key. The object of each Tempo ID session's `sid` holds the index of its session
 * IDs, which a logout token reads. The object's `alarm` deletes expired entries, such as an abandoned
 * redirect. The object refreshes and revokes at Tempo ID.
 *
 * An object's name holds the app's client ID beside the session ID, so one class serves several
 * apps. `config` returns the configuration of the app `clientId` from the Worker's bindings, or a
 * promise of it, once in each object and never at module scope, and throws for an app that the
 * Worker does not serve. The object passes `clientId` itself. The object's first call awaits a
 * promise, and concurrent calls share it. A rejected promise leaves no configuration, so the next
 * call reads it again. Without `config`, the object uses the `url` and `scope` of the Worker's
 * instance, and no client authentication, as for an app whose origin is its client ID.
 *
 * A DPoP key binds the session's tokens only if the object holds the same DPoP key at each
 * refresh. The object can lose its memory at any time, so `config` imports a stored DPoP key,
 * which `Dpop.fromJwk` does asynchronously. The object refuses each call of a Worker's
 * instance whose `dpop` differs from the `dpop` of `config`, since the object signs each proof. A
 * call that ends a session passes, so the session's refresh token is still revoked.
 *
 * The Worker's Wrangler configuration binds the class with a SQLite migration:
 *
 * ```jsonc
 * {
 *   "durable_objects": {
 *     "bindings": [{ "class_name": "SESSIONS", "name": "SESSIONS" }],
 *   },
 *   "migrations": [{ "new_sqlite_classes": ["SESSIONS"], "tag": "v1" }],
 * }
 * ```
 *
 * @throws {Accounts.PendingNotFoundError} In an object, as the `backend` plugin's actions throw it.
 * The error reaches the Worker's call.
 * @throws {Accounts.RedirectUriRequiredError} In an object, from `start` without a `redirectUri`.
 * The error reaches the Worker's call.
 * @throws {Accounts.RequestError} In an object, as the `backend` plugin's actions throw it, and with
 * `invalid_dpop_proof` and status 400 for a Worker's instance whose `dpop` differs from the `dpop`
 * of `config`. The refusal reaches the Worker's call.
 *
 * @example
 * ```ts
 * import { Accounts } from 'accounts'
 * import { DurableObject, Sessions } from 'accounts/cloudflare'
 * import { Dpop } from 'accounts/internal'
 * import { backend } from 'accounts/plugins'
 *
 * type Env = {
 *   CLIENT_ID: string
 *   CLIENT_SECRET: string
 *   DPOP_KEY: string
 *   SESSIONS: Sessions.durableObject.Namespace
 * }
 *
 * export const SESSIONS = DurableObject.sessions(
 *   async (env: Env, options: { clientId: string }) => {
 *     if (options.clientId !== env.CLIENT_ID) throw new Error('Unknown app.')
 *
 *     return {
 *       clientSecret: env.CLIENT_SECRET,
 *       dpop: await Dpop.fromJwk(JSON.parse(env.DPOP_KEY)),
 *     }
 *   },
 * )
 *
 * // In each request of the Worker:
 * const accounts = Accounts.create({
 *   clientId: env.CLIENT_ID,
 *   clientSecret: env.CLIENT_SECRET,
 *   plugins: [backend({ sessions: Sessions.durableObject(env.SESSIONS) })],
 * })
 * ```
 */
export function sessions<env>(
  config: (
    env: env,
    options: { clientId: string },
  ) => sessions.Config | Promise<sessions.Config> = () => ({}),
): sessions.Class<env> {
  return class Sessions extends Workers.DurableObject<env> {
    /** The object's storage, which holds its session and its redirect in progress. */
    #store = Store.durableObject(this.ctx.storage)
    /** The configuration of `config`, which the first call reads and concurrent calls share. */
    #configured: Promise<sessions.Config> | undefined
    /** A session belongs to the transport origin, even when Workers differ on the public issuer. */
    #operations = new Map<
      string,
      ReturnType<typeof BackendSessions.operations>
    >()
    /**
     * The sessions in the object's storage, for each transport and issuer of a Tempo ID, which the first call of
     * the origin creates. Without a `url` of `config`, each Worker's `url` names the origin, so the
     * object never reads a session of one Worker's Tempo ID for a Worker of another. An alarm needs
     * none.
     */
    #instances = new Map<
      string,
      {
        /** The thumbprint of the DPoP key of `config`. Absent without one. */
        jkt: string | undefined
        sessions: BackendSessions.create.ReturnType
        /** The scope of the sessions: the `scope` of `config`, or the Worker's. */
        scope: string
        /** The Tempo ID of the sessions: the `url` of `config`, or the Worker's. */
        url: string
      }
    >()

    /** Deletes the expired entries. An alarm can fire more than once, which changes nothing. */
    alarm() {
      return this.#store.alarm()
    }

    complete(
      options: sessions.Call<{
        id: string
        tag?: string | undefined
        url: string
      }>,
    ) {
      return Rpc.wrap(async () =>
        Rpc.toWire(await (await this.#sessions(options)).complete(options)),
      )
    }

    discard(
      options: sessions.Call<{ id: string; issuedAt?: number | undefined }>,
    ) {
      return Rpc.wrap(() => this.#end({ ...options, revoke: false }))
    }

    end(options: sessions.Call<{ id: string; issuedAt?: number | undefined }>) {
      return Rpc.wrap(() => this.#end(options))
    }

    endSid(
      options: sessions.Call<{
        id: string
        issuedAt?: number | undefined
        revoke?: boolean | undefined
        sid: string
      }>,
    ) {
      return Rpc.wrap(async () => (await this.#unchecked(options)).end(options))
    }

    get(options: sessions.Call<{ id: string }>) {
      return Rpc.wrap(async () => {
        const session = await (await this.#sessions(options)).get(options)
        return session && Rpc.toWire(session)
      })
    }

    getItem(options: { key: string }) {
      return Rpc.wrap(() => this.#store.getItem(options.key))
    }

    headers(options: sessions.Call<BackendSessions.headers.Options>) {
      return Rpc.wrap(async () =>
        (await this.#sessions(options)).headers(options),
      )
    }

    issue(options: sessions.Call<BackendSessions.issue.Options>) {
      return Rpc.wrap(async () =>
        (await this.#sessions(options)).issue(options),
      )
    }

    close(options: sessions.Call<BackendSessions.close.Options>) {
      return Rpc.wrap(async () =>
        (await this.#unchecked(options)).close(options),
      )
    }

    link(options: sessions.Call<BackendSessions.link.Options>) {
      return Rpc.wrap(async () =>
        (await this.#unchecked(options)).link(options),
      )
    }

    // The holds of each key run one at a time, also of the instances of other isolates. A hold ends
    // when `hold` settles, or when the call of its isolate ends, which rejects `hold`.
    lock(options: { key: string }, hold: () => Promise<void>) {
      return Rpc.wrap(() => this.#store.lock!(options.key, () => hold()))
    }

    removeItem(options: { key: string }) {
      return Rpc.wrap(() => this.#store.removeItem(options.key))
    }

    save(
      options: sessions.Call<{
        id: string
        session: Rpc.Wire<BackendSessions.save.Options['session']>
        tag?: string | undefined
      }>,
    ) {
      return Rpc.wrap(async () =>
        (await this.#sessions(options)).save({
          id: options.id,
          session: Rpc.fromWire(options.session),
          tag: options.tag,
        }),
      )
    }

    setItem(options: {
      expiresAt?: number | undefined
      key: string
      value: unknown
    }) {
      const { expiresAt, key, value } = options
      return Rpc.wrap(() =>
        this.#store.setItem(
          key,
          value,
          expiresAt === undefined ? {} : { expiresAt },
        ),
      )
    }

    start(options: sessions.Call<sessions.start.Options>) {
      return Rpc.wrap(
        async () => (await this.#sessions(options)).start(options),
        {
          permissionsErrors: options.permissionsErrors,
        },
      )
    }

    /**
     * Redeems the callback of a sealed sign-in, whose state the Worker opened from its cookie, and
     * stores the session, in the same order with `end` as `complete`. The Worker built the sign-in
     * with its own Tempo ID and scope, so a `url` or `scope` of `config` that names another refuses.
     */
    redeem(
      options: sessions.Call<{
        id: string
        pending: Pending.WithoutAccessKey
        startedAt?: number | undefined
        tag?: string | undefined
        url: string
      }>,
    ) {
      return Rpc.wrap(async () => {
        const { scope, url } = await this.#configure(options)
        if (
          (options.tempoIdUrl !== undefined &&
            new URL(url).origin !== new URL(options.tempoIdUrl).origin) ||
          (options.scope !== undefined && scope !== options.scope)
        )
          throw new Accounts.RequestError({
            code: 'invalid_request',
            message:
              'Invalid configuration: a sealed sign-in started with another Tempo ID or scope than the configuration of the sessions. Set the same `url` and `scope` in both, or remove `secret`.',
            status: 400,
          })
        return Rpc.toWire(
          await (await this.#sessions(options)).complete(options),
        )
      })
    }

    take(options: sessions.Call<BackendSessions.take.Options>) {
      return Rpc.wrap(async () => (await this.#sessions(options)).take(options))
    }

    unlink(options: sessions.Call<BackendSessions.unlink.Options>) {
      return Rpc.wrap(async () =>
        (await this.#unchecked(options)).unlink(options),
      )
    }

    unlinkTag(
      options: sessions.Call<{ id: string; sid: string; tag: string }>,
    ) {
      return Rpc.wrap(async () =>
        (await this.#unchecked(options)).unlink({
          ids: [options.id],
          sid: options.sid,
          tag: options.tag,
        }),
      )
    }

    /**
     * Returns the sessions of the app that the object's name holds. Without a `url` of `config`,
     * the sessions use `tempoIdUrl`, the Tempo ID of the Worker's instance, and without a `scope`
     * of `config`, the `scope` of the Worker's instance. A configuration that rejects leaves no
     * instance, so the next call reads it again. Throws `invalid_dpop_proof` for a call whose `jkt`
     * names another DPoP key than the DPoP key of `config`, or a DPoP key that `config` lacks.
     */
    async #sessions(call: sessions.Call<object>) {
      const { jkt, sessions } = await this.#configure(call)
      // The object signs each proof of the session, so the Worker's DPoP key would bind no token.
      if (call.jkt !== undefined && call.jkt !== jkt)
        throw new Accounts.RequestError({
          code: 'invalid_dpop_proof',
          message: jkt
            ? 'Invalid DPoP key: the instance holds another DPoP key than the configuration of the sessions, which binds their tokens. Set the same `dpop` in both.'
            : 'Missing DPoP key: the configuration of the sessions holds no DPoP key, which binds their tokens. Set the `dpop` of the instance in it.',
          reason: 'invalid_dpop_proof',
          status: 400,
        })
      return sessions
    }

    /**
     * Ends the session, and returns its `sid` with the tag of its entry in the index of the `sid`,
     * which the stored session keeps, so the Worker removes only that entry. The tag is read with
     * the session that the end deletes, after a save or a callback in progress, so a session that
     * a sign-in saves under the ID later holds another tag, and its entry stays. Without a tag, as
     * for a session that an earlier release saved, the object returns nothing, and the entry stays
     * until a logout token of the `sid` drops it.
     */
    async #end(
      options: sessions.Call<{
        id: string
        issuedAt?: number | undefined
        revoke?: boolean | undefined
      }>,
    ): Promise<sessions.end.ReturnType> {
      const { id, issuedAt, revoke } = options
      const ended = await (
        await this.#unchecked(options)
      ).end_unlink({
        id,
        issuedAt,
        ...(revoke === undefined ? {} : { revoke }),
      })
      if (ended?.tag === undefined) {
        if (ended?.failure) throw ended.failure.error
        return undefined
      }
      return {
        ...(ended.failure ? { failed: true } : {}),
        sid: ended.sid,
        tag: ended.tag,
      }
    }

    /**
     * Returns the sessions of the configuration without the check of `jkt`, for the calls that end
     * a session or write the index of a `sid`. They sign no DPoP proof, so a Worker of another
     * DPoP key still revokes and deletes the sessions that it holds.
     */
    async #unchecked(call: sessions.Call<object>) {
      return (await this.#configure(call)).sessions
    }

    /**
     * Returns the sessions of the configuration at the call's Tempo ID, which the first call of its
     * origin creates. Later calls of the origin share them, so one instance refreshes each session.
     */
    async #configure(call: sessions.Call<object>) {
      const { scope, tempoIdUrl } = call
      const configured = await this.#config()
      const { clientId } = Rpc.parseName(this.ctx.id.name)
      // A `config` can name `scope` or `url` as `undefined`, such as from an unset binding, so
      // each falls back to the Worker's instance.
      const url = configured.url ?? tempoIdUrl
      const issuer = configured.issuer ?? call.issuer
      const origin = new URL(Accounts.from({ clientId, url }).url).origin
      const key = JSON.stringify([
        origin,
        issuer ? new URL(issuer).origin : origin,
      ])
      // No await follows the read, so concurrent calls of the origin share one instance.
      const existing = this.#instances.get(key)
      if (existing) return existing
      const operations =
        this.#operations.get(origin) ?? BackendSessions.operations()
      this.#operations.set(origin, operations)
      const auth = Accounts.create({
        ...configured,
        clientId,
        issuer,
        // The object outlives the call, so the revocation of an expired session delays no read.
        keySet: { defer: (promise) => this.ctx.waitUntil(promise) },
        scope: configured.scope ?? scope,
        url,
      }).config
      const instance = {
        jkt: configured.dpop && Dpop.thumbprint(configured.dpop),
        scope: auth.scope,
        // Each index lives in its own object, so `end` in a session object has none to update.
        sessions: BackendSessions.create(auth, {
          indexes: false,
          operations,
          store: this.#store,
        }),
        url: auth.url,
      }
      this.#instances.set(key, instance)
      return instance
    }

    /**
     * Returns the configuration of `config`, which the first call reads and concurrent calls share.
     * A rejected promise leaves no configuration, so the next call reads it again.
     */
    #config() {
      if (this.#configured) return this.#configured
      const configured = (async () => {
        const { clientId } = Rpc.parseName(this.ctx.id.name)
        return await config(this.env, { clientId })
      })().catch((error: unknown) => {
        this.#configured = undefined
        throw error
      })
      this.#configured = configured
      return configured
    }
  }
}

export declare namespace sessions {
  /**
   * The Durable Object class, whose instances serve the RPC methods of {@link Instance}. The
   * Worker's entry exports the class under the name of its binding. The Worker deploys the class
   * with the package, since an object of an earlier release lacks `discard`, `getItem`, `issue`,
   * `lock`, `removeItem`, `setItem`, and `take`.
   */
  type Class<env> = new (
    ctx: never,
    env: env,
  ) => Workers.DurableObject<env> & Instance

  /** The RPC methods of an object, which `Sessions.durableObject` calls. */
  type Instance = {
    /** Deletes the expired entries. */
    alarm: () => Promise<void>
    /** Redeems the callback of the session's redirect, and stores the session. */
    complete: (
      options: Call<{
        id: string
        /** The tag of the session's entry in the index of its `sid`, which `end` returns. */
        tag?: string | undefined
        url: string
      }>,
    ) => Promise<Rpc.Result<Rpc.Wire<BackendSessions.BackendSession>>>
    /**
     * Deletes the session without a revocation, for a session that Tempo ID ended. With `issuedAt`,
     * in milliseconds, a session whose tokens Tempo ID issued later stays. Returns the `sid` of the
     * deleted session, whose object holds the index that names it, and the tag of its entry there.
     * An object of an earlier release returns nothing.
     */
    discard: (
      options: Call<{ id: string; issuedAt?: number | undefined }>,
    ) => Promise<Rpc.Result<end.ReturnType>>
    /**
     * Revokes the session's refresh token, then deletes the session. With `issuedAt`, in
     * milliseconds, a session whose tokens Tempo ID issued later stays. Returns the `sid` of the
     * deleted session, as `discard` does.
     */
    end: (
      options: Call<{ id: string; issuedAt?: number | undefined }>,
    ) => Promise<Rpc.Result<end.ReturnType>>
    /**
     * Ends the session as `end`, or as `discard` with `revoke: false`, only while it names `sid`,
     * so a session of another `sid` stays. An object of an earlier release lacks it, and reads only
     * `id` from `end` and `discard`, so a call with `sid` throws there rather than end such a
     * session.
     */
    endSid: (
      options: Call<{
        id: string
        issuedAt?: number | undefined
        revoke?: boolean | undefined
        sid: string
      }>,
    ) => Promise<Rpc.Result<void>>
    /** Returns the session, after a refresh if necessary: a Tempo ID session, or a SIWE session. */
    get: (
      options: Call<{
        id: string
      }>,
    ) => Promise<
      Rpc.Result<
        | Rpc.Wire<BackendSessions.BackendSession | BackendSessions.SiweSession>
        | undefined
      >
    >
    /** Returns the value of the object's entry at `key`, or `undefined`. */
    getItem: (options: { key: string }) => Promise<Rpc.Result<unknown>>
    /** Returns the headers that send the session's access token, signed with the object's key. */
    headers: (
      options: Call<BackendSessions.headers.Options>,
    ) => Promise<Rpc.Result<Record<string, string> | undefined>>
    /**
     * Stores a challenge of the session: its SIWE sign-in's, or an approval's. The `siwe` plugin
     * stores each challenge with `issue` and spends it with `take`, in the object of its session
     * ID, so each challenge verifies once.
     */
    issue: (
      options: Call<BackendSessions.issue.Options>,
    ) => Promise<Rpc.Result<void>>
    /**
     * Closes the index of a `sid` at its logout token, in the object of the `sid`, and returns its
     * session IDs, which it keeps until `unlink` removes each.
     */
    close: (
      options: Call<BackendSessions.close.Options>,
    ) => Promise<Rpc.Result<readonly BackendSessions.Entry[]>>
    /**
     * Adds a session ID to the index of its `sid`. The object of the `sid`, which
     * `Rpc.indexName` names, holds the index.
     */
    link: (
      options: Call<BackendSessions.link.Options>,
    ) => Promise<Rpc.Result<BackendSessions.link.ReturnType>>
    /**
     * Calls `hold` once each earlier hold of `key` in the object settles, and resolves when
     * `hold` settles. A hold whose isolate ends releases the lock, since its call of `hold`
     * rejects.
     */
    lock: (
      options: { key: string },
      hold: () => Promise<void>,
    ) => Promise<Rpc.Result<void>>
    /** Deletes the object's entry at `key`. */
    removeItem: (options: { key: string }) => Promise<Rpc.Result<void>>
    /** Stores a session from a sign-in without a redirect, such as a SIWE session. */
    save: (
      options: Call<{
        id: string
        session: Rpc.Wire<BackendSessions.save.Options['session']>
        /** The tag of the session's entry in the index of its `sid`, which `end` returns. */
        tag?: string | undefined
      }>,
    ) => Promise<Rpc.Result<BackendSessions.save.ReturnType>>
    /**
     * Writes `value` at `key` in the object's storage, such as a mark of a registered access key.
     * An entry with `expiresAt`, in milliseconds, sets the alarm that deletes it.
     */
    setItem: (options: {
      expiresAt?: number | undefined
      key: string
      value: unknown
    }) => Promise<Rpc.Result<void>>
    /** Starts the session's redirect sign-in. */
    start: (
      options: Call<start.Options>,
    ) => Promise<Rpc.Result<{ id: string; url: string }>>
    /**
     * Redeems the callback of a sealed sign-in with its opened state, and stores the session. An
     * object of an earlier release lacks it, so the call throws.
     */
    redeem: (
      options: Call<{
        id: string
        pending: Pending.WithoutAccessKey
        /**
         * When the sign-in started, in milliseconds. An `end` of the ID since then ends the sign-in.
         * Absent, as from a Worker of an earlier release, any `end` of the ID ends it.
         */
        startedAt?: number | undefined
        /** The tag of the session's entry in the index of its `sid`, which `end` returns. */
        tag?: string | undefined
        url: string
      }>,
    ) => Promise<Rpc.Result<Rpc.Wire<BackendSessions.BackendSession>>>
    /** Deletes a challenge of the session, and returns it, once. */
    take: (
      options: Call<BackendSessions.take.Options>,
    ) => Promise<Rpc.Result<BackendSessions.Challenge | undefined>>
    /** Removes the session IDs that ended from the index of a `sid`, in the object of the `sid`. */
    unlink: (
      options: Call<BackendSessions.unlink.Options>,
    ) => Promise<Rpc.Result<void>>
    /**
     * Removes the entry of a session ID that holds `tag` from the index of a `sid`, in the object
     * of the `sid`. An object of an earlier release lacks it, and its `unlink` reads no `tag`, so
     * `end` calls this method instead, and keeps the entry when the call throws.
     */
    unlinkTag: (
      options: Call<{ id: string; sid: string; tag: string }>,
    ) => Promise<Rpc.Result<void>>
  }

  /**
   * The options of a session's RPC method, with the Tempo ID and the scopes of the Worker's
   * instance, which `Sessions.durableObject` sends with each call.
   */
  type Call<options> = options & {
    /** The Worker's public token issuer, unless the object configures its own. */
    issuer?: string | undefined
    /**
     * The thumbprint of the DPoP key of the Worker's instance (RFC 7638). The object refuses a call
     * that issues or uses tokens if `config` holds another DPoP key, or none. A call that ends a
     * session, or writes the index of a `sid`, passes. Absent without a DPoP key, and from a
     * Worker of an earlier release.
     */
    jkt?: string | undefined
    /**
     * The `scope` of the Worker's instance. The object's sessions use it without a `scope` of
     * `config`, so a sign-in requests the scopes of the Worker's instance. Absent from a Worker of
     * an earlier release.
     */
    scope?: string | undefined
    /**
     * The `url` of the Worker's instance. The object's sessions use it without a `url` of
     * `config`. Absent from a Worker of an earlier release.
     */
    tempoIdUrl?: string | undefined
  }

  /**
   * The app's configuration: the client authentication that only a backend holds, and its URLs.
   * Without `issuer`, `url` or `scope`, the object uses the Worker's corresponding setting.
   */
  type Config = Pick<
    Accounts.create.Options,
    | 'clientAssertion'
    | 'clientSecret'
    | 'dpop'
    | 'fetch'
    | 'issuer'
    | 'scope'
    | 'url'
  >

  namespace end {
    /**
     * The `sid` of the session that `end` or `discard` deleted, and the tag of its entry in the
     * index of the `sid`. Absent if the call deleted no session, or the object holds no tag.
     */
    type ReturnType =
      | {
          /**
           * Whether the storage failed to end the sign-in in progress, so the Worker throws once it
           * removed the entry. Absent without a failure.
           */
          failed?: true | undefined
          /** The Tempo ID session that the session named. */
          sid: string
          /** The tag that the Worker gave the session's entry at its save. */
          tag: string
        }
      | undefined
  }

  namespace start {
    /** The options of `start`, with the session ID. */
    type Options = BackendSessions.start.Options & {
      /** The session ID. */
      id: string
      /**
       * Whether the Worker reads an error of `Permissions` as a refusal, which keeps its class. A
       * Worker of an earlier release reads an unknown refusal as `Accounts.PendingNotFoundError`,
       * so without it, the object throws the error. Absent from a Worker of an earlier release.
       */
      permissionsErrors?: boolean | undefined
    }
  }
}
