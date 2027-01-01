/**
 * The contract of a plugin, which adds a namespace of actions to an instance, such as a sign-in
 * method. An app bundles only the plugins that it imports.
 * @module
 */
import type { KeyAuthorization } from 'ox/tempo'
import type * as Accounts from './Accounts.js'
import type * as AccountActions from './actions/account.js'
import type { Payment } from './internal/Payment.js'
import type {
  Change,
  ChangeOptions,
  Hold,
  Rotation,
  Status,
} from './internal/Session.js'
import type { Permissions } from './Permissions.js'
import type * as Session from './Session.js'

/** A plugin: its namespace's name, its actions, the configuration it sets, and its hooks. */
export type Plugin<
  id extends string = string,
  actions = unknown,
  members = unknown,
> = {
  /**
   * Builds the plugin's namespace on the instance, once, at `Accounts.create`. Absent, the plugin
   * adds no namespace.
   */
  actions?: ((context: Context) => actions) | undefined
  /**
   * Returns options of `Accounts.create` that the plugin sets, such as a platform's `store`. The options
   * that `Accounts.create` receives win over them, and a later plugin's win over an earlier one's.
   */
  config?: (() => Partial<Accounts.from.Options>) | undefined
  /**
   * Returns members that the plugin adds to the instance itself, such as the `react` plugin's
   * `useSession`, from the instance that the other plugins and the core build, and the context
   * that its actions receive. `Accounts.create` throws for a member whose name the instance holds.
   */
  extend?:
    | ((instance: Accounts.Accounts, context: Context) => members)
    | undefined
  /** Runs at the points of the instance's lifecycle. */
  hooks?:
    | {
        /**
         * Runs after a change sets a session, in the order of `plugins`. In a browser, it also runs
         * after another tab's sign-in sets a session where this instance held none or another user's.
         * A `session.reload` with `hooks` runs it for such a session too, such as at the `connect`
         * of the `tempoId` connector outside a page.
         */
        afterSignIn?:
          | ((context: Context, session: Session.Any) => Promise<void> | void)
          | undefined
        /**
         * Runs after `signOut`, in the order of `plugins`. In a browser, it also runs after another
         * tab's sign-out empties this instance's session. Another instance's sign-out on the same
         * store in the same process also runs it where a `device.signIn` is in progress, also where
         * this instance holds no session.
         */
        afterSignOut?: ((context: Context) => Promise<void> | void) | undefined
        /**
         * Runs at the start of `signOut`, in the order of `plugins`, while the instance ends the session.
         * `signOut` waits for it. It runs also when the sign-out rejects, such as for a revocation that
         * received no answer.
         */
        beforeSignOut?: ((context: Context) => Promise<void> | void) | undefined
        /**
         * Returns a challenge that signs the user in to the app, such as the `siwe` plugin's, for
         * `dialog.signIn` without `challenge`, and for `pay` without `account` while the instance
         * holds no session. The first plugin that returns one takes the call. Runs
         * within the click, so it starts no request.
         */
        challenge?: ((context: Context) => Challenge | undefined) | undefined
        /**
         * Runs at `pay`, in the order of `plugins`, before the payment page shows. In a frame, the
         * payment page loads in a hidden dialog while the plugin sends, and the dialog shows only
         * once no plugin sent the payment. Returns the
         * transaction of a payment that the plugin sent, such as with the session's access key.
         * Returns `undefined` for a payment that it did not send, which the next plugin takes,
         * and then the payment page. A rejection rejects `pay`.
         */
        pay?:
          | ((
              context: Context,
              payment: Payment,
            ) =>
              | Promise<
                  Pick<AccountActions.pay.ReturnType, 'transaction'> | undefined
                >
              | undefined)
          | undefined
        /**
         * Runs at each `session.get()`, in the order of `plugins`, before it reads the session,
         * such as to complete a redirect's callback through `context.session.change()`.
         */
        restore?: ((context: Context) => Promise<void>) | undefined
        /**
         * Runs in the call of `signOut`, before the first `beforeSignOut` hook, so the wait of
         * another plugin's hook never delays it. It starts work, such as a write to the store, and
         * returns without a wait. A throw skips the remaining hooks, as one of `beforeSignOut` does. The plugin's `beforeSignOut` waits for that work.
         */
        signOutStart?: ((context: Context) => void) | undefined
      }
    | undefined
  /**
   * The name of the plugin's namespace on the instance, such as `email`. It cannot be the name of a
   * member that every instance holds, such as `account`, `authorize`, `config`, `session`, or
   * `signOut`. A plugin whose `id` is one of `backend`, `device`, `dialog`, `email`, `passkey`, or
   * `redirect` counts as a sign-in plugin, so the instance receives no default `dialog` plugin.
   */
  id: id
  /** Runs once at `Accounts.create`, after the plugin's `actions`, such as to preload a frame. */
  setup?: ((context: Context) => void) | undefined
}

/**
 * A challenge that signs the user in to the app beside a Tempo ID sign-in or a payment: the message
 * that the account signs, and the verification of its signature, whose result the call returns as
 * `auth`.
 */
export type Challenge = {
  /**
   * Whether the guest key pair may sign the message, so a sign-in of an instance with `guest`
   * offers "Continue as guest" beside it. The guest account is a root Tempo Account, and `settle`
   * receives its P256 signature envelope. Defaults to `false`: the sign-in offers no guest.
   */
  guest?: boolean | undefined
  /**
   * Returns the message that the account signs on the chain of `chainId`, such as from the app's
   * challenge route. It runs after the dialog or the popup opens, and again for a sign-in that
   * retries outside the gesture. Its signal aborts once the call ends.
   */
  message: (options: Challenge.Options) => Promise<string>
  /**
   * Verifies the signature of the last message, such as at the app's verify route, and returns the
   * result, such as `{ token }`.
   */
  settle: (signed: Challenge.Signed) => Promise<Challenge.Result>
}

export declare namespace Challenge {
  /** The request of a challenge's message. */
  type Options = {
    /** The chain of the sign-in or the payment, which the message names. */
    chainId: number
    /** Aborts once the call ends. */
    signal: AbortSignal
  }

  /** The account's signature of the challenge's message. */
  type Signed = {
    /**
     * The proof of a sign-in with an access key, in place of the message's own signature: the
     * account signed the key authorization, whose witness is the message's EIP-191 hash. Absent
     * without an access key.
     */
    accessKey?:
      | {
          /** The access token of the same sign-in, which names the access key for the app. */
          accessToken: string
          /** The signed key authorization, in RPC format. */
          keyAuthorization: KeyAuthorization.Rpc
        }
      | undefined
    /** The Tempo Account that signed. */
    address: `0x${string}`
    /** The message that the account signed. */
    message: string
    /**
     * The account's signature of the message's EIP-191 hash, or, with `accessKey`, of the key
     * authorization.
     */
    signature: `0x${string}`
  }

  /** The verification's result, such as the app's `{ token }`. */
  type Result = {
    /** The app's token, for a verification that returns one. */
    token?: string | undefined
    readonly [key: string]: unknown
  }
}

/** What each of a plugin's functions receives from its instance. */
export type Context = {
  /**
   * Returns the instance's `accessKey` for a sign-in that names none, or `undefined` for an
   * instance without one, or for a sign-in without an access key.
   */
  accessKey: () => Permissions | undefined
  /**
   * Returns the access key of a sign-in of an instance without `accessKey` that names none: up to 5
   * OUSD for a day. `undefined` for an instance with `accessKey`, also `false`. A sign-in that no
   * page signs, such as a backend's, requests none.
   */
  defaultAccessKey: () => Permissions | undefined
  /** The instance's chain, which `switchChain` selects. */
  chain: {
    /**
     * The configured `chainId`, which `switchChain` never changes, such as the chain of a plugin's
     * single-chain options.
     */
    configured: number
    /** Returns the instance's chain ID. */
    get: () => number
    /**
     * Reads the stored selection once, and applies it. Rejects when the read fails, and the next
     * call reads again.
     */
    load: () => Promise<void>
    /**
     * Reads the chain ID that a new instance on the same store selects: the stored selection, else
     * the configured chain. It selects nothing. Rejects when the read fails.
     */
    stored: () => Promise<number>
    /** Calls `listener` at each change of the chain. Returns the function that unsubscribes. */
    subscribe: (
      listener: (chainId: number, previous: number) => void,
    ) => () => void
  }
  /**
   * Returns the challenge of the first plugin whose `challenge` hook returns one, or `undefined`
   * without one.
   */
  challenge: () => Challenge | undefined
  /**
   * The instance's configuration, which every action of `Actions` takes. Its `chainId` returns the
   * instance's chain at each read.
   */
  config: Accounts.Config
  /** The instance's session. */
  session: {
    /**
     * Returns the access token that the latest refresh after a refusal adopted, which Tempo ID did not
     * issue since the refusal, or `undefined` before one. A caller that an API refuses with it calls
     * `recover` with `last`.
     */
    adoption: () => string | undefined
    /**
     * Runs `fn`, an authorization of the browser's Tempo ID session, and holds the session's status at
     * `pending`, or at `reauthorizing` while it renews a saved session that expired.
     */
    authorize: <value>(
      fn: () => Promise<value>,
      options?: {
        /**
         * Whether the authorization waits for one of another instance on the store, such as another
         * tab's restore. A renewal that a transaction retries waits for none, so its request starts
         * at once. Defaults to `true`.
         */
        lock?: boolean | undefined
      },
    ) => Promise<value>
    /**
     * Begins a change to the session. The only way to change it: the change holds the race guard
     * and saves the session.
     */
    change: (options?: ChangeOptions) => Change
    /**
     * Reads the stored session again before the caller signs with the session, and sets it as
     * `reload` does. A change in the instance during the read, such as an overlapping reload's,
     * discards what it read, so the call reads again, up to 5 times. It then rejects with
     * `Session.ReloadDiscardedError`. A failed read keeps the instance's session.
     */
    confirm: (options?: {
      /** Whether an adoption runs the plugins' `afterSignIn` hooks, as for `reload`. Defaults to `false`. */
      hooks?: boolean | undefined
    }) => Promise<void>
    /**
     * Returns whether a callback inside an authorization is in progress, such as a plugin's
     * `restore` hook or a function `reauthorize`. A call in it that waits for the authorization
     * around it never settles. Absent, no callback is in progress.
     */
    delegating?: (() => boolean) | undefined
    /**
     * Revokes the refresh token of `session`, which no change saved, such as a renewal that a retry
     * discards, beside the caller. It ends no Tempo ID session. It waits for a sign-out with
     * `everywhere` of the instance, and sends nothing during another instance's logout, or after a
     * logout since the call, which ends the token. A revocation without an answer enters the
     * store's unanswered entry, so the next sign-out sends it again.
     */
    discard: (session: Session.Any) => void
    /**
     * Resolves once every sign-out that runs now settles, with its revocation and logout, with
     * whether one ran. Resolves at once with `false` without one. Never rejects. A plugin that
     * leaves the page, such as for a redirect, waits for it, since the page's departure aborts the
     * requests in flight.
     */
    ended: () => Promise<boolean>
    /**
     * Resolves once every sign-out that runs now empties the session, or settles without emptying
     * it, with whether one had not emptied it yet. It waits for no revocation or logout, so a
     * sign-in that started before the session emptied learns from `change.overtaken()` whether the
     * sign-out overtook it. Resolves at once with `false` without one. Never rejects.
     */
    emptied: () => Promise<boolean>
    /** Returns the session, without reading the store. */
    get: () => Session.Any | undefined
    /**
     * Marks a sign-in that leaves the page in the session hint of the instance's `hint` option. A
     * plugin that leaves the page for a sign-in calls it, so a page that needs the hint loads the
     * instance at the return, which removes the mark. Never throws. Absent, the instance keeps no
     * hint, such as without `hint`, or outside a page.
     */
    hint?: (() => void) | undefined
    /**
     * Runs `fn` while no other run of the same session's `exclusive` does, also in another tab of
     * a browser. `fn` receives the locks that the run holds, such as the store's own `lock`.
     */
    exclusive: <value>(fn: (hold: Hold) => Promise<value>) => Promise<value>
    /**
     * Reads the stored session once, and returns the session. `options.locked` marks a caller that
     * holds `exclusive`, so the empty write of an expired session takes no lock again.
     */
    load: (options?: {
      /** Leaves an expired session in the store instead of taking the lock to empty it. */
      expired?: 'keep' | undefined
      /** The lock hold of the caller's `exclusive` run, beside `locked`. */
      hold?: Hold | undefined
      locked?: boolean | undefined
      /** Runs only when this load starts the initial store read. */
      onRead?: (() => void) | undefined
    }) => Promise<Session.Any | undefined>
    /**
     * Resolves once every sign-out with `everywhere` of the instance that runs now settles, with
     * its logout. Resolves at once without one. Never rejects. A sign-in waits for it before the
     * request that starts a Tempo ID session, since the logout's response removes the browser's
     * session cookie, also the one of a sign-in that Tempo ID answered during the logout.
     */
    loggedOut: () => Promise<void>
    /**
     * The key of the saved session in the instance's `store`. It names the deployment, the app, the
     * configured chain, and the configured resource set, so a plugin's record of the session takes
     * it as the prefix of its own key.
     */
    name: string
    /**
     * Calls `listener` at each sign-out of the instance, once it emptied the session and before the
     * revocation's answer, also at another context's sign-out that this instance reads. It runs also
     * for a plugin whose actions another plugin builds, which runs no hooks. An error that
     * `listener` throws is dropped. Returns the function that unsubscribes.
     */
    onSignOut: (listener: () => void) => () => void
    /**
     * Reads the stored session once, as `load` does, and leaves the status as it is, so a page stays
     * `pending` until its own `session.get`. It shares a read that runs. Never rejects, and after a
     * failed read the next `load` reads again.
     */
    preload: () => Promise<void>
    /**
     * Resolves once every `session.get` and `authorize` call that runs now settles, with whether
     * one ran. A call that starts before the last one settles also counts. Resolves at once with
     * `false` without one. Never rejects.
     */
    reads: () => Promise<boolean>
    /**
     * Refreshes the session's tokens after an API refused `refusedToken`, which its request read at
     * `requestedAt`, as `session.fetch` does, and returns the session. The refresh sends no request
     * if the store holds tokens received after `requestedAt`, such as from a refresh of another
     * process. Tempo ID did not confirm the grant of those tokens since the refusal, so a caller
     * that an API refuses again calls once more with `last`. Overlapping calls with one refused
     * access token share one refresh. Rejects as `session.refresh` does.
     */
    recover: (options: {
      /**
       * Whether the refresh adopts no tokens that another context received before it, so Tempo ID
       * checks the grant of the session. Defaults to `false`.
       */
      last?: boolean | undefined
      /** The access token that the API refused. */
      refusedToken: string
      /** When the refused request read `refusedToken`, in milliseconds since the epoch. */
      requestedAt: number
    }) => Promise<{
      /** Whether Tempo ID issued the tokens of `session` to this refresh, after the refusal. */
      received: boolean
      /** The session after the refresh. Absent without a session. */
      session: Session.Any | undefined
    }>
    /**
     * Refreshes the session's tokens after Tempo ID refused its live access token, and returns the
     * session. The call joins a refresh in progress in the instance, which then sends no second
     * request, and `session.accessToken` joins this one. If a joined refresh resolves while the
     * session still holds `refreshToken`, the call starts a fresh refresh for `refreshToken`.
     * Rejects as `session.refresh` does.
     */
    refresh: (options: {
      /**
       * Runs under the lock right before the refresh's own tokens set the session, with the
       * committed session, so subscribers observe any synchronous effect it performs. Any returned
       * promise is awaited beside the commit's store writes. A joined refresh, a refresh that
       * returns stored tokens without a request, or a refresh that another change overtakes runs none.
       */
      after?: ((session: Session.Any) => Promise<void> | void) | undefined
      /**
       * Runs under the lock once the refresh sends a request, before the request. A rejection sends
       * no request, and the call rejects with it. A joined refresh runs none.
       */
      before?: (() => Promise<void>) | undefined
      /**
       * The refresh token that the refresh sends. If the session holds another one at the lock, such
       * as another user's, the call sends no request, and returns the session.
       */
      refreshToken: string
    }) => Promise<Session.Any | undefined>
    /**
     * Reads the stored session again, and returns the session. Sets the stored session when it is
     * the same user's with other tokens, such as after another tab's refresh. With `hooks`, an
     * adoption in place of no session, or another user's, runs the plugins' `afterSignIn` hooks,
     * for a caller that commits no session after it. Defaults to `false`.
     */
    reload: (options?: {
      /**
       * Whether an adoption runs the plugins' `afterSignIn` hooks, or a function that decides it from the
       * adopted session, for a caller that commits a session after some adoptions only. Defaults
       * to `false`.
       */
      hooks?: boolean | ((session: Session.Any) => boolean) | undefined
      /**
       * Receives the session that the store held at the read, also one that the reload does not set.
       * Never runs without a read, or when the read fails.
       */
      onStored?: ((session: Session.Any | undefined) => void) | undefined
      /**
       * The store's refresh token rotations, as `rotations` reads them beside the reload. If they
       * show the adopted session as the successor of the dropped refresh token, the adoption
       * revokes nothing, and takes no lock. Absent, the adoption reads them under the lock.
       */
      rotations?: Promise<readonly Rotation[] | undefined> | undefined
      /**
       * The `performance.now()` at the start of the caller's call. If the instance took in a read of
       * the store that started since then, the reload reads nothing more. Absent, the reload reads.
       */
      since?: number | undefined
    }) => Promise<Session.Any | undefined>
    /**
     * Returns the saved session whose access key expired, which the next authorization in this
     * instance renews. `undefined` after a change sets a session, and after a sign-out. The store
     * does not hold it, so a later instance on the same store holds none.
     */
    renewing: () => Session.Any | undefined
    /**
     * Reads the session that the store holds, without setting it. Unlike `reload`, it returns a copy
     * of the instance's tokens too, such as one that another instance on the store saved with the
     * Tempo Account that its read returned. Resolves `undefined` without a stored session, and for
     * a record that the library cannot decode. Rejects only when the store's read fails.
     */
    stored: () => Promise<Session.Any | undefined>
    /**
     * Returns the last refresh token that `entries` record for the lineage of `refreshToken`.
     * Resolves `refreshToken` itself without a completed rotation. So it does when the store queues
     * the last one for the next sign-out, or fails to show its queue. Never rejects.
     */
    successor: (options: {
      /** The store's refresh token rotations, or `undefined` after a failed read. */
      entries: readonly Rotation[] | undefined
      /** The refresh token of the stored session. */
      refreshToken: string
    }) => Promise<string>
    /**
     * Reads the store's refresh token rotations, which a change with `sent` takes as its
     * `rotations`, so the read runs beside the read of the token. Resolves `undefined` when the
     * read fails. Never rejects.
     */
    rotations: (options?: {
      /**
       * Whether the read lands in a conditional write of the list that it read, so it returns the
       * list that the latest write left. Resolves `undefined` for a store without `update`.
       * Defaults to `false`.
       */
      latest?: boolean | undefined
    }) => Promise<readonly Rotation[] | undefined>
    /**
     * Resolves once every authorization that runs now, through `authorize`, settles, with whether one
     * ran. Resolves at once with `false` without one. Never rejects.
     */
    settled: () => Promise<boolean>
    /**
     * Resolves with whether a sign-out without `everywhere`, or one with it that rejects or whose
     * logout has no answer yet, followed the last sign-in, in this instance or in another one on the
     * same store. A logout without an answer includes one that a reload interrupted, until the next
     * sign-in. Such a sign-out can keep the browser's Tempo ID session, so a plugin that acts on that session, such as
     * `passkey.register`, refuses while it resolves `true`. While a sign-out runs in the instance,
     * resolves with `true`. After it, the call reads the store, and sets the session of another
     * instance's later sign-in, which runs `afterSignIn`. Never rejects.
     */
    signedOut: () => Promise<boolean>
    /** Returns the number of sign-outs started, or no version while a sign-out or its hooks run. */
    signOutVersion?: (() => number | undefined) | undefined
    /**
     * The session's status, as `accounts.session.status` returns it: `pending` before the instance
     * reads its saved session, and while a sign-in runs.
     */
    status: Status
    /**
     * Deletes the stored signed-out mark, as a sign-in does, for a sign-in that leaves the page,
     * such as `redirect.login`. The instance keeps its own copy until the page leaves. Never rejects.
     */
    unmark: () => Promise<void>
    /**
     * Returns whether no read of the stored session started yet, and no change set the session. The
     * caller's next `load` or `session.get` then starts the read, so it returns the store's latest
     * copy, and the caller needs no `reload`.
     */
    unread: () => boolean
  }
}

/**
 * Instantiates a {@link Plugin}, which adds a namespace of actions to an instance, and returns it
 * as it was given. It keeps its `id` and actions as literal types, so the instance's type holds
 * `accounts[id]`. The built-in plugins of `accounts/plugins` use it. An app writes a plugin of its
 * own for actions that share the instance's configuration and session, or for hooks at the
 * instance's sign-in and sign-out.
 *
 * @example
 * ```ts
 * import { Accounts, Plugin, Session } from 'accounts'
 *
 * function profile() {
 *   return Plugin.from({
 *     actions: (context) => ({
 *       // A `local` plugin's session names no user.
 *       email: () => context.session.get()?.user?.email,
 *     }),
 *     extend: (instance) => ({ clientIdOf: () => instance.config.clientId }),
 *     hooks: {
 *       afterSignIn: (context, session) => {
 *         if (Session.tempoId(session)) analytics.identify(session.user.id)
 *       },
 *     },
 *     id: 'profile',
 *     setup: (context) => void fetch(new URL('/health', context.config.url)),
 *   })
 * }
 *
 * const accounts = Accounts.create({ plugins: [profile()] })
 * const email = accounts.profile.email()
 * ```
 */
export function from<
  const id extends string,
  actions = unknown,
  members = unknown,
>(plugin: Plugin<id, actions, members>): Plugin<id, actions, members> {
  return plugin
}

/** The namespaces that `plugins` add to an instance, one for each plugin, by its `id`. */
export type Namespaces<plugins extends readonly Plugin[]> = {
  [
    plugin in plugins[number] as unknown extends ActionsOf<plugin>
      ? never
      : plugin['id']
  ]: ActionsOf<plugin>
}

/** The actions of `plugin`, or `unknown` for a plugin without actions. */
type ActionsOf<plugin> =
  plugin extends Plugin<string, infer actions> ? actions : never

/** The members that `plugins` add to an instance itself, through `extend`. */
export type Members<plugins extends readonly Plugin[]> = Intersection<
  MembersOf<plugins[number]>
>

/** The members of `plugin`, or `never` for a plugin without members. */
type MembersOf<plugin> =
  plugin extends Plugin<string, unknown, infer members>
    ? unknown extends members
      ? never
      : members
    : never

/** The intersection of the members of a union. */
type Intersection<union> = [union] extends [never]
  ? unknown
  : (union extends unknown ? (value: union) => void : never) extends (
        value: infer intersection,
      ) => void
    ? intersection
    : never

/**
 * An entry of `Accounts.create`'s `plugins`: a plugin, a list of entries, such as a preset that
 * combines plugins, or a falsy value, which adds nothing, as `enabled && email()` returns. A preset
 * is a function that returns a list of plugins, as Vite's plugins do. `Accounts.create` flattens
 * each list in order. The `expo` preset returns a plugin whose `config` sets the store and the
 * redirect URI, and the `redirect` plugin.
 *
 * @example
 * ```ts
 * import { Accounts, Plugin } from 'accounts'
 * import { redirect, viem } from 'accounts/plugins'
 *
 * const preset = (options: { redirectUri: string }) => [
 *   Plugin.from({
 *     config: () => ({ redirectUri: options.redirectUri }),
 *     id: 'preset',
 *   }),
 *   redirect(),
 * ]
 *
 * const accounts = Accounts.create({ plugins: [preset({ redirectUri }), viem()] })
 * ```
 */
export type Option = Plugin | false | null | undefined | readonly Option[]

/** The plugins of `options`, flattened in order, without the falsy entries. */
export type Flatten<options extends readonly unknown[]> =
  options extends readonly []
    ? readonly []
    : options extends readonly [infer head, ...infer tail]
      ? readonly [
          ...(head extends readonly unknown[]
            ? Flatten<head>
            : head extends Plugin
              ? readonly [head]
              : readonly []),
          ...Flatten<tail>,
        ]
      : options extends readonly (infer entry)[]
        ? readonly Extract<entry, Plugin>[]
        : readonly []

/** Returns the plugins of `options`, flattened in order, without the falsy entries. */
export function flatten(options: readonly Option[]): readonly Plugin[] {
  return options.flatMap((option) => {
    if (!option) return []
    if (Array.isArray(option)) return flatten(option as readonly Option[])
    return [option as Plugin]
  })
}
