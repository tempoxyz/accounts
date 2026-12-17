/**
 * The plugin of sign-in in a dialog on the page, a frame of Tempo ID's sign-in, or in a popup.
 * @module
 */
/* istanbul ignore file -- Each action needs a browser window, for the dialog or the popup. */
import * as Accounts from '../Accounts.js'
import type * as AccountActions from '../actions/account.js'
import * as DialogActions from '../actions/dialog.js'
import * as Api from '../internal/Api.js'
import * as PopupWindow from '../internal/PopupWindow.js'
import * as FrameTrust from '../internal/FrameTrust.js'
import type * as Funding from '../internal/Funding.js'
import * as Handler from '../internal/Handler.js'
import * as Mount from '../internal/Mount.js'
import type { PageSession } from '../internal/handlers/Backend.js'
import * as Popup from '../internal/Popup.js'
import * as SignIn from '../internal/SignIn.js'
import * as Plugin from '../Plugin.js'
import * as Session from '../Session.js'
import {
  type ActorRefFrom,
  createActor,
  assign,
  type DoneActorEvent,
  enqueueActions,
  type ErrorActorEvent,
  fromPromise,
  setup,
  type SnapshotFrom,
  spawnChild,
  stopChild,
  waitFor,
} from 'xstate'

/**
 * The time in milliseconds after the preload's read settles for which the first `session` call takes
 * its result, since a sign-out or a sign-in through the app's own routes changes the session.
 */
const heldFor = 10_000

/**
 * Returns the plugin of sign-in on Tempo ID's pages without leaving the app's page. It adds
 * `dialog.callback`, `dialog.signIn`, and `dialog.signMessage`, and `dialog.updateAccessKey` and
 * `dialog.revokeAccessKey`, which open Tempo ID's
 * [approval pages](https://github.com/tempoxyz/id/blob/main/docs/access-keys.md#approval-pages-in-a-frame)
 * of the app's own access key in the same dialog, and `dialog.session`, which returns the session
 * that the page shows. By default, the sign-in shows Tempo ID's
 * [embedded sign-in](https://github.com/tempoxyz/id/blob/main/docs/embedded-sign-in.md) in a dialog
 * on the page. With `mode: 'popup'`, it runs the redirect sign-in in a popup window instead. The
 * user approves the access key on Tempo ID's page, so its limits may exceed the
 * [headless ceiling](https://github.com/tempoxyz/id/blob/main/docs/permissions.md#headless-ceiling).
 *
 * A browser page without a session, or with an expired one, loads the dialog's frame, hidden, as
 * the instance is created, so the first sign-in shows at once. Every page without `backend` loads it
 * once its session ends. A page without a saved session that an authorization in progress restores
 * loads none, nor does one whose expired session that authorization renews, such as at the mount
 * of `react`, since the renewal shows no sign-in. With `backend`, the page reads `GET {backend}/auth/session` once, and loads the frame
 * only if the backend holds no session for its cookie, or the read fails. The plugin sees no end of
 * a backend's session, so a sign-in after a sign-out without a reload loads the frame at the click. A
 * browser without IntersectionObserver v2 loads it on every page, since it frames the sign-in and
 * the approval pages, such as the payment's, only for an app that the loaded frame reports as
 * trusted. With `preload: false` or `mode: 'popup'`, no
 * page loads it. A page on `http:`, such as `http://localhost`, loads none either, and each sign-in
 * there runs in a popup, unless Tempo ID is on `http:` itself. The page must be on the redirect
 * URI's origin, since the callback reaches only a page of that origin.
 *
 * Without `backend`, a page that loads the frame for a sign-in also loads the code of the sign-in's
 * request, so the click sends the request without a script load. An offline page loads no code.
 *
 * An instance without a sign-in plugin receives this plugin with its default options. Its code then
 * loads on demand, so `Accounts.create()` alone offers `accounts.dialog.signIn()`.
 *
 * @example
 * ```ts
 * import { Accounts } from 'accounts'
 * import { dialog } from 'accounts/plugins'
 *
 * const accounts = Accounts.create({ plugins: [dialog()] })
 *
 * button.onclick = () => accounts.dialog.signIn()
 * ```
 */
export function dialog<const options extends dialog.Options = {}>(
  options: options = {} as options,
) {
  return create(options)
}

/**
 * Pre-computed state handed synchronously from the lazy default-dialog wrapper into the loaded
 * `dialog` plugin without mutating or cloning the caller's parameters object.
 */
export type Handoff = {
  /** Pre-resolved access key for `signIn`, avoiding re-running an `accessKey` callback. */
  accessKey?: { value: ReturnType<typeof SignIn.accessKey> } | undefined
  /** Popup opened synchronously in the user gesture while the default dialog chunk loaded. */
  reserved?: PopupWindow.Reserved | undefined
}

/**
 * Creates the `dialog` plugin with an optional instance-private handoff from the lazy
 * default-dialog wrapper.
 */
export function create<const options extends dialog.Options = {}>(
  options: options = {} as options,
  takeHandoff?: () => Handoff | undefined,
) {
  const { backend, crossOriginOpenerPolicy, par, preload = true } = options
  const popup = options.mode === 'popup'
  // One configuration with `par` for each instance, so its actions and its hooks share the state
  // that the actions keep by configuration, such as the preloaded frame.
  const configs = new WeakMap<
    Plugin.Context['config'],
    Plugin.Context['config']
  >()
  // The page's sign-ins in progress of each instance, with whether a completed change overtook each.
  const pending = new WeakMap<Plugin.Context['config'], Set<Entry>>()
  // The preload of each instance with `backend`, whose read a sign-in cancels.
  const preloading = new WeakMap<
    Plugin.Context['config'],
    machines.preload.Actor
  >()
  // The machine of each instance with `backend` that runs its sign-ins and `session` reads.
  const backends = new WeakMap<
    Plugin.Context['config'],
    machines.backend.Actor
  >()

  /** Returns the machine of the instance's sign-ins and `session` reads through `backend`. */
  function backendOf(
    context: Plugin.Context,
    options: { backend: string | true },
  ) {
    const existing = backends.get(context.config)
    if (existing) return existing

    const actor = createActor(
      machines.backend.provide({
        actors: {
          read: machines.read.provide({
            actors: {
              read: fromPromise(({ signal }) =>
                pageSession(configOf(context), {
                  backend: options.backend,
                  signal,
                }),
              ),
            },
          }),
        },
      }),
    ).start()
    backends.set(context.config, actor)
    return actor
  }

  /** Aborts each sign-in of the instance that a completed sign-out overtook, which closes its dialog. */
  function abort(context: Plugin.Context) {
    for (const entry of pending.get(context.config) ?? [])
      if (entry.overtaken())
        entry.controller.abort(new Accounts.SupersededError())
  }
  /** Returns whether a browser page loads the frame of the next sign-in before it starts. */
  const preloads = () => !popup && preload && typeof document !== 'undefined'
  /**
   * Returns the redirect URI of a sign-in through `backend`, the backend's callback route, or
   * `undefined` without `backend`. Outside a page, the route has no origin, so it returns
   * `undefined`, and the action throws its `PageRequiredError`.
   */
  const backendRedirectUri = (config: Plugin.Context['config']) => {
    if (backend === undefined) return undefined
    if (config.redirectUri === undefined && typeof document === 'undefined')
      return undefined
    const basePath = backend === true ? Handler.basePath : backend
    return (
      config.redirectUri ??
      `${window.location.origin}${basePath.replace(/\/+$/, '')}${Handler.authPath}/callback`
    )
  }
  /** Returns the instance's configuration, with `par` when the plugin sets it. */
  function configOf(context: Plugin.Context) {
    if (par === undefined) return context.config
    const found = configs.get(context.config)
    if (found) return found
    // The copy keeps the getter of `chainId`, so it follows `switchChain`.
    const config = Object.assign(
      Object.defineProperties(
        {},
        Object.getOwnPropertyDescriptors(context.config),
      ) as typeof context.config,
      { par },
    )
    configs.set(context.config, config)
    // `accounts.pay` approves with the instance's configuration, and the copy holds the preloaded
    // frame, so the instance's configuration reads the copy's trust.
    FrameTrust.register(context.config, {
      read: () => FrameTrust.read(config),
    })
    return config
  }

  return Plugin.from({
    actions: (context) => {
      const config = configOf(context)
      /**
       * Returns the access key that an approval names, with its account and chain. Each absent
       * member takes the session's access key on the named chain, or of the named access key, from
       * `accessKey` or `accessKeys`, of `session`. The session's own access key is the default.
       */
      const target = (
        session: Session.Any | undefined,
        parameters: dialog.AccessKeyTarget,
      ) => {
        const entries = [
          session?.accessKey,
          ...(session?.accessKeys ?? []),
        ].filter(
          (entry) =>
            entry !== undefined &&
            (parameters.accessKey === undefined ||
              entry.keyAuthorization.keyId.toLowerCase() ===
                parameters.accessKey.toLowerCase()) &&
            (parameters.account === undefined ||
              entry.account.toLowerCase() === parameters.account.toLowerCase()),
        )
        // The access key is the one on the given chain, or on the instance's. A named access key on
        // no such chain is its only entry. One on several other chains resolves to none, so the
        // approval names the instance's chain, which Tempo ID refuses, and changes no other chain.
        const entry =
          entries.find(
            (entry) =>
              Number(entry!.chainId) === (parameters.chainId ?? config.chainId),
          ) ??
          (parameters.chainId === undefined &&
          parameters.accessKey !== undefined &&
          entries.length === 1
            ? entries[0]
            : undefined)
        const accessKey = parameters.accessKey ?? entry?.keyAuthorization.keyId
        const account = parameters.account ?? entry?.account
        const chainId =
          parameters.chainId ??
          (entry ? Number(entry.chainId) : undefined) ??
          config.chainId
        if (accessKey && account) return { accessKey, account, chainId }
        const { status } = context.session.status.get()
        if (status === 'pending' || status === 'reauthorizing')
          throw new Accounts.SignedOutError({ pending: true })
        if (session && !Session.expired(session))
          throw new Accounts.AccessKeyRequiredError()
        throw new Accounts.SignedOutError()
      }
      /**
       * Drops the private key of the session's access key that an approval revoked, and keeps the
       * access key as data. So the next transaction
       * sends the node nothing that it refuses, and the store keeps no private key that signs
       * nothing. The access key keeps its `lifetime`, so no renewal requests a longer one. After its
       * expiry, the renewal refuses it with `missing_key`, since the session keeps no signer of it.
       * The access key of another account or chain, such as one that the app's server holds, changes
       * no session.
       */
      const drop = async (revoked: {
        accessKey: string
        account: string
        chainId: number
      }) => {
        // A call that names its access key in full reads no session before the revocation, so the
        // stored session can still be loading.
        const session = context.session.get() ?? (await context.session.load())
        // A guest session holds no access key.
        if (!session || Session.guest(session)) return
        const strip = <entry extends Session.Any['accessKey']>(
          entry: entry,
        ) => {
          if (
            !entry ||
            Number(entry.chainId) !== revoked.chainId ||
            entry.account.toLowerCase() !== revoked.account.toLowerCase() ||
            entry.keyAuthorization.keyId.toLowerCase() !==
              revoked.accessKey.toLowerCase()
          )
            return entry
          const { keyPair: _keyPair, privateKey: _privateKey, ...data } = entry
          return data as entry
        }
        const accessKeys = session.accessKeys?.map(strip)
        const next = {
          ...session,
          accessKey: strip(session.accessKey),
          ...(accessKeys ? { accessKeys } : {}),
        }
        if (
          next.accessKey === session.accessKey &&
          accessKeys?.every((entry, i) => entry === session.accessKeys![i]) !==
            false
        )
          return
        await context.session.change({ update: true }).commit(next)
      }
      /**
       * Returns the stored session, which no call has read yet, for an approval that does not name its
       * access key, account, and chain. A call with a loaded session never awaits it, so it opens its popup
       * within the click.
       */
      const sessionOf = async (parameters: dialog.AccessKeyTarget) => {
        if (
          parameters.accessKey &&
          parameters.account &&
          parameters.chainId !== undefined
        )
          return undefined
        return await context.session.load()
      }
      /**
       * Returns the mode of an approval: the given one, or the plugin's. A page that severs the popup's
       * handle defaults to the frame, since a popup's approval there never posts its result.
       */
      const modeOf = (mode: 'iframe' | 'popup' | undefined) =>
        mode ?? (popup && !crossOriginOpenerPolicy ? 'popup' : 'iframe')

      /** The implementation of `signIn`, whose overloads `dialog.signIn.Fn` declares. */
      async function signIn(
        parameters: dialog.signIn.Parameters<options> = {},
      ): Promise<unknown> {
        const handoff = takeHandoff?.()
        const reserved = handoff?.reserved ?? PopupWindow.read(parameters)
        let handed = false
        if (backend !== undefined) {
          let coordinator: machines.backend.Actor | undefined
          try {
            const { method, mode, signal } = parameters as dialog.signIn.Backend
            // The sign-in changes the backend's session, so the preload releases its read, and a later
            // `session` reads it again.
            preloading.get(context.config)?.send({ type: 'signIn.start' })
            // The machine cancels each `session` read, and refuses new ones until the sign-in ends.
            coordinator = backendOf(context, { backend })
            coordinator.send({ type: 'signIn.start' })
            const next = PopupWindow.attach(
              {
                backend,
                crossOriginOpenerPolicy,
                method,
                mode: mode ?? (popup ? 'popup' : 'iframe'),
                signal,
              },
              reserved,
            )
            handed = true
            return await DialogActions.signIn(config, next)
          } finally {
            if (!handed) reserved?.popup.close()
            coordinator?.send({ type: 'signIn.end' })
          }
        }

        // Without `backend`, the parameters are the page's own.
        const page: dialog.signIn.WithPage = parameters
        const change = context.session.change()
        // The sign-in registers before its first await, so a sign-out here or in another tab closes
        // its dialog once that sign-out completes, before the user approves a sign-in that the commit
        // would discard.
        const controller = new AbortController()
        const entry: Entry = {
          controller,
          held: { status: 'restoring' },
          overtaken: change.overtaken,
        }
        // An authorization of the instance that runs as the sign-in starts, such as a restore at a
        // page load, can set a session. That session closes no dialog that the user opened during
        // it, and a later refresh of it closes none either. The first read of the store is no
        // authorization, so the entry reads the session through `load`, which waits for that read.
        // An expired session that the next authorization renews holds the same user.
        void (async () => {
          await context.session.settled()
          const session = await context.session
            .load()
            .catch(() => context.session.get())
          entry.held = {
            session: session ?? context.session.renewing(),
            status: 'settled',
          }
        })()
        const entries = pending.get(context.config) ?? new Set()
        pending.set(context.config, entries.add(entry))
        try {
          // A plugin's challenge, such as the `siwe` plugin's, signs the user in to the app too. Its
          // message arrives after the dialog or the popup opens.
          const source =
            page.challenge === undefined ? context.challenge() : undefined
          const accessKey = handoff?.accessKey
            ? handoff.accessKey.value
            : SignIn.accessKey(context, page.accessKey, {
                challenge: page.challenge !== undefined || source !== undefined,
              })
          let message: string | undefined
          const next = PopupWindow.attach(
            {
              accessKey,
              challenge: source
                ? async (signal) =>
                    (message = await source.message({
                      chainId: context.config.chainId,
                      signal,
                    }))
                : page.challenge,
              crossOriginOpenerPolicy,
              // The plugin's challenge comes from the app's server, so the dialog shows at the click.
              deferred: source !== undefined,
              funding: page.funding,
              // The guest key pair signs a plugin's challenge that accepts it, so an instance with
              // `guest` offers a guest with it too. Otherwise, the request decides the offer itself.
              ...(source?.guest ? { guest: true } : {}),
              loginHint: page.loginHint,
              mode: page.mode ?? (popup ? 'popup' : 'iframe'),
              organization: page.organization,
              resource: page.resource,
              // Each ID token needs `openid` and `email`, so the call's scopes add to the instance's,
              // as the device grant's do.
              scope:
                page.scope === undefined
                  ? undefined
                  : [
                      ...new Set([
                        ...context.config.scope.split(' '),
                        ...page.scope.split(' '),
                      ]),
                    ]
                      .filter(Boolean)
                      .join(' '),
              // A sign-out cancels only the wait for the approval. Tokens that Tempo ID issued before
              // it reach the commit, whose cleanup of the overtaken change revokes them.
              cancel: controller.signal,
              signal: page.signal,
            },
            reserved,
          )
          handed = true
          const result = await DialogActions.signIn(config, next).catch(
            (error: unknown) => {
              // A sign-in that a sign-out cancelled received no tokens, and that sign-out ended the
              // session already, so it fails without the cleanup of an overtaken change, which would
              // send a second logout after a sign-out with `everywhere`.
              if (
                controller.signal.aborted &&
                error === controller.signal.reason
              )
                throw error
              // The user selected "Continue as guest", which issues no tokens.
              if (SignIn.guestSelected(context, error)) return undefined
              return change.fail(error)
            },
          )
          if (!result)
            return await SignIn.guest(context, {
              // The end of the sign-in aborts a request of the message that is still pending, so
              // a guest that the page selected before the message arrived requests it again.
              // Tempo ID's frame holds the choice until the message arrives, and a popup opens
              // with it.
              challenge: source?.guest
                ? {
                    message: async () =>
                      message ??
                      (await source.message({
                        chainId: context.config.chainId,
                        signal: page.signal ?? new AbortController().signal,
                      })),
                    settle: (signed) => source.settle(signed),
                  }
                : undefined,
              change,
              signal: page.signal,
            })
          const session = SignIn.toSession(result)
          // A refused verification fails the sign-in, and revokes the refresh token that no change
          // saves.
          const auth =
            source &&
            (await source
              .settle({
                // With an access key, the account signs the key authorization, whose witness binds
                // the message, in the same passkey prompt.
                ...(session.accessKey && session.accessToken
                  ? {
                      accessKey: {
                        accessToken: session.accessToken,
                        keyAuthorization: session.accessKey.keyAuthorization,
                      },
                    }
                  : {}),
                address: session.address!,
                message: message!,
                signature: session.challengeSignature!,
              })
              .catch((error: unknown) => {
                context.session.discard(session)
                return change.fail(error)
              }))
          // The caller's signal also ends the verification, after which the call sets no session.
          if (page.signal?.aborted) {
            context.session.discard(session)
            return change.fail(page.signal.reason)
          }
          await change.commit(session)
          return auth ? { ...session, auth } : session
        } finally {
          if (!handed) reserved?.popup.close()
          entries.delete(entry)
        }
      }

      return {
        /**
         * Completes a popup's sign-in on the page of the redirect URI, and closes the popup.
         * Returns whether the page was the callback of a popup. Tempo ID's page in the popup posts
         * the callback to the opening page itself, so only an app whose page sends
         * `Cross-Origin-Opener-Policy: same-origin` needs it.
         *
         * The page reads the sign-in's item from IndexedDB, which every window of the origin
         * shares, whatever the instance's `store`, such as `Store.memory`. The item stays in the
         * instance's `store` too, and the page reads both. So IndexedDB that is missing, refuses
         * the item, or stalls fails no sign-in.
         *
         * @example
         * ```ts
         * if (await accounts.dialog.callback()) return
         * ```
         */
        callback: async (): Promise<boolean> => DialogActions.callback(config),
        /**
         * Revokes the app's own access key on Tempo ID's approval page, in the dialog or, with
         * `mode: 'popup'`, in a popup window. The account's owner signs on the page, a passkey
         * included. Returns the hash of the revoking transaction, or `null` for an access key that
         * the chain held revoked already. Defaults to the session's access key, and takes
         * `accessKey`, `account`, and `chainId` for another of the app's access keys, such as one
         * that the app's server holds. Call it in a click handler, since a popup opens only within
         * the gesture. If the session holds the revoked access key, the call drops its private key
         * and keeps it as data. On a page, a later
         * transfer then opens Tempo ID's payment page, and sends the node no transaction first.
         *
         * It runs `Actions.account.revokeAccessKey` with `mode: 'iframe'` or `mode: 'popup'`. A
         * frame without a Tempo ID session, or one that the app's page covers, offers a popup,
         * which opens from the user's click. A page that sends
         * `Cross-Origin-Opener-Policy: same-origin` severs its handle to the popup. A popup's call
         * there stays pending until `signal` aborts, as `funding.open` does.
         * @throws {Accounts.RequestError} With the page's return and status 0: `access_denied` when
         *   the user selects Cancel, `login_required` without a Tempo ID session, or the page's
         *   refusal, such as
         *   [`unknown_key`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#unknown_key) for
         *   an access key that Tempo ID did not sign for the app. With `server_error` and status 0 in a
         *   browser without a connection, before any dialog or popup opens.
         * @throws {Accounts.AccessKeyRequiredError} Without `accessKey` and `account`, when the
         *   session holds no access key on the chain, such as after a sign-in with `accessKey:
         *   false`.
         * @throws {Accounts.SignedOutError} Without `accessKey` and `account`, when the instance
         *   holds no session, such as with `backend`. While the instance reads the saved session or
         *   a sign-in runs, the error says so.
         * @throws {Actions.account.BlockedError} When the browser blocks the popup, since the call
         *   ran outside a user gesture.
         * @throws {Actions.account.OriginError} When the redirect URI is on another origin than the
         *   page.
         * @throws {DOMException} With the name `AbortError`, when the user closes the dialog or the
         *   popup.
         * @throws {Error} The store's error, when the save of the session fails after the
         *   revocation. The chain holds the access key revoked, so a second call returns `null`,
         *   and drops the private key.
         *
         * @example
         * ```ts
         * button.onclick = async () => {
         *   const { transaction } = await accounts.dialog.revokeAccessKey({
         *     accessKey: '0x9f10…0f08',
         *   })
         * }
         * ```
         */
        // An async member rejects every failure, and still opens a popup within the click, since it
        // runs at once up to its first `await`.
        revokeAccessKey: async (
          parameters: dialog.revokeAccessKey.Parameters = {},
        ): Promise<dialog.revokeAccessKey.ReturnType> => {
          const existing =
            takeHandoff?.()?.reserved ?? PopupWindow.read(parameters)
          let reserved = existing
          let handed = false
          try {
            const revoked = target(
              context.session.get() ?? (await sessionOf(parameters)),
              parameters,
            )
            const mode = modeOf(parameters.mode)
            const redirectUri =
              parameters.redirectUri ?? backendRedirectUri(config)
            reserved ??= PopupWindow.reserve(config, {
              mode,
              redirectUri,
              signal: parameters.signal,
            })
            const AccountActions = await PopupWindow.until(
              import('../actions/account.js').catch((error: unknown) =>
                Api.unloaded(error, { noun: 'revocation' }),
              ),
              parameters.signal,
              undefined,
              reserved
                ? { noun: 'revocation', popup: reserved.popup }
                : undefined,
            )
            const next = PopupWindow.attach(
              {
                ...revoked,
                mode,
                redirectUri,
                signal: parameters.signal,
              },
              reserved,
            )
            handed = true
            const result = await AccountActions.revokeAccessKey(config, next)
            await drop(revoked)
            return result
          } finally {
            if (!handed) reserved?.popup.close()
          }
        },
        /**
         * Returns the session that the page shows, for a page that restores a returning user's
         * session on load. With `backend`, it is the session that the backend's
         * `GET /auth/session` returns for the page's cookie, or `null`. The first call takes the
         * read that the page's preload started as the instance was created, so the page reads the
         * route once, also for a signed-out page. The first call takes it only while it is pending,
         * or for 10 seconds after it settles, since a sign-out or a sign-in through the app's own
         * routes changes the session that it read. Each later call, and a call after a sign-in started, reads it again. Without
         * `backend`, it is the instance's stored Tempo ID session, or `null`, also for a `local` plugin's session.
         * @throws {Accounts.RequestError} With `backend`, for a failed read, such as a 503
         *   `temporarily_unavailable`, or a `server_error` for a session without its method or account.
         * @throws {DOMException} With the name `AbortError`, if a sign-in is in progress at the call
         *   or starts during the read. The sign-in returns the session.
         *
         * @example
         * ```ts
         * const session = await accounts.dialog.session()
         * if (!session) button.onclick = () => accounts.dialog.signIn()
         * ```
         */
        session: (async () => {
          if (backend === undefined) {
            // The dialog shows a Tempo ID session, not a `local` plugin's or a guest session beside it.
            const stored = await context.session.load()
            return stored && Session.tempoId(stored) ? stored : null
          }
          const coordinator = backendOf(context, { backend })
          if (machines.signingIn(coordinator.getSnapshot()))
            throw machines.cancelled()

          const preload = preloading.get(context.config)
          if (preload) {
            await waitFor(preload, (state) => !state.matches('reading'))
            // A sign-in can start during the wait, and cancels the preload's read.
            if (machines.signingIn(coordinator.getSnapshot()))
              throw machines.cancelled()
            // Each wait reads the current snapshot, so of two calls only the first takes the read.
            const snapshot = preload.getSnapshot()
            if (machines.held(snapshot, { now: performance.now() })) {
              preload.send({ type: 'session.take' })
              if (snapshot.matches('failed')) throw snapshot.context.error
              return snapshot.context.session
            }
          }

          const id = crypto.randomUUID()
          coordinator.send({ id, type: 'session.read' })
          const actor = machines.reader(coordinator.getSnapshot(), { id })
          const snapshot = await waitFor(
            actor,
            (state) => state.status === 'done',
          )
          coordinator.send({ id, type: 'session.done' })
          return machines.session(snapshot)
        }) as () => Promise<dialog.session.ReturnType<options>>,
        /**
         * Signs the user in, sets the instance's session, and returns it. Call it in a click
         * handler, before any `await`, since a popup opens only within the gesture. The session
         * holds no Tempo Account, so read it with `accounts.account.get` if necessary.
         *
         * With `guest: true`, a request without `challenge` adds `guest=offer`, so Tempo ID's page
         * offers "Continue as guest". That choice returns `guest=1`, or posts `guest: true`, and the
         * call sets and returns a guest session. Without a plugin's challenge, it sends no request.
         * With the `siwe` plugin's `auth`, or another plugin's challenge with `guest: true`, the
         * guest key pair signs the plugin's message as the guest account. The call posts the signature to the verify route before it sets the guest
         * session, and returns the route's result as `auth`, as for a Tempo ID sign-in.
         *
         * With the `siwe` plugin's `auth`, and without `challenge`, the sign-in also signs the user
         * in to the app: the dialog opens, then requests the message from the app's challenge
         * route, and the account signs it. The call posts the signature to the verify route before
         * it sets the session, and returns the route's result as the session's `auth`, such as
         * `{ token }`. A refused verification rejects the call, and sets no session. The sign-in
         * requests no access key: with one, the call rejects with `invalid_request` before the
         * dialog opens, since its signature is the key authorization's.
         *
         * With `backend`, the backend keeps the session, and the call returns the session that the
         * page reads. It is `{ account, method: 'tempo-id', user }`, the session that the backend's
         * `GET /auth/session` returns. The call then sets no session of the instance, and takes
         * only `method`, `mode`, and `signal`.
         *
         * With `backend` and `method: 'siwe'`, it signs in with a message of the backend's `siwe`
         * plugin, and returns `{ account, method: 'siwe' }`, a SIWE session that the plugin's
         * routes verify. The dialog opens, then requests the message from
         * `POST /auth/siwe/challenge`. The account signs it as `signMessage` does, and
         * `POST /auth/siwe/verify` sets the session cookie.
         * @throws {Accounts.RequestError} For a refused sign-in:
         *   - Before the popup or the dialog opens, with status 0 and the `reason`
         *     [`expiry_passed`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#expiry_passed)
         *     for an `accessKey.expiry` in Unix seconds that has passed,
         *     [`invalid_expiry`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#invalid_expiry)
         *     for an `accessKey.expiry` that is not a whole number of seconds or holds milliseconds,
         *     [`invalid_period`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#invalid_period)
         *     for an `accessKey.limits` `period` that is fractional, negative, or above
         *     `Number.MAX_SAFE_INTEGER` seconds,
         *     [`invalid_field`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#invalid_field)
         *     for an `accessKey.limits` entry outside the uint256 range, or for a `funding` amount, currency, or token
         *     that Tempo ID refuses, with the `field`, such as `funding.amount`,
         *     [`duplicate_limit`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#duplicate_limit)
         *     for two `accessKey.limits` on one token, such as by its symbol and by its address,
         *     [`duplicate_scope`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#duplicate_scope)
         *     for two `accessKey.scopes` of one call on a target,
         *     [`scope_without_limit`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#scope_without_limit)
         *     for an `accessKey.scopes` entry on a token that Tempo ID lists, such as pathUSD, when
         *     `accessKey.limits` leaves the token out,
         *     [`invalid_recipients`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#invalid_recipients)
         *     for the zero address or a repeated address in `spenders` or a scope's `recipients`, or
         *     [`empty_limits`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#empty_limits)
         *     or
         *     [`empty_scopes`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#empty_scopes)
         *     for an empty `accessKey.limits` or `accessKey.scopes`.
         *   - With `server_error` and status 0, in a browser without a connection, before the
         *     dialog or the popup opens.
         *   - With `server_error` and status 0, when the instance pushes its requests, with `par`,
         *     and `POST /oauth2/par` receives no response, such as offline.
         *   - With `invalid_request`, when the `state` of the callback or of the posted
         *     authorization does not match the pending sign-in. Start the sign-in again.
         *   - With `invalid_request` and the `field` `response_mode`, when the frame or the popup
         *     posts an authorization for a request that asked for a code. The call revokes the
         *     posted refresh token. Start the sign-in again.
         *   - With the callback's `error` and status 0, for a callback without a `code`, such as
         *     `access_denied` when the user denies the approval page. An access key that Tempo ID
         *     refuses before sign-in returns its own `error`, such as
         *     `invalid_authorization_details` for an access key that breaks a
         *     [rule](https://github.com/tempoxyz/id/blob/main/docs/permissions.md#rules). Its
         *     `message` is the `error_description`, or without one, a message that states the fault
         *     and the fix.
         *   - With `invalid_grant`, when the code was already redeemed, expired, or carried no key
         *     authorization. Only the first redemption, within 10 minutes of the approval, returns
         *     the access key. Start the sign-in again.
         *   - With the `reason`
         *     [`rate_limited`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#rate_limited),
         *     when the redemption of the code exceeded a rate limit. Retry later.
         *   - With the `reason`
         *     [`unexpected`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#unexpected), for
         *     an unexpected failure of the redemption. Retry the request.
         *   - With `backend`, with the `error` that `POST {backend}/auth/login` or
         *     `POST {backend}/auth/callback` returns, and its HTTP status, such as
         *     `invalid_request` for a sign-in that expired. With `method: 'siwe'`, for a refusal of
         *     either SIWE route. If the backend's code exchange fails, such as for an expired code,
         *     the error has `signedIn`, since the user signed in on Tempo ID before it.
         *   - With `backend`, with `server_error` and status 0, when `POST {backend}/auth/login`,
         *     `POST {backend}/auth/callback`, or with `method: 'siwe'` either SIWE route, receives
         *     no response, such as offline. The callback's error has `signedIn`, since the user
         *     signed in on Tempo ID before it.
         * @throws {DOMException} With the name `AbortError`, when the user closes the dialog or the
         *   popup, or when the next sign-in of the instance replaces a pending one. A close of the
         *   blank popup aborts the challenge even while the app prepares it. If the call ends
         *   while the page redeems the code, it revokes the refresh token that the redemption returns.
         *   If the frame posts tokens after a close of the dialog or an abort of `signal` while Tempo
         *   ID redeemed the code, it revokes their refresh token. A frame that a later sign-in
         *   replaced posts nothing that the page receives.
         * @throws {Actions.dialog.BlockedError} When the browser blocks the popup, since the call
         *   ran outside a user gesture.
         * @throws {Actions.dialog.OriginError} When the redirect URI is on another origin than the
         *   page.
         * @throws {Actions.dialog.PageRequiredError} Outside a browser page, such as in Node or
         *   React Native, before any request or store write.
         * @throws {Accounts.SupersededError} When another sign-in or a sign-out completed while
         *   this sign-in was pending. A sign-out here or in another tab rejects the sign-in once
         *   the sign-out completes, after its revocation and logout requests, and closes its dialog
         *   or its popup. A sign-in in another tab, or another sign-in of the instance, that sets a
         *   session while the dialog waits for the user closes the dialog too, and the instance
         *   keeps that session. A page that sends `Cross-Origin-Opener-Policy: same-origin` cannot
         *   close the popup, but the instance redeems no approval from it.
         * @throws {TypeError} On a page, when the instance's `store` has `json`, such as
         *   `Store.redis`, and the call generates an access key. The call throws before any
         *   request.
         *
         * @example
         * ```ts
         * button.onclick = async () => {
         *   const session = await accounts.dialog.signIn()
         * }
         * ```
         */
        signIn: signIn as dialog.signIn.Fn<options>,
        /**
         * Asks the user's Tempo Account to sign `message`, such as a SIWE message that the app's
         * backend issued, and returns the account, the message, and its signature. Call it in the
         * click handler, before any `await`, so a popup opens within the click's gesture.
         *
         * The dialog runs a sign-in with `message` as its `challenge`, without an access key. The
         * call sets no session of the instance, also with `backend`. Its sign-in requests no
         * `offline_access`, so Tempo ID issues no refresh token. It takes `mode` and `signal` as
         * `signIn` does, and throws its errors.
         *
         * With `backend`, its redirect URI is the backend's callback route, which the app
         * registers. If the page's `Cross-Origin-Opener-Policy` severs the popup's handle, that
         * route posts the callback to the page, since no redirect sign-in of the browser started
         * it.
         *
         * @example
         * ```ts
         * button.onclick = async () => {
         *   const { message, signature } = await accounts.dialog.signMessage({
         *     message: async (signal) => {
         *       const response = await fetch('/v1/notes/clear/challenge', {
         *         method: 'POST',
         *         signal,
         *       })
         *       return ((await response.json()) as { message: string }).message
         *     },
         *   })
         *   await fetch('/v1/notes/clear', {
         *     body: JSON.stringify({ message, signature }),
         *     method: 'POST',
         *   })
         * }
         * ```
         */
        signMessage: async (
          parameters: dialog.signMessage.Parameters,
        ): Promise<dialog.signMessage.ReturnType> => {
          const reserved =
            takeHandoff?.()?.reserved ?? PopupWindow.read(parameters)
          let handed = false
          try {
            const next = PopupWindow.attach(
              {
                crossOriginOpenerPolicy,
                message: parameters.message,
                mode: parameters.mode ?? (popup ? 'popup' : 'iframe'),
                // With `backend`, the sign-in takes the frame that the plugin preloads for its callback
                // route, which is also the redirect URI that the app registers.
                redirectUri: backendRedirectUri(config),
                signal: parameters.signal,
              },
              reserved,
            )
            handed = true
            return await DialogActions.signMessage(config, next)
          } finally {
            if (!handed) reserved?.popup.close()
          }
        },
        /**
         * Changes the limits, the scopes, or both of the app's own access key on Tempo ID's approval
         * page, in the dialog or a popup, and returns the hash of the transaction. Defaults to the
         * session's access key. The page shows the change, and the account's owner signs on it, a
         * passkey included, so any app changes its own access key without `tempo-id:sign`. It takes
         * the parameters of `revokeAccessKey`, with `limits` and `scopes` as `viem.accessKey` names
         * them, and throws the errors of `revokeAccessKey`. Without either option, it throws
         * `Accounts.RequestError` with `invalid_field` before the dialog opens.
         *
         * @example
         * ```ts
         * button.onclick = async () => {
         *   const { transaction } = await accounts.dialog.updateAccessKey({
         *     accessKey: '0x9f10…0f08',
         *     limits: [
         *       {
         *         limit: 20_000_000n,
         *         token: '0x20c0000000000000000000000000000000000000',
         *       },
         *     ],
         *   })
         * }
         * ```
         */
        updateAccessKey: async (
          parameters: dialog.updateAccessKey.Parameters,
        ): Promise<dialog.updateAccessKey.ReturnType> => {
          const existing =
            takeHandoff?.()?.reserved ?? PopupWindow.read(parameters)
          let reserved = existing
          let handed = false
          try {
            const updated = target(
              context.session.get() ?? (await sessionOf(parameters)),
              parameters,
            )
            const mode = modeOf(parameters.mode)
            const redirectUri =
              parameters.redirectUri ?? backendRedirectUri(config)
            const limits = parameters.limits ?? []
            const validChange =
              (parameters.limits !== undefined ||
                parameters.scopes !== undefined) &&
              limits.every((entry) => entry.limit >= 0n) &&
              limits.every(
                (entry, index) =>
                  !limits
                    .slice(0, index)
                    .some(
                      (earlier) =>
                        earlier.token.toLowerCase() ===
                        entry.token.toLowerCase(),
                    ),
              )
            if (validChange)
              reserved ??= PopupWindow.reserve(config, {
                mode,
                redirectUri,
                signal: parameters.signal,
              })
            else if (reserved) {
              reserved.popup.close()
              reserved = undefined
            }
            const AccountActions = await PopupWindow.until(
              import('../actions/account.js').catch((error: unknown) =>
                Api.unloaded(error, { noun: 'change' }),
              ),
              parameters.signal,
              undefined,
              reserved ? { noun: 'change', popup: reserved.popup } : undefined,
            )
            const next = PopupWindow.attach(
              {
                ...updated,
                limits: parameters.limits,
                mode,
                redirectUri,
                scopes: parameters.scopes,
                signal: parameters.signal,
              },
              reserved,
            )
            handed = true
            return await AccountActions.updateAccessKey(config, next)
          } finally {
            if (!handed) reserved?.popup.close()
          }
        },
      }
    },
    // The plugin adds no member. It follows the status of the context's session, whose subscriptions
    // load no session, so the page's own read decides the first status.
    extend(_instance: Accounts.Accounts, context: Plugin.Context) {
      // The instance can be created outside a browser, such as on a server that renders the page.
      if (!preloads()) return {}
      const frame = () => {
        const config = configOf(context)
        const redirectUri = backendRedirectUri(config)
        DialogActions.preload(config, {
          redirectUri,
          whenVisible: preload === 'visible',
        })
      }
      // The request of the next sign-in needs these modules. They load beside the frame of a page
      // that shows a sign-in, so the request waits for no script after the click. A browser can
      // keep a failed load of a module for the page, so an offline page loads none, and the click
      // loads them. The click handles its own failure, so a failure here needs no handler.
      const load = () => {
        if (backend === undefined && navigator.onLine !== false)
          void Promise.all([
            import('../actions/redirect.js'),
            import('../internal/AccessKey.js').then(({ resolve }) => resolve),
          ]).catch(() => {})
        frame()
      }
      // Each end of the session shows a sign-in: a sign-out here or in another tab, a refused
      // token, an expired access key that no authorization renews, or an end during an
      // authorization. A renewal, at `reauthorizing`, is a request o
[stdout cut after its first 49152 bytes: the command printed 91007 bytes in all, stdout and stderr together, and /tmp/nanocode/54ed2577-5236-79ad-897b-73c158db84d1/tasks/bgrasrocz.output holds them]
