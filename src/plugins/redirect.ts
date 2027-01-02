/**
 * The plugin of sign-in through a redirect to Tempo ID's pages: in the page's own window, or with
 * `open`, in a system browser on a device.
 * @module
 */
import { Bytes, Hex } from 'ox'
import {
  type ActorRefFrom,
  createActor,
  fromCallback,
  type SnapshotFrom,
  setup,
} from 'xstate'
import type * as Accounts from '../Accounts.js'
import {
  RedirectUriRequiredError,
  RequestError,
  SupersededError,
} from '../Accounts.js'
import * as Api from '../internal/Api.js'
import * as Callback from '../internal/Callback.js'
import * as DefaultStore from '../internal/DefaultStore.js'
import type * as Funding from '../internal/Funding.js'
import * as Login from '../internal/Login.js'
import * as SignIn from '../internal/SignIn.js'
import * as StoreValue from '../internal/StoreValue.js'
import type { WithAccount, WithAddress } from '../Permissions.js'
import * as Plugin from '../Plugin.js'
import * as Session from '../Session.js'

/**
 * Returns the plugin of sign-in through a redirect to Tempo ID's pages, which adds
 * `redirect.prefetch` and `redirect.signIn`. Tempo ID's pages sign the user in, show the access
 * key's limits for approval, and redirect back with a code. The user approves the access key, so
 * its limits may exceed the
 * [headless ceiling](https://github.com/tempoxyz/id/blob/main/docs/permissions.md#headless-ceiling).
 *
 * The plugin runs in one of two modes:
 *
 * | Mode           | `signIn`                                               | Completion                                                  |
 * | -------------- | ------------------------------------------------------ | ----------------------------------------------------------- |
 * | Without `open` | Leaves the page for Tempo ID's sign-in                 | `accounts.session.get()` on the redirect URI's page         |
 * | With `open`    | Shows the URL, such as in a system browser on a device | `signIn` itself, when `open` resolves with the callback URL |
 *
 * With `open`, the system browser keeps its Tempo ID session after the app signs out, also with
 * `everywhere`, since the logout sends the app's cookies, not the browser's. The plugin then sets a
 * flag at the start of `signOut`, in the instance's `store`. The next `signIn` requests
 * `prompt=login`, so Tempo ID shows its sign-in page before it returns to the app. A sign-in
 * without a sign-out before it reuses the browser's session. Each sign-out writes a flag of its own.
 * A sign-out of an instance without the plugin on the same `store` marks the session, also one
 * with `everywhere` outside a page or a browser worker. The next `signIn` then requests
 * `prompt=login` too, without the stored email.
 * A sign-in removes the flag only in one atomic step: with the store's `update`, or in IndexedDB,
 * the default store in a browser. On any other store, it keeps the flag and stores the flag that it
 * answered, so a later sign-in sends `prompt=login` only for a flag that no sign-in answered. Each sign-in sends the email of the
 * last signed-in user as `login_hint`, so once the browser's Tempo ID session expires, the sign-in
 * page holds the user's address. The `store` keeps the email after the session expires, and
 * `signOut` removes it. A sign-in's `loginHint` comes before it.
 *
 * Without `open`, the plugin's `restore` hook completes the redirect at the first `session.get()`
 * of a page load. It checks the callback's state, redeems its code once, and removes `code`, `iss`,
 * and `state` from the address bar. An app calls `session.get()` before any routing that reads the
 * URL. The app's own `error`, `guest`, or `state` parameter, such as `?state=CA`, loads no redirect
 * actions. Neither does a `code` on a page other than a redirect URI.
 * If several instances of the page share a `store`, each `session.get()` returns the session of the
 * redirect, from one code exchange.
 * A page other than a redirect URI keeps a `code` that it did not request, such as the callback of
 * another provider, unless its `iss` names Tempo ID.
 *
 * @example
 * ```ts
 * import { Accounts } from 'accounts'
 * import { redirect } from 'accounts/plugins'
 * import * as WebBrowser from 'expo-web-browser'
 *
 * const accounts = Accounts.create({ plugins: [redirect()] })
 *
 * // On every page load, complete a redirect that returned here.
 * const session = await accounts.session.get()
 * if (!session) button.onclick = () => accounts.redirect.signIn()
 *
 * // On a device, `open` shows the URL in a system browser, and `signIn` returns the session.
 * const device = Accounts.create({
 *   plugins: [
 *     redirect({
 *       async open(url, options) {
 *         const result = await WebBrowser.openAuthSessionAsync(url, options.redirectUri)
 *         return result.type === 'success' ? result.url : undefined
 *       },
 *     }),
 *   ],
 *   redirectUri: 'myapp://callback',
 * })
 * ```
 */
export function redirect(options: redirect.Options = {}) {
  const { open, par } = options
  // One configuration with `par` for each instance, so its actions and its hooks share the state
  // that the actions keep by configuration, such as the preloaded frame.
  const configs = new WeakMap<
    Plugin.Context['config'],
    Plugin.Context['config']
  >()
  /** Returns the instance's configuration, with `par` when the plugin sets it. */
  function configOf(context: Plugin.Context) {
    if (par === undefined) return context.config
    let config = configs.get(context.config)
    if (!config)
      configs.set(
        context.config,
        // The copy keeps the getter of `chainId`, so it follows `switchChain`.
        (config = Object.assign(
          Object.defineProperties(
            {},
            Object.getOwnPropertyDescriptors(context.config),
          ) as typeof context.config,
          { par },
        )),
      )
    return config
  }
  // A page load completes each instance's redirect once, so a later `session.get()` never applies it
  // again. Each call that starts before the completion settles receives its refusal, and a later
  // call receives none. An instance's configuration keys it, so instances that share the plugin keep
  // their own. After a failed load of the redirect actions, which read nothing of the callback, it
  // holds a change that started with the completion. The next `session.get()` then completes the
  // redirect, unless a sign-in or a sign-out overtook that change.
  const completing = new WeakMap<
    Plugin.Context['config'],
    Promise<void> | ReturnType<Plugin.Context['session']['change']>
  >()
  // The pending sign-in with `open` of each instance, which a sign-in of the same parameters, chain
  // and count of sign-outs joins. It keeps a snapshot of the parameters, so a later change of the
  // caller's object never matches the pending one.
  type Entry = {
    /** The time of the call, in milliseconds since the epoch. */
    at: number
    /** Login hint reads in flight across candidates on the same store. */
    batch: Map<string, Promise<unknown>>
    /** The instance's configuration that shapes the request, at the call. */
    defaults: {
      clientId: unknown
      redirectUri: unknown
      resource: unknown
      url: unknown
    }
    /**
     * The copy of the caller's object, which joins none once it no longer matches `snapshot`, such
     * as after a change of a nested object that the caller shares.
     */
    parameters: redirect.signIn.Parameters
    promise: Promise<Session.GuestSession | Session.Session | undefined>
    /** The chain and matching parameters once the stored selection loads. */
    selection: {
      chainId?: number
      permissionsChain?: number
      signOutVersion: number | undefined
      snapshot?: string | undefined
    }
    signOuts: number
    store: Plugin.Context['config']['store']
  }
  const signingIn = new WeakMap<Plugin.Context['config'], Entry>()
  // The flag of each instance that signed out since its last sign-in through `open`, so a sign-in that
  // starts before the stored flag is written still sends `prompt=login`.
  const signingOut = new WeakMap<Plugin.Context['config'], string>()
  // The flag of each instance whose write to the store succeeded last. A sign-in that reads the
  // store after the write reads that flag, or the removal of it by another instance's sign-in.
  const written = new WeakMap<Plugin.Context['config'], string>()
  // The writes of each instance's flags, which never reject. A sign-in waits for them, so its
  // removal of the flag follows each write.
  const flagWrites = new WeakMap<Plugin.Context['config'], Promise<void>>()
  // The number of sign-outs of each instance, so a sign-in removes the flag only when no sign-out
  // started since it read the flag.
  const signOuts = new WeakMap<Plugin.Context['config'], number>()
  // The latest sign-in of each instance that leaves the page, which a sign-in of the same request
  // joins while the page still takes clicks.
  const leaving = new WeakMap<
    Plugin.Context['config'],
    { actor: machines.leave.Actor; at: number; promise: Promise<undefined> }
  >()
  // The email that each instance wrote last, so a refresh of the same user's session writes nothing.
  const hinted = new WeakMap<Plugin.Context['config'], string>()
  // The count of each instance's sign-outs in both modes, and its pending write of the email.
  const hintOuts = new WeakMap<Plugin.Context['config'], number>()
  const hintWrites = new WeakMap<Plugin.Context['config'], Promise<void>>()
  // The instances whose last removal of the email failed. They send no stored email until a write.
  const unhinted = new WeakSet<Plugin.Context['config']>()
  // The removals of the email that each instance's own sign-outs started, so its `afterSignOut` sends
  // no second removal.
  const removals = new WeakMap<Plugin.Context['config'], Promise<void>>()
  // The read of each instance's asset list, and the Tempo ID URL that it read, so the calls of a page
  // load send one request. A read that lists no assets or rejects is not kept, and a change of the
  // URL reads the list again.
  const prefetched = new WeakMap<
    Plugin.Context['config'],
    { read: Promise<readonly string[]>; url: string }
  >()
  // Removes the kept read of an instance, unless a later read replaced it.
  const drop = (
    config: Plugin.Context['config'],
    read: Promise<readonly string[]>,
  ) => {
    if (prefetched.get(config)?.read === read) prefetched.delete(config)
  }
  // Removes the stored email. A store that throws or rejects marks the instance as unhinted.
  const unhint = async (context: Plugin.Context) => {
    hinted.delete(context.config)
    try {
      await DefaultStore.get(context.config.store)?.removeItem(
        hintKey(context.config),
      )
    } catch {
      unhinted.add(context.config)
    }
  }

  // The saved session names the user, so once the browser's Tempo ID session expires, the
  // sign-in page holds their address. After a restart, only the store holds it. A refresh
  // that the server refuses erases the session, so the stored email of the last sign-in
  // follows it. A failed read only drops the hint. The app's `loginHint` comes first.
  // The store reads both in one round.
  async function hint(
    context: Plugin.Context,
    parameters: redirect.signIn.Parameters,
    batch?: Entry['batch'],
  ) {
    if (parameters.loginHint) return parameters.loginHint
    const current = context.session.get() ?? context.session.renewing()
    if (current?.user) return current.user.email
    const [session, email] = await Promise.all([
      context.session.load().catch(() => undefined),
      // A pending write of the email settles first. Without one, the read joins the round.
      (async () => {
        const pending = hintWrites.get(context.config)
        if (pending) await pending
        // Calls that compare permissions after the reads can share the pending hint read. A
        // sign-out removes the email, so a call after it shares no read from before it.
        const key = hintKey(context.config)
        const shared = `${hintOuts.get(context.config) ?? 0}:${key}`
        const existing = batch?.get(shared)
        if (existing) return existing
        const read = DefaultStore.get(context.config.store)?.getItem(key)
        if (batch && read) {
          batch.set(shared, read)
          const clear = () => batch.delete(shared)
          void read.then(clear, clear)
        }
        return read
      })().catch(() => undefined),
    ])
    if (session?.user) return session.user.email
    if (unhinted.has(context.config)) return undefined
    return typeof email === 'string' ? email : undefined
  }

  function browserReads(
    context: Plugin.Context,
    parameters: redirect.signIn.Parameters,
    batch?: Entry['batch'],
  ) {
    // The system browser keeps its Tempo ID session after the app signs out, so the first
    // sign-in after a sign-out asks the user to sign in again, also after a restart of the app.
    // The flag only adds the prompt, so a failed read or removal of it alone never fails the
    // sign-in.
    const store = DefaultStore.get(context.config.store)
    // The session's sign-out starts in the same tick as `signOut`, before the hook of `redirect`
    // sets its flag, so a sign-out that runs at the call keeps `ended` pending. The sign-in
    // opens without waiting for its revocation and logout, and asks for `prompt=login`.
    const ended = context.session.ended()
    const landed = written.get(context.config)
    // A peer can sign out between calls, so each request reads the flag and its answer.
    const values = Promise.all([
      hint(context, parameters, batch),
      store?.getItem(signedOutKey(context.config)).then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      ),
      // Only a store without an atomic removal holds an answer. A failed read shows no answer,
      // so the sign-in still sends `prompt=login`.
      store && !store.update && !DefaultStore.indexedDbOf(context.config.store)
        ? store.getItem(answeredKey(context.config)).catch(() => undefined)
        : undefined,
      // The session's own mark shows a sign-out of an instance without this plugin, which writes
      // no flag of its own. The system browser keeps its Tempo ID session after it too.
      context.session.signedOut(),
    ])
    return { ended, landed, store, values }
  }

  return Plugin.from({
    actions: (context) => {
      const config = configOf(context)
      const pageHints = new Map<string, Promise<unknown>>()

      // `login` takes a request on a server, or nothing on a page.
      function login_(
        request: Request,
        options?: redirect.login.Options,
      ): Response | undefined
      function login_(options?: redirect.login.Options): void
      function login_(
        request?: Request | redirect.login.Options,
        options: redirect.login.Options = {},
      ): Response | undefined {
        // The handoff sends no authorization request, so it reads the instance's own configuration,
        // whose `url` follows later changes, not the copy with `par`.
        // A request of another Fetch implementation or realm fails `instanceof Request`, so its shape
        // decides. The options hold neither field.
        if (request && 'headers' in request && 'url' in request)
          return Login.redirect(request, {
            ...options,
            url: context.config.url,
          })
        if (typeof document === 'undefined')
          throw new TypeError(
            'Missing page: the sign-in returns to a page. Pass the page request on a server, or sign in with `redirect.signIn` and `open`.',
          )
        // The sign-in page of a logout's handoff skips the handoff's redirect. Only the page leaves
        // for it, so a server's response always starts its own handoff. The site proxy's origin is
        // Tempo ID's to choose, so only the page's shape decides: a sign-in page with a handoff that
        // returns to this page's origin. Any other value starts a new handoff.
        const url =
          Login.signInUrl(request?.signInUrl, {
            chain: request?.chain,
            origin: window.location.origin,
          }) ??
          Login.url({
            chain: request?.chain,
            returnTo: request?.returnTo ?? window.location.href,
            url: context.config.url,
          })
        // The page returns with no state of its own host, so a signed-out mark of an earlier
        // sign-out of the app would keep it signed out. The call is a sign-in, so the mark goes
        // first. The write never rejects.
        // The return needs the instance, so a page that loads it only with the session hint finds one.
        void context.session.unmark().then(() => {
          context.session.hint?.()
          window.location.replace(url)
        })
        return undefined
      }

      return {
        /**
         * Sends a signed-out visitor of a first-party app's page to Tempo ID's sign-in, which returns
         * to the page with a session that the page's first authorization takes, with no code to
         * redeem. On Tempo's deployment, the sign-in runs on the site proxy's page, such as
         * `tempo.com/login`. Tempo ID returns only to a page of an enabled first-party app's origin.
         *
         * With a `Request`, a server answers a page request before the page renders. It returns a
         * `302` response for a top-level `GET` of a document without Tempo ID's hint cookies, and
         * `undefined` for any other request, such as a frame, a fetch, or a request on `http:`. The
         * response goes to the session handoff on Tempo ID's origin, as the page's call does. Tempo
         * ID's finish then opens a step that waits, such as a wallet upgrade, before the page loads.
         * A cookie of the page's own host marks the sign-in, so the page signs in past an earlier
         * sign-out of the app. Only a server under Tempo ID's account hint domain, such as
         * `tempo.xyz`, receives the hint cookies.
         *
         * Without a `Request`, the page leaves with `location.replace`. Call it only for a browser
         * without a Tempo ID session, such as after an authorization that returned `undefined`.
         *
         * @throws {TypeError} Without a `Request`, outside a page, such as in Node or React Native,
         *   before any navigation.
         *
         * @example
         * ```ts
         * // On the server, before the page renders.
         * app.get('/dashboard', (c) => accounts.redirect.login(c.req.raw) ?? render(c))
         *
         * // On the page, without a Tempo ID session.
         * accounts.redirect.login()
         * ```
         */
        login: login_,
        /**
         * Prefetches the scripts and style sheets of Tempo ID's sign-in page, so the page that
         * `redirect.signIn` opens loads them from the browser's cache. Returns their URLs. Outside
         * a browser, it prefetches nothing. Never throws. Only a page on Tempo ID's site gains from
         * it, since a browser partitions its cache by site. The instance reads the list once, so
         * a later call, such as at each render, sends no request. After a failed read, or a failed
         * load of the plugin's own scripts, it returns no URLs, and the next call reads the list
         * again, as does a call after a change of `url`.
         *
         * @example
         * ```ts
         * void accounts.redirect.prefetch()
         * ```
         */
        prefetch: (): Promise<readonly string[]> => {
          const { url } = config
          const pending = prefetched.get(config)
          if (pending?.url === url) return pending.read

          // The read uses the configuration of the call, also if it changes before the read settles.
          const snapshot = { ...config }
          const read: Promise<readonly string[]> = loadActions()
            .then((RedirectActions) => RedirectActions.prefetch(snapshot))
            // The sign-in page loads its assets itself, so a failed load prefetches none.
            .catch(() => [])
            .then((urls) => {
              if (urls.length === 0) drop(config, read)
              return urls
            })
          prefetched.set(config, { read, url })
          return read
        },
        /**
         * Sends the user to Tempo ID's sign-in. Without `open`, the page leaves, and the promise
         * resolves with `undefined`. A call of the same parameters within a second, such as at a
         * double click, joins the first, so the page sends one request. Each call that inherits
         * the instance's `accessKey` resolves it once and joins only for equal permissions.
         * A call with its own `accessKey` function joins none. A call after a failure, a
         * stopped navigation, a sign-out, or a return to the page joins none. A browser without the
         * Navigation API reports no stop, so there a call joins until the second passes. If a sign-out runs,
         * such as at a switch of account, the page leaves only after the sign-out revokes its
         * refresh token. With `open`, it builds the URL, redeems the callback, sets the instance's
         * session, and returns it. It returns `undefined` when `open` resolves with no URL, such as
         * for a dismissed browser. The session holds no Tempo Account. A sign-in with `open` that starts while another of the same parameters is
         * pending, such as at a double tap, joins it, so the browser opens once. One after a
         * sign-out or a `switchChain` joins none, nor does one with other parameters, such as a
         * new `challenge`, or with a function as `accessKey`. With `open`, each interactive call
         * that uses the instance’s `accessKey` reads it once, even if the call joins another.
         *
         * With `guest: true`, the request adds `guest=offer`. A return with `guest=1`, after the
         * user selects "Continue as guest", sets a guest session in place of a redemption: with
         * `open` in the call, else on the callback's page. A guest session starts no Tempo ID
         * session, so the flag and the signed-out mark of a sign-out stay.
         * @throws {Accounts.RedirectUriRequiredError} Before any navigation, outside a browser, such
         *   as in React Native, when the instance names no `redirectUri`. Pass it to `Accounts.create`.
         * @throws {Accounts.RequestError} For a refused sign-in:
         *   - Before any navigation, with status 0 and the `reason`
         *     [`expiry_passed`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#expiry_passed)
         *     for an `accessKey.expiry` in Unix seconds that has passed,
         *     [`invalid_expiry`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#invalid_expiry)
         *     for an `accessKey.expiry` that is not a whole number of seconds or holds milliseconds,
         *     or is `false`,
         *     [`missing_permissions`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#missing_permissions)
         *     for an `accessKey` without `limits`, or with `scopes: 'any'`, since Tempo ID's page
         *     refuses an access key without bounds,
         *     [`invalid_period`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#invalid_period)
         *     for an `accessKey.limits` `period` that is fractional, negative, or above
         *     `Number.MAX_SAFE_INTEGER` seconds,
         *     [`invalid_field`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#invalid_field)
         *     for an `accessKey.limits` entry outside the uint256 range, or for a `funding` amount, currency, or token
         *     that Tempo ID refuses, or for an empty `challenge`, with the `field`, such as
         *     `funding.amount`,
         *     [`duplicate_limit`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#duplicate_limit)
         *     for two `accessKey.limits` on one token, such as by its symbol and by its address,
         *     [`unsupported_call`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#unsupported_call)
         *     for a scope whose selector is neither a 4-byte selector nor a function signature,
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
         *   - On a page, without `open`, before any request, with `invalid_request`, the `field` `store`,
         *     and status 0, for a `store` that sets `local`, such as `Store.memory`. The page load
         *     at the return empties such a store. Keep the state in a store that persists across
         *     page loads, such as the default.
         *   - Without `open`, with `server_error` and status 0, in a browser without a connection,
         *     before the page leaves.
         *   - With `server_error` and status 0, when the plugin's scripts, which load on demand, do
         *     not load, with the failed load as its `cause`. The next call loads them again. In a
         *     browser that keeps the failure, only a reload does.
         *   - Without `open`, before the navigation, when `par` is `true` and `POST /oauth2/par`
         *     refuses a pushed request, with its `reason`:
         *     [`invalid_client`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#invalid_client),
         *     [`rejected`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#rejected),
         *     [`invalid_field`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#invalid_field),
         *     [`body_too_large`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#body_too_large),
         *     [`rate_limited`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#rate_limited),
         *     or the reason of a
         *     [key rule](https://github.com/tempoxyz/id/blob/main/docs/errors.md#access-key-rules).
         *   - With `server_error` and status 0, when a push receives no response and body within 25
         *     seconds, such as offline, also with `open`.
         *   - With `open`, with `invalid_request`, when the callback's `state` does not match the
         *     pending sign-in. Start the sign-in again. With the `field` `url` and before any
         *     request, the URL that `open` resolves with is not a valid absolute URL, or its scheme,
         *     host, or path is not the redirect URI's. Resolve the full callback URL.
         *   - With `open`, with the callback's `error` and status 0, for a callback without a
         *     `code`, such as `access_denied` after a denial. An access key that Tempo ID refuses
         *     before sign-in returns its own `error`, such as `invalid_authorization_details` for
         *     an access key that breaks a
         *     [rule](https://github.com/tempoxyz/id/blob/main/docs/permissions.md#rules). Its
         *     `message` is the `error_description`, or without one, a message that states the fault
         *     and the fix. Its `uri` is the `error_uri`. A rule that only Tempo ID checks sets the
         *     `reason` and the `field`. An expiry in the past on Tempo ID's clock, such as from a slow
         *     device clock, has
         *     [`expiry_passed`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#expiry_passed).
         *     A limit on a token that the chain does not list has
         *     [`unsupported_token`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#unsupported_token).
         *     A refused scope has
         *     [`invalid_recipients`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#invalid_recipients),
         *     [`scope_without_limit`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#scope_without_limit),
         *     or
         *     [`unsupported_call`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#unsupported_call).
         *     A refused `resource` has the `reason`
         *     [`invalid_target`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#invalid_target),
         *     and another refused field, such as a `challenge` above 1,024 characters,
         *     [`invalid_field`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#invalid_field),
         *     both with the `field`.
         *   - With `open`, with `server_error`, status 0, and `signedIn`, when the code exchange
         *     receives no response and body within 25 seconds, such as offline. Start the sign-in again.
         *   - With `open`, with `invalid_grant`, when the code was already redeemed, expired, or
         *     carried no key authorization. Only the first redemption, within 10 minutes of the
         *     approval, returns the access key. Start the sign-in again.
         *     If Tempo ID redeemed the code, and returned no key authorization since the app's own
         *     access key had expired, the error has the `reason`
         *     [`expiry_passed`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#expiry_passed)
         *     and the `field` `accessKey.expiry`. A refused code keeps Tempo ID's own `reason`.
         *     For a refused code, the error keeps the issuer's `field`, `meta`, and `uri`.
         *     With the `reason` `organization_app_access_required`,
         *     `organization_membership_required`, or `sso_required`, Tempo ID refused the user's
         *     organization, and a new sign-in meets the same refusal.
         *   - With `open`, with `invalid_client`, when the code exchange's client authentication
         *     fails, such as for a rotated `clientSecret`. Check `clientSecret` or
         *     `clientAssertion`.
         *   - For a refusal of the token response after the code exchange, such as one without a
         *     key authorization, after it revokes the response's refresh token, which no session
         *     holds. Without `open`, `session.get()` on the callback's page revokes it too.
         *   - With `open`, with the `reason`
         *     [`rate_limited`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#rate_limited),
         *     when the redemption of the code exceeded a rate limit. Retry later.
         *   - With `open`, with the `reason`
         *     [`unexpected`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#unexpected), for
         *     an unexpected failure of the redemption. Retry the request.
         *
         *   Without `open`, `session.get()` on the callback's page throws the refusals of the
         *   callback and of the redemption instead. If the plugin's scripts do not load there, it
         *   throws `server_error` with status 0 and redeems no code. The callback stays in the
         *   URL, so a reload completes the sign-in. So does the next `session.get()`, if no sign-in
         *   or sign-out came first, and the browser does not keep the failed load. If the callback matches stored state but lacks
         *   a code, error, or guest selection, it throws `invalid_request` with the `field` `code`.
         *   It throws `invalid_request` when the store
         *   holds no state of the redirect whose code the tab redeemed, such as after another tab
         *   completed it. If the tab started the redirect with a custom `store` that holds no
         *   state of it, such as one that expired the state, it throws `invalid_request` with
         *   the `field` `state`, and redeems no code. A callback without a `code` of such a
         *   redirect throws its `error`, such as `access_denied` after a denial, and authorizes no
         *   other way. A restart with the same store fails
         *   the same way. Keep the state in a store that persists across page loads, such as the
         *   default.
         * @throws {Accounts.SupersededError} When another sign-in or a sign-out completed while
         *   this sign-in was pending. With `open`, a sign-out that completed while `open` was
         *   pending throws before the redemption of the code, so Tempo ID issues no tokens. After
         *   a sign-out with `everywhere`, the sign-in logs out again first, since the browser can hold
         *   a new Tempo ID session. A logout that fails throws its `Accounts.RequestError`.
         *   With `open`, a sign-out without `everywhere` that ran here as the sign-in started
         *   rejects nothing, so `signOut()` and then `redirect.signIn()` in one handler switch
         *   the account. The sign-in still rejects once another sign-out starts here, or another
         *   context signs in or out, while that sign-out runs.
         * @throws {TypeError} Without `open`, outside a page, such as in Node or React Native,
         *   before any request or store write. Pass `open`.
         * @throws {Store.InvalidFileError} With `open`, before `open`, when the `Store.file`
         *   file holds no valid JSON object. Remove the file, and sign in again.
         * @throws {Error} With `open`, before `open`, with the store's error, when the reads of
         *   the stored chain selection and of the sign-out flag both fail, such as for a database
         *   that does not respond. The store also holds the session, so its save would fail after
         *   the user signs in. A failed read of the selection alone, or an entry that throws
         *   `Store.InvalidValueError`, keeps the configured chain.
         * @throws {TypeError} On a page, when the instance's `store` has `json`, such as
         *   `Store.redis`, and the call generates an access key. The call throws before any
         *   request.
         *
         * @example
         * ```ts
         * await accounts.redirect.signIn()
         * ```
         */
        signIn(
          parameters: redirect.signIn.Parameters = {},
        ): Promise<Session.GuestSession | Session.Session | undefined> {
          // The system browser shows one sign-in at a time, and `expo-web-browser` rejects a second
          // one while the first shows. So a sign-in with `open` of the same parameters that starts
          // while another of the instance is pending, such as at a double tap, joins it.
          // A sign-out or a `switchChain` since the pending one started needs a sign-in of its own,
          // with `prompt=login` or on the new chain. Some `open` functions never settle when the
          // user closes the browser, so a sign-in joins only within `joinInterval` of the pending
          // one's call, before the browser covers the app.
          if (!open) return leave(parameters)
          // One copy, so the snapshot, the request and a later check read each value of the caller's
          // object once, and a later change of it never changes the request. An object other than a
          // plain one gets no snapshot, so it stays as it is.
          const prototype = Object.getPrototypeOf(parameters)
          if (prototype !== Object.prototype && prototype !== null)
            return signIn_(parameters)
          const copy = { ...parameters }
          const defaults = {
            clientId: context.config.clientId,
            redirectUri: context.config.redirectUri,
            resource: context.config.resource,
            url: context.config.url,
          }
          const at = Date.now()
          const started = signOuts.get(context.config) ?? 0
          const joined = signingIn.get(context.config)
          const loading = context.chain.load()
          const kept = loading.catch(() => undefined)
          // A sign-out during the load still overtakes a call that ends up opening its own browser.
          const change = context.session.change({
            followsSignOut: true,
            loading: kept,
          })
          // Restore the chain before reading the app's permissions. Store them on the copy so
          // matching calls and the request use the same value.
          const selection: Entry['selection'] = {
            signOutVersion: context.session.signOutVersion
              ? context.session.signOutVersion()
              : 0,
          }
          const prepare = () => {
            selection.chainId = context.config.chainId
            if (copy.accessKey === undefined && copy.prompt !== 'none') {
              const permissions = SignIn.accessKey(context, undefined, {
                challenge: copy.challenge !== undefined,
              })
              copy.accessKey = permissions
                ? copyPermissions(permissions)
                : false
              if (permissions) selection.permissionsChain = selection.chainId
            }
            selection.snapshot = snapshotOf(copy, defaults)
          }
          const eligible =
            joined &&
            at - joined.at < joinInterval &&
            joined.signOuts === started
              ? joined
              : undefined
          const batch =
            eligible && eligible.store === context.config.store
              ? eligible.batch
              : new Map<string, Promise<unknown>>()
          let reads: ReturnType<typeof browserReads> | undefined
          const start = (ready?: Promise<void>) => {
            const release = () => {
              if (signingIn.get(context.config) === pending)
                signingIn.delete(context.config)
            }
            // Invalid silent parameters can reject before signIn_ reaches its store reads.
            // In that case a failure to snapshot nested parameters has no other consumer.
            void ready?.catch(() => undefined)
            const promise = signIn_(copy, {
              batch,
              change,
              loading,
              reads,
              ready,
              release,
              selection,
            })
            const pending = {
              at,
              batch,
              defaults,
              parameters: copy,
              promise,
              selection,
              signOuts: started,
              store: context.config.store,
            }
            const current = signingIn.get(context.config)
            if (!current || current.at <= at)
              signingIn.set(context.config, pending)
            void promise.then(release, release)
            return promise
          }
          if (!eligible) return start(kept.then(prepare))

          // Start a distinct request’s reads beside the chain load. If the inputs can still
          // match, the marker reads belong to whichever request the restored permissions select.
          if (
            eligible.selection.chainId === undefined &&
            !invalidSilent(copy) &&
            distinctInputs(copy, eligible.parameters)
          ) {
            try {
              reads = browserReads(context, copy, batch)
              // A joining call has no consumer for its own batch if it later shares the browser.
              void reads.values.catch(() => undefined)
            } catch (error) {
              return Promise.reject(error)
            }
          }

          return kept.then(() => {
            prepare()
            // Other calls waiting on the same load decide in call order. If the browser closed
            // during the read, the entry that was pending at the call can still match.
            const current = signingIn.get(context.config)
            if (
              selection.snapshot !== undefined &&
              (signOuts.get(context.config) ?? 0) === started
            ) {
              const matches = (entry: Entry) =>
                entry.at <= at &&
                at - entry.at < joinInterval &&
                entry.signOuts === started &&
                entry.selection.chainId === selection.chainId &&
                entry.selection.permissionsChain ===
                  selection.permissionsChain &&
                entry.selection.snapshot === selection.snapshot &&
                snapshotOf(entry.parameters, entry.defaults) ===
                  selection.snapshot
              if (current && current !== eligible && matches(current))
                return current.promise
              if (matches(eligible)) return eligible.promise
            }
            if (selection.snapshot === undefined)
              return signIn_(copy, { batch, change, loading, reads, selection })
            return start()
          })
        },
      }

      /**
       * Starts a sign-in that leaves the page, or joins one of the same request that started within
       * `joinInterval`. The page takes clicks until Tempo ID responds, so a second click would
       * cancel the first navigation and send the request again.
       */
      async function leave(parameters: redirect.signIn.Parameters) {
        // The request reads the values after the chain loads, so a later change of the caller's
        // object never changes it. A getter still runs after the load, such as of permissions that
        // depend on the selected chain.
        return signIn_(detach(parameters))
      }

      function navigate(options: {
        at: number
        request: string | undefined
        signingOut: boolean
        start: () => Promise<void>
      }) {
        const { at, request, signingOut, start } = options
        const current = leaving.get(context.config)
        if (
          current &&
          Math.abs(at - current.at) < joinInterval &&
          machines.joins(current.actor.getSnapshot(), { request, signingOut })
        )
          return current.promise

        const promise = start().then(() => {
          // An older request can navigate last and displace a newer navigation.
          const latest = leaving.get(context.config)
          if (latest?.actor === actor) actor.send({ type: 'page.leave' })
          else latest?.actor.send({ type: 'page.displace' })
          return undefined
        })
        const actor = createActor(
          machines.leave.provide({
            actors: {
              page: fromCallback<machines.leave.Event>((args) => {
                const stay = () => args.sendBack({ type: 'page.stay' })
                // The page returned from the back-forward cache. The event of the page's own load
                // is no return. The capture runs before the app's listeners, whose sign-in then
                // starts its own request.
                const show = (event: PageTransitionEvent) => {
                  if (event.persisted) stay()
                }
                globalThis.addEventListener?.('pageshow', show, true)
                // The user stopped the navigation. A browser without the Navigation API reports none.
                globalThis.navigation?.addEventListener('navigateerror', stay)
                return () => {
                  globalThis.removeEventListener?.('pageshow', show, true)
                  globalThis.navigation?.removeEventListener(
                    'navigateerror',
                    stay,
                  )
                }
              }),
            },
          }),
          { input: { request } },
        ).start()
        leaving.set(context.config, { actor, at, promise })
        // The caller handles the failure of its own promise.
        void promise.catch(() => actor.send({ type: 'signIn.fail' }))
        return promise
      }

      async function signIn_(
        parameters: redirect.signIn.Parameters,
        pendingCall?: {
          batch: Entry['batch']
          change: ReturnType<typeof context.session.change>
          loading: Promise<void>
          reads?: ReturnType<typeof browserReads> | undefined
          ready?: Promise<void> | undefined
          release?: () => void
          selection: Entry['selection']
        },
      ): Promise<Session.GuestSession | Session.Session | undefined> {
        // Without `open`, the sign-in leaves the page, so outside one, such as in Node, React
        // Native, a Web Worker or Deno with `--location`, it refuses before any read, and the
        // store keeps no PKCE verifier of a redirect that never leaves. An instance without a
        // redirect URI has no redirect at all, so that refusal comes first. React Native sets
        // `window` to its global object, without a document, so only `document` shows a page.
        if (!open && typeof document === 'undefined') {
          if (context.config.redirectUri === undefined)
            throw new RedirectUriRequiredError()
          throw new TypeError(
            'Missing `open`: outside a page, a redirect has no page to leave. Pass `open` to the plugin, to show the sign-in URL, such as in a system browser.',
          )
        }
        // The request names the instance's chain, so its access key waits for the stored
        // selection. The reads of the hint and of the sign-out flag need no chain, so they run
        // beside it. A failed read of the selection alone keeps the chain. The change starts at
        // the call, so a sign-out after it overtakes it. A sign-out without `everywhere` that runs
        // at the call empties the previous session only, so the sign-in follows it.
        const loading = pendingCall?.loading ?? context.chain.load()
        const kept = loading.catch(() => undefined)
        const change =
          open &&
          (pendingCall?.change ??
            context.session.change({ followsSignOut: true, loading: kept }))
        const versionOf = context.session.signOutVersion ?? (() => 0)
        const version = pendingCall
          ? pendingCall.selection.signOutVersion
          : versionOf()
        // One read, so the calls that join compare the email that the request sends.
        const explicit = parameters.loginHint
        const requestHint = (email: string | undefined) => {
          if (!email || email === explicit || version === undefined)
            return { loginHint: explicit }
          return {
            readLoginHint: () => (version === versionOf() ? email : explicit),
          }
        }
        // A silent sign-in shows no Tempo ID page, so it requests nothing that needs one.
        const silent = parameters.prompt === 'none'
        if (invalidSilent(parameters))
          throw new TypeError(
            'Invalid `prompt: "none"`: a silent sign-in shows no Tempo ID page, so it takes no `accessKey`, `challenge`, or `funding`. Remove them, or remove `prompt`.',
          )
        // The actions load beside the reads of the store, so a store over a network adds no round
        // trip before the URL. A sign-in that returns before it builds the URL awaits no load, so
        // the catch keeps its failed load from an unhandled rejection.
        const load = () => {
          // Without a connection, the browser would replace the page with its own error page, so the
          // page stays. The refusal comes before the load, since a browser can keep a failed one until
          // a reload, and before the mark of a silent sign-in, so the tab tries again once online.
          if (!open && navigator.onLine === false)
            throw new RequestError({
              code: 'server_error',
              message:
                'The browser is offline, so the sign-in receives no response. Check the connection, then sign in again.',
              status: 0,
            })
          const actions = loadActions()
          void actions.catch(() => undefined)
          return actions
        }
        // A silent sign-in on the page often returns before it builds the URL, so its actions load
        // only after those checks.
        const actions = silent && !change ? undefined : load()
        /** Returns the request, on the selected chain. */
        const request = () => ({
          accessKey: silent
            ? undefined
            : SignIn.accessKey(context, parameters.accessKey, {
                challenge: parameters.challenge !== undefined,
              }),
          challenge: parameters.challenge,
          funding: parameters.funding,
          organization: parameters.organization,
          ...(silent ? { prompt: 'none' as const } : {}),
          resource: parameters.resource,
        })
        if (!change) {
          const at = Date.now()
          // A sign-out without `everywhere` keeps the browser's Tempo ID session, so a silent
          // sign-in after it would sign the user straight back in.
          if (silent && (await context.session.signedOut())) return undefined
          // A refused silent sign-in returns to the page, which would start another one, so a tab
          // tries once an hour. A throttled tab returns before the reads.
          if (silent && !silentAllowed(config)) return undefined
          const loaded = actions ?? load()
          // The page leaves at the redirect, which aborts the requests in flight, so a sign-out
          // that runs, such as at a switch of account, revokes its refresh token first. The
          // revocation and the logout each settle within their own deadline.
          const [loginHint] = await Promise.all([
            hint(context, { loginHint: explicit }, pageHints),
            context.session.ended(),
            kept,
          ])
          // A sign-out that started during the reads holds requests in flight too. Without one,
          // `ended` resolves at once.
          await context.session.ended()
          const RedirectActions = await loaded
          // A sign-out that started during the reads keeps the Tempo ID session too.
          if (silent && (await context.session.signedOut())) return undefined
          if (!silent) {
            // Each value is read once on the restored chain. The join decision and the
            // authorization must use the same values even if the app changes them later.
            const {
              accessKey: named,
              challenge,
              funding,
              organization,
              resource,
            } = parameters
            const permissions = SignIn.accessKey(context, named, {
              challenge: challenge !== undefined,
            })
            const accessKey: typeof permissions =
              permissions && copyPermissions(permissions)
            const items = {
              accessKey,
              challenge,
              funding: funding && {
                amount: funding.amount,
                currency: funding.currency,
                token: funding.token,
              },
              organization,
              resource: Array.isArray(resource) ? [...resource] : resource,
            }
            // The request reads its configuration while it builds, so a `switchChain` then, or a
            // change of the app's `resource`, never reaches a request that another call joins.
            const defaults = {
              chainId: config.chainId,
              resource: Array.isArray(config.resource)
                ? [...config.resource]
                : config.resource,
            }
            const auth = Object.defineProperties(
              Object.create(Object.getPrototypeOf(config)),
              {
                ...Object.getOwnPropertyDescriptors(config),
                chainId: { enumerable: true, value: defaults.chainId },
                resource: { enumerable: true, value: defaults.resource },
              },
            ) as typeof config
            const { clientId, par, redirectUri, scope, url } = auth
            return navigate({
              at,
              // The result of a function can change at each call, so its sign-in joins none.
              request:
                typeof named === 'function'
                  ? undefined
                  : snapshotOf(
                      { ...items, accessKey: named && items.accessKey },
                      {
                        ...defaults,
                        accessKey:
                          named === undefined ? items.accessKey : undefined,
                        clientId,
                        loginHint,
                        par,
                        redirectUri,
                        scope,
                        signOuts: version,
                        url,
                      },
                    ),
              signingOut: version === undefined || version !== versionOf(),
              async start() {
                await RedirectActions.start(auth, {
                  ...items,
                  ...requestHint(loginHint),
                })
                // Only the instance completes the callback, so a page that loads it only with the
                // session hint finds one at the return. A start that throws leaves no hint.
                context.session.hint?.()
              },
            })
          }
          // The copy and the mark read the configuration in one tick, after the last await, so an
          // app that changes it during the reads, such as its `redirectUri` or `url`, starts with
          // its current values and marks the issuer that the request goes to. Of starts that
          // overlap, only the first marks. A start that sends no request rolls the mark back, and
          // a failed pushed request waits a minute. A failure after a pushed request succeeds keeps
          // the hour mark.
          const push = { state: 'none' as 'failed' | 'none' | 'succeeded' }
          const baseFetch = config.fetch ?? globalThis.fetch
          const startConfig = Object.defineProperties(
            Object.create(Object.getPrototypeOf(config)),
            {
              ...Object.getOwnPropertyDescriptors(config),
              clientId: {
                configurable: true,
                enumerable: true,
                value: config.clientId,
                writable: true,
              },
              fetch: {
                configurable: true,
                enumerable: true,
                value: (async (...args: Parameters<typeof fetch>) => {
                  push.state = 'failed'
                  const response = await baseFetch(...args)
                  if (response.ok) {
                    const body = await response
                      .clone()
                      .text()
                      .catch(() => undefined)
                    if (body !== undefined) {
                      try {
                        const parsed: unknown = JSON.parse(body)
                        if (
                          typeof parsed === 'object' &&
                          parsed !== null &&
                          'request_uri' in parsed &&
                          typeof parsed.request_uri === 'string'
                        )
                          push.state = 'succeeded'
                      } catch {
                        // Invalid JSON fails the pushed authorization request.
                      }
                    }
                  }
                  return response
                }) as typeof fetch,
                writable: true,
              },
              url: {
                configurable: true,
                enumerable: true,
                value: config.url,
                writable: true,
              },
            },
          ) as typeof config
          const silentMark = markSilent(startConfig)
          if (!silentMark) return undefined
          try {
            await RedirectActions.start(startConfig, {
              ...request(),
              ...requestHint(loginHint),
            })
            context.session.hint?.()
            // The silent navigation displaced one that an earlier sign-in assigned.
            leaving.get(context.config)?.actor.send({ type: 'page.displace' })
            return undefined
          } catch (error) {
            if (push.state === 'failed') silentMark.retry()
            else if (push.state === 'none') silentMark.rollback()
            throw error
          }
        }

        const { ended, landed, store, values } =
          pendingCall?.reads ??
          browserReads(context, parameters, pendingCall?.batch)
        const [[loginHint, flag, answeredFlag, marked], failure] =
          await Promise.all([
            values,
            loading.then(
              () => undefined,
              (error: unknown) => ({ error }),
            ),
            pendingCall?.ready,
          ])
        // A store that fails the reads of two entries, such as `Store.file` on a file without valid
        // JSON, fails the save of the session too, so the sign-in rejects before the user signs in.
        // A store that parses each entry alone, such as `Store.postgres`, saves the session under
        // its own entry, so an entry that holds no valid value keeps the chain and opens.
        if (
          failure &&
          !(failure.error instanceof StoreValue.InvalidValueError) &&
          flag &&
          'error' in flag &&
          !(flag.error instanceof StoreValue.InvalidValueError)
        ) {
          // The sign-in sent no request, and started no Tempo ID session, so a sign-out that
          // overtook it ended everything already, and the change runs no cleanup of its own.
          if (change.overtaken()) throw new SupersededError()
          await change.fail(failure.error)
        }
        // On a store without an atomic removal, a sign-in keeps the flag and stores the flag that
        // it answered, so only a flag that no sign-in answered asks for a new login.
        const stored =
          flag && 'value' in flag && flag.value !== answeredFlag
            ? flag.value
            : undefined
        // `ended` resolves at once without a sign-out, so it settles before the reads, and the
        // race returns its value. A pending `ended` loses the race to `true`.
        const ending = await Promise.race([ended, Promise.resolve(true)])
        const own = signingOut.get(context.config)
        // The store held the instance's flag before the read, so a read that succeeds shows it, or
        // shows that another instance's sign-in since removed it. A failed read shows neither. A
        // store without `update`, or one that other processes share, such as `Store.redis` on a
        // cluster, can drop a newer flag at a removal. Only a `local` store with `update`, such as
        // `Store.memory` or the device's secure store, shows the removal of this flag.
        const read =
          flag !== undefined &&
          'value' in flag &&
          !!store?.local &&
          !!store.update
        const unread = read && own === landed ? undefined : own
        // A custom store may return `null` for a missing item.
        const flagged =
          version === undefined ||
          ending ||
          unread !== undefined ||
          stored != null
        // A sign-out of an instance without this plugin leaves only the session's mark, and no flag
        // for the sign-in to remove.
        const signedOut = flagged || marked
        // After a sign-out, the system browser keeps its Tempo ID session, so a silent sign-in
        // would sign the user straight back in.
        if (silent && signedOut) {
          if (change.overtaken()) throw new SupersededError()
          return undefined
        }
        const RedirectActions = await (actions ?? load())
        // Permission selection and pending authorization must name the same chain, even if
        // the app switches chains while the store or access key is loading.
        const chainId = pendingCall?.selection.permissionsChain
        const auth =
          chainId === undefined
            ? config
            : (Object.defineProperties(
                {},
                {
                  ...Object.getOwnPropertyDescriptors(config),
                  chainId: { enumerable: true, value: chainId },
                },
              ) as typeof config)
        const { pending, refresh, url } = await RedirectActions.createUrl(
          auth,
          {
            ...request(),
            // A preset can delay the removal of the stored email until after the read. A sign-out
            // of an instance without this plugin leaves the email, so its mark drops it too.
            ...requestHint(
              ending || unread !== undefined || marked
                ? parameters.loginHint
                : loginHint,
            ),
            ...(signedOut ? { prompt: 'login' as const } : {}),
          },
        )
        const refreshed = refresh?.()
        const callback = await open(refreshed ? await refreshed : url, {
          redirectUri: pending.redirectUri,
        }).finally(pendingCall?.release)
        if (!callback) return undefined
        // A fast callback can beat the local clear and the flag write of a sign-out. Wait for both
        // before redemption, but not for the revocation of the previous refresh token, nor for the
        // hook of another plugin, which can itself wait for this sign-in.
        await Promise.all([
          context.session.emptied(),
          flagWrites.get(context.config),
        ])
        const started = signOuts.get(context.config) ?? 0
        const followed = signingOut.get(context.config)
        // A sign-out that completed while `open` was pending ended the session, so the sign-in
        // redeems no code. A redemption only issues tokens that the commit then revokes. The browser
        // can hold a new Tempo ID session, so after a sign-out with `everywhere`, the check logs out again.
        // Only a callback that would redeem a code runs the check: a refusal, such as a silent
        // sign-in's `login_required`, or a guest selection leaves no new session to log out of.
        if (redeems(callback, pending)) await change.check()
        const result = await (async () => {
          const returned = Callback.url(callback)
          // `open` resolves with any URL that the browser returns, so the code of a URL outside
          // the redirect URI never reaches the token endpoint.
          Callback.checkRedirectUri(callback, {
            redirectUri: pending.redirectUri,
          })
          return RedirectActions.handleCallback(config, {
            pending,
            url: returned,
          })
        })().catch((error: unknown) => {
          // The user selected "Continue as guest", which issues no tokens.
          if (SignIn.guestSelected(context, error)) return undefined
          // A browser without a Tempo ID session refuses a silent sign-in, which leaves no session.
          if (silent && SignIn.interactive(error)) return 'signedOut' as const
          return change.fail(error)
        })
        if (result === 'signedOut') return undefined
        // A guest selection keeps the browser's Tempo ID session, so the signed-out flag stays, and
        // the next sign-in still sends `prompt=login`.
        if (!result) return await SignIn.guest(context, { change })
        const session = SignIn.toSession(result)
        await change.commit(session)
        if ((signOuts.get(context.config) ?? 0) !== started) return session
        signingOut.delete(context.config)
        if (!flagged) return session
        await (async () => {
          const key = signedOutKey(context.config)
          // The flag is removed only while it holds the value that this sign-in read, so another
          // instance's newer flag stays. A sign-out of this instance since the read keeps its flag on
          // any store, also where `update` reads and writes in two calls, such as `Store.redis` on
          // a cluster.
          const answered = (current: unknown) =>
            current != null &&
            (current === stored || current === followed) &&
            (signOuts.get(context.config) ?? 0) === started
          // A store whose `update` is one conditional write, such as `Store.postgres`.
          if (store?.update) {
            await store.update(key, (current) => ({
              result: undefined,
              value: answered(current) ? undefined : current,
            }))
            return
          }
          // IndexedDB, the default store in a browser, deletes in the transaction of its read,
          // which every tab's write of the flag waits for.
          const indexedDb = DefaultStore.indexedDbOf(context.config.store)
          if (indexedDb) return await indexedDb.removeIf(key, answered)
          // Any other store has no atomic removal: a read and a removal would drop a flag that
          // another instance's sign-out wrote between them, and a later sign-in would reuse the
          // browser's Tempo ID session of the previous user. The flag stays, and the sign-in stores
          // the flag that it answered under a key of its own. A newer flag differs from it, so its
          // sign-in still asks for a new login, and a lost write of the answer only asks again.
          if (!store) return
          const current = await store.getItem(key)
          if (answered(current))
            await store.setItem(answeredKey(context.config), current)
        })().catch(() => undefined)
        return session
      }
    },
    hooks: {
      afterSignIn(context, session) {
        // A hook can run during or after a sign-out, such as for a refresh that commits while the
        // sign-out ends the session, or behind an earlier plugin's hook. The write waits until every
        // running sign-out settles, and runs only if no sign-out started since the hook and the
        // session still holds the user. It runs beside the sign-in, since a sign-out can wait for
        // the sign-in's change. A failed write only drops the hint of a later sign-in.
        // A local session names no user, so it leaves the hint of the last sign-in.
        // A sign-in after a sign-out that rejected, which ran no `afterSignOut`, can write the email
        // again, so a later sign-out of another tab removes it.
        removals.delete(context.config)
        if (!session.user) return
        const { email } = session.user
        const started = hintOuts.get(context.config) ?? 0
        const kept = () =>
          (hintOuts.get(context.config) ?? 0) === started &&
          context.session.get()?.user?.email === email
        const store = DefaultStore.get(context.config.store)
        const write = (async () => {
          // The memo is read after the earlier writes settle, since one of them can replace or
          // remove the email that it names.
          await hintWrites.get(context.config)
          await context.session.ended()
          if (!kept() || hinted.get(context.config) === email) return
          // The memo follows a write that succeeds, so a failed write retries at the next sign-in.
          // The memo starts empty at each launch, and a refresh of the restored session runs the
          // hook. A local store's `update`, such as the device's secure store, reads the email and
          // writes only another one, so the refresh writes nothing. If the read fails, such as for an
          // entry that holds no JSON, `setItem` replaces the entry. A sign-out that started during
          // the read queued its removal behind it, so the email is then not written again.
          if (store?.local && store.update)
            await store
              .update(hintKey(context.config), () => ({
                result: undefined,
                value: email,
              }))
              .catch(() =>
                kept()
                  ? store.setItem(hintKey(context.config), email)
                  : undefined,
              )
          else await store?.setItem(hintKey(context.config), email)
          if (kept()) {
            hinted.set(context.config, email)
            unhinted.delete(context.config)
            return
          }
          // A sign-out started during the write. A failed removal marks the instance as unhinted.
          await unhint(context)
        })().catch(() => undefined)
        hintWrites.set(context.config, write)
      },
      async afterSignOut(context) {
        // Another tab's sign-out, also from an instance without this plugin, removes the email too.
        // A sign-in that commits before a delayed hook runs keeps its email.
        if (context.session.get()) return
        // The instance's own sign-out removed the email in `beforeSignOut`. Only a failed removal
        // runs again.
        const removal = removals.get(context.config)
        removals.delete(context.config)
        await removal
        if (removal && !unhinted.has(context.config)) return
        await unhint(context)
      },
      async beforeSignOut(context) {
        await Promise.all([
          removals.get(context.config),
          flagWrites.get(context.config),
        ])
      },
      // Only a page-redirect flow without `open` completes a callback on load. Omitting `restore`
      // with `open` lets `session.status.subscribe` hydrate the stored session on load.
      ...(open
        ? {}
        : {
            restore(context) {
              // Only a page in a window holds a redirect's callback.
              if (typeof location === 'undefined') return Promise.resolve()
              const pending = completing.get(context.config)
              if (pending && !('overtaken' in pending)) return pending
              if (pending?.overtaken()) return Promise.resolve()
              // Skip loading redirect actions when the page is no callback and this store has not
              // already started completing a callback on this page.
              const store = DefaultStore.get(context.config.store)
              if (
                !hasCallback(context.config) &&
                (!store || !completedStores.has(store))
              )
                return Promise.resolve()
              if (store) completedStores.add(store)
              let settle = () => {}
              const saved = new Promise<void>((resolve) => {
                settle = resolve
              })
              // Another instance of the page on the store applied the result, so this one reads its
              // session from the store, once the store holds it. The message of that save arrives
              // later than the read that waits here. An instance whose own read followed the save
              // holds the session already, and reads nothing more. A failed read leaves the session
              // to the message.
              const adopt = async (
                applying: Promise<void>,
                receivedAt?: number,
              ) => {
                await applying
                const held = context.session.get()
                if (
                  held?.receivedAt !== undefined &&
                  receivedAt !== undefined &&
                  held.receivedAt >= receivedAt
                )
                  return
                await context.session
                  .reload({ hooks: true })
                  .catch(() => undefined)
              }
              const complete = async (
                change: ReturnType<typeof context.session.change>,
              ) => {
                const config = configOf(context)
                // A page holds one result for each app and chain, a failure too, which applies once.
                // Only a silent redirect reads the sign-out mark, beside the code exchange. A sign-out
                // that starts after the change overtakes the change, and the commit revokes its tokens.
                const loaded = await loadActions().then(
                  (actions) => ({ actions }),
                  (error: unknown) => ({ error, unloaded: true as const }),
                )
                if ('error' in loaded) return loaded
                const result = await loaded.actions
                  .complete(config, {
                    signedOut: () => context.session.signedOut(),
                  })
                  .catch(async (error: unknown) => {
                    if (typeof error === 'object' && error !== null) {
                      const applying = applied.get(error)
                      if (applying) {
                        // Of the failures, only a guest selection saves a session.
                        if (SignIn.guestSelected(context, error))
                          await adopt(applying)
                        return undefined
                      }
                      applied.set(error, saved)
                    }
                    // The user selected "Continue as guest", which issues no tokens.
                    if (SignIn.guestSelected(context, error))
                      return 'guest' as const
                    // A silent sign-in that found no Tempo ID session restores no session, and no error.
                    if (SignIn.silentRefusal(error)) return undefined
                    return { error }
                  })
                if (result === 'guest') {
                  await SignIn.guest(context, { change })
                  return undefined
                }
                // `undefined` means the page is not a callback. The page holds one result for each app and
                // chain, which applies once, so an instance created after a sign-out restores no session.
                if (!result || 'error' in result) return result
                const applying = applied.get(result)
                if (applying) {
                  await adopt(applying, result.receivedAt)
                  return undefined
                }
                applied.set(result, saved)
                // A sign-out without `everywhere` keeps the browser's Tempo ID session, so a silent
                // redirect that started before it restores no session, as a silent sign-in after it
                // starts none. No session holds the refresh token, so the session revokes it under
                // the lock, unless a logout can have ended it, and keeps one without an answer.
                // An earlier call of `complete` without `signedOut`, such as the app's own, ran no
                // read, so the plugin reads the sign-out itself.
                const silent = SignIn.silentResult(result)
                const signedOut =
                  silent !== undefined &&
                  (silent.signedOut ??
                    (await context.session.signedOut().catch(() => false)))
                if (signedOut) {
                  context.session.discard(SignIn.toSession(result))
                  return undefined
                }
                await change.commit(SignIn.toSession(result))
                return undefined
              }
              const completion = (async () => {
                const change = context.session.change({ onSaved: settle })
                // A restore yields to a later sign-in and to each sign-out, also one that rejects.
                const since = context.session.change({ restore: true })
                // An access token read without a session waits for the exchange as for any other
                // authorization. The authorization starts in this turn, as the instance's preflight
                // ends. No other tab signs in with this callback, so it takes no lock.
                const refusal = await context.session.authorize(
                  () => complete(change),
                  { lock: false },
                )
                // The refusal follows the authorization, so a sign-out hook that reads the access
                // token never waits for the refusal that awaits the hook.
                if (!refusal) return
                if ('unloaded' in refusal) completing.set(context.config, since)
                await change.fail(refusal.error)
              })().finally(() => {
                settle()
                if (completing.get(context.config) === completion)
                  completing.set(context.config, Promise.resolve())
              })
              completing.set(context.config, completion)
              return completion
            },
          }),
      // The counts and the flag change in the call of `signOut`, so a sign-in that starts after it
      // joins none from before it, also while the hook of an earlier plugin is pending.
      signOutStart(context) {
        // A sign-out removes the stored email, so the next sign-in page holds no address. A failed
        // removal never fails the sign-out, and the instance then sends no stored email.
        hintOuts.set(context.config, (hintOuts.get(context.config) ?? 0) + 1)
        const removal = removals.get(context.config)
        const removed = unhint(context)
        removals.set(
          context.config,
          Promise.all([removal, removed]).then(() => undefined),
        )
        // A system browser's Tempo ID session outlives the app's sign-out, also one with
        // `everywhere`, since its logout sends the app's cookies, not the browser's. The flag is set
        // before the sign-out starts, so a sign-in that overlaps the sign-out, or follows a sign-out
        // that rejects, sends `prompt=login`. A failed write of the stored flag never fails the
        // sign-out.
        if (!open) return
        const flag = Hex.fromBytes(Bytes.random(16))
        signingOut.set(context.config, flag)
        signOuts.set(context.config, (signOuts.get(context.config) ?? 0) + 1)
        // The writes of overlapping sign-outs land in the order of the calls, so the store ends with
        // the last flag.
        const earlier = flagWrites.get(context.config)
        flagWrites.set(
          context.config,
          (async () => {
            if (earlier) await earlier
            const store = DefaultStore.get(context.config.store)
            if (!store) return
            await store.setItem(signedOutKey(context.config), flag)
            written.set(context.config, flag)
          })().catch(() => undefined),
        )
      },
    },
    id: 'redirect',
    setup(context) {
      // The restore waits for the store before it completes a callback, so the actions load beside
      // the reads. A store over a network then adds no round trip before the code exchange. The
      // restore reports a failed load. A browser can keep a failed load until a reload, so an offline
      // page leaves it to the restore.
      if (!open && hasCallback(context.config) && navigator.onLine !== false)
        void import('../actions/redirect.js').catch(() => undefined)
    },
  })
}

/**
 * Returns whether the page's URL can be a callback of the instance. Each response of Tempo ID, also a
 * denial and a guest selection, holds a `state` of the package. An unsolicited code still needs its
 * cleanup on a page that Tempo ID returns to. `false` outside a page, and for the app's own
 * parameters.
 */
function hasCallback(config: Plugin.Context['config']) {
  // Deno without `--location` throws at a read of `location`, so only a document shows a page.
  if (typeof document === 'undefined' || typeof location === 'undefined')
    return false
  const url = new URL(location.href)
  if (Callback.stated(url)) return true
  if (!url.searchParams.has('code')) return false
  // The ticket of an abandoned redirect can name another redirect URI, which the actions read.
  try {
    if (sessionStorage.getItem(Callback.ticketKey)) return true
  } catch {
    // Without the tab's storage, no redirect left a ticket.
  }
  return Callback.returned(url, {
    issuer: Api.issuer(config),
    redirectUris: [config.redirectUri ?? url.origin],
  })
}

/**
 * Loads the redirect actions, which the plugin loads on demand. A failed load throws a `RequestError`
 * with `server_error` and status 0, as a request without a response does, and the failure as its
 * `cause`. `navigator.onLine` is `true` on a network that drops each request, so the failure
 * decides, not that flag. The next call loads the actions again.
 */
function loadActions() {
  return import('../actions/redirect.js').catch((cause: unknown): never => {
    throw new RequestError({
      cause,
      code: 'server_error',
      message:
        'The scripts of the sign-in did not load. Check the connection, then load the page again.',
      status: 0,
    })
  })
}

/**
 * Returns a copy of the plain objects and arrays of `value`, whose later changes never reach the copy.
 * Each getter stays a getter of the original object, and an object that several properties share stays
 * one object. Any other object stays as it is, and so does the `account` of an access key.
 */
function detach<value>(
  value: value,
  copies: Map<unknown, unknown> = new Map(),
): value {
  if (typeof value !== 'object' || value === null) return value
  const prototype = Object.getPrototypeOf(value)
  if (
    !Array.isArray(value) &&
    prototype !== Object.prototype &&
    prototype !== null
  )
    return value
  if (copies.has(value)) return copies.get(value) as value
  const copy = Array.isArray(value) ? [] : Object.create(prototype)
  copies.set(value, copy)
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!
    if ('value' in descriptor && key !== 'account')
      descriptor.value = detach(descriptor.value, copies)
    // A getter can depend on its object, such as one that reads a `WeakMap` by `this`.
    if (descriptor.get) descriptor.get = descriptor.get.bind(value)
    Object.defineProperty(copy, key, descriptor)
  }
  return copy
}

/** Copies the permission values that the browser request reads after the store settles. */
function copyPermissions(
  value: WithAccount | WithAddress,
): WithAccount | WithAddress {
  const { chainId, expiry, limits, scopes } = value
  const key = (() => {
    if ('address' in value) {
      const { access, address, type, witness } = value
      return { access, address, type, witness }
    }
    const { account } = value
    if (account) return { account }
    const { publicKey } = value
    return publicKey ? { publicKey, type: value.type } : {}
  })()
  return {
    ...key,
    chainId,
    expiry,
    limits: limits?.map(({ limit, period, spenders, token }) => ({
      limit,
      period,
      spenders: spenders && [...spenders],
      token,
    })),
    scopes:
      scopes === 'any'
        ? scopes
        : scopes?.map(({ address, recipients, selector }) => ({
            address,
            recipients: recipients && [...recipients],
            selector,
          })),
  }
}

function invalidSilent(parameters: redirect.signIn.Parameters) {
  return (
    parameters.prompt === 'none' &&
    (parameters.accessKey ||
      parameters.challenge !== undefined ||
      parameters.funding !== undefined)
  )
}

/**
 * Whether the copied inputs already distinguish two browser requests, before the chain and the
 * default permissions are known. Never evaluate a nested getter just to start store reads early.
 */
function distinctInputs(
  a: redirect.signIn.Parameters,
  b: redirect.signIn.Parameters,
) {
  const keys = Object.keys({ ...a, ...b }) as (keyof typeof a)[]
  return keys.some((key) => {
    const left = a[key]
    const right = b[key]
    if (typeof left === 'function' || typeof right === 'function') return true
    // The missing access key can resolve to the explicit one after the chain loads.
    if (key === 'accessKey' && (left === undefined || right === undefined))
      return false
    // Objects of equal contents join even when they are not the same object.
    return (
      left !== right && (typeof left !== 'object' || typeof right !== 'object')
    )
  })
}

/** How long a tab waits before another silent sign-in, in milliseconds: an hour. */
const silentInterval = 60 * 60 * 1000

/**
 * How long a tab waits before retrying a silent sign-in whose pushed request failed, in
 * milliseconds: a minute.
 */
const silentRetryInterval = 60 * 1000

/**
 * How long after a sign-in a sign-in of the same parameters joins it, in milliseconds: a second. A
 * double tap lands within it, before the browser covers the app or the page leaves.
 */
const joinInterval = 1000

/**
 * Returns a snapshot of a sign-in's parameters and the instance's defaults as JSON, with the keys of
 * each object in order and without its `undefined` values. A string and a bigint never share a
 * snapshot. Returns `undefined`, so the sign-in joins none, if any value is an object other than a
 * plain object or an array, whose values may come from its prototype, a function, such as of an
 * `accessKey`, whose result may change at each call, or a cycle.
 */
function snapshotOf(parameters: redirect.signIn.Parameters, defaults: unknown) {
  const opaque = Symbol('opaque')
  const seen = new Set<object>()
  const canonical = (value: unknown): unknown => {
    if (typeof value === 'bigint') return `n:${value}`
    if (typeof value === 'string') return `s:${value}`
    if (typeof value === 'function' || typeof value === 'symbol') return opaque
    if (typeof value !== 'object' || value === null) return value
    const prototype = Object.getPrototypeOf(value)
    if (
      seen.has(value) ||
      (!Array.isArray(value) &&
        prototype !== Object.prototype &&
        prototype !== null)
    )
      return opaque
    seen.add(value)
    if (Array.isArray(value)) {
      const items = value.map(canonical)
      seen.delete(value)
      return items.includes(opaque) ? opaque : items
    }
    const entries = Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, entry]) => [key, canonical(entry)] as const)
    seen.delete(value)
    return entries.some(([, entry]) => entry === opaque)
      ? opaque
      : Object.fromEntries(entries)
  }
  const snapshot = canonical({ defaults, parameters })
  if (snapshot === opaque) return undefined
  return JSON.stringify(snapshot)
}

/**
 * Returns whether `callback` would redeem a code of `pending`: a URL within its redirect URI, with
 * its `state`, and without a denial or a guest selection. Returns `false` for any callback that the
 * redemption refuses before it sends a request.
 */
function redeems(
  callback: string,
  pending: { redirectUri: string; state: string },
) {
  try {
    Callback.checkRedirectUri(callback, { redirectUri: pending.redirectUri })
    const url = Callback.url(callback)
    Callback.checkState(url, { state: pending.state })
    if (Callback.error(url, { redirectUri: pending.redirectUri })) return false
    return url.searchParams.getAll('code').at(-1) !== undefined
  } catch {
    return false
  }
}

/**
 * Marks the start of a silent sign-in of the app of `config` in `sessionStorage`, and returns
 * handles to roll back the mark when no request left, or shorten it to {@link silentRetryInterval}
 * when a pushed request failed. Returns `undefined` while the tab's mark has not expired, or when
 * the tab cannot read or write `sessionStorage`.
 */
function markSilent(
  config: Pick<Plugin.Context['config'], 'clientId' | 'url'>,
):
  | {
      retry: () => void
      rollback: () => void
    }
  | undefined {
  const key = silentKey(config)
  try {
    const previous = sessionStorage.getItem(key)
    const now = Date.now()
    const until = Number(previous)
    if (until > now) return undefined
    const value = String(now + silentInterval)
    sessionStorage.setItem(key, value)
    if (sessionStorage.getItem(key) !== value) return undefined
    return {
      retry() {
        try {
          if (sessionStorage.getItem(key) !== value) return
          sessionStorage.setItem(key, String(Date.now() + silentRetryInterval))
        } catch {
          // Storage became unavailable before the retry mark.
        }
      },
      rollback() {
        try {
          if (sessionStorage.getItem(key) !== value) return
          if (previous === null) sessionStorage.removeItem(key)
          else sessionStorage.setItem(key, previous)
        } catch {
          // Storage became unavailable before the rollback.
        }
      },
    }
  } catch {
    return undefined
  }
}

/**
 * Returns whether the tab's mark of a silent sign-in of the app of `config` has expired, without
 * marking. A tab that cannot read `sessionStorage` never may.
 */
function silentAllowed(
  config: Pick<Plugin.Context['config'], 'clientId' | 'url'>,
) {
  const key = silentKey(config)
  try {
    return !(Number(sessionStorage.getItem(key)) > Date.now())
  } catch {
    return false
  }
}

/** Returns the `sessionStorage` key of the silent sign-in mark of the app of `config` at its issuer. */
function silentKey(config: Pick<Plugin.Context['config'], 'clientId' | 'url'>) {
  return `tempo-id:silent:${JSON.stringify([new URL(config.url).origin, config.clientId])}`
}

export declare namespace redirect {
  type Options = {
    /**
     * Shows the sign-in URL, such as in a system browser, and resolves with the callback URL, or with
     * `undefined` when the user dismissed it. `options.redirectUri` is the redirect URI of the URL,
     * at which the callback returns. A callback URL with another scheme, host, or path redeems no
     * code. Absent, the page leaves for the URL, so outside a page, such as
     * in Node or React Native, `redirect.signIn` throws a `TypeError`.
     */
    open?:
      | ((url: string, options: open.Options) => Promise<string | undefined>)
      | undefined
    /**
     * Whether each request goes to `POST /oauth2/par` first
     * ([RFC 9126](https://www.rfc-editor.org/rfc/rfc9126)), so the URL holds only `client_id` and
     * `request_uri`, as
     * [Pushed authorization requests](https://github.com/tempoxyz/id/blob/main/docs/pushed-authorization-requests.md)
     * describes. Defaults to the instance's `par`, which is `true` with `clientSecret` or
     * `clientAssertion`, and `false` otherwise.
     */
    par?: boolean | undefined
  }

  namespace login {
    type Options = {
      /**
       * The name of the chain that the sign-in creates an account on, such as `testnet`, which the
       * page uses. Tempo ID offers a root account on that chain the upgrade to a configurable account.
       * The URL of a new handoff and the accepted `signInUrl` both name it. Defaults to none.
       */
      chain?: string | undefined
      /**
       * The absolute URL that Tempo ID returns to after the sign-in, on an enabled first-party app's
       * origin. Defaults to the request's URL, or the page's.
       */
      returnTo?: string | undefined
      /**
       * The sign-in page that `signOut` with `returnTo` resolved with, whose session handoff the
       * logout started. The page leaves for it in place of a new handoff, which saves a redirect.
       * Only an `https` or `http` URL of a `/login` page with `handoff`, whose `return_to` is on the
       * page's origin, counts. A server's response ignores it. Absent or otherwise, the sign-in
       * starts a new handoff.
       */
      signInUrl?: string | undefined
    }
  }

  namespace open {
    type Options = {
      /**
       * The redirect URI of the sign-in URL: the instance's `redirectUri`, also when an option of
       * `Accounts.create` overrides a preset's, or else the page's origin. A system browser closes
       * at a navigation to it.
       */
      redirectUri: string
    }
  }

  namespace signIn {
    type Parameters = {
      /**
       * The access key to request: what it may do, a function that returns it, or `false` for a
       * sign-in without an access key. Defaults to the instance's `accessKey`.
       */
      accessKey?: SignIn.AccessKeyOption
      /**
       * A message, as [Challenges](https://github.com/tempoxyz/id/blob/main/docs/challenges.md)
       * describes, which the session's `challengeSignature` signs as `address`. Without an access
       * key, the signature is over its EIP-191 hash, as `personal_sign` signs it. With one, the key
       * authorization's `witness` binds that hash, and the signature is the key authorization's,
       * also for an access key that another party holds, named by its `address`. Tempo ID's page
       * shows the message, from any app, with or without an access key.
       */
      challenge?: string | undefined
      /**
       * The amount that the app needs in the user's Tempo Account. After the approval, an account
       * that holds less opens Tempo ID's funding page before the callback, as
       * [Funding hints](https://github.com/tempoxyz/id/blob/main/docs/funding-hints.md) describes.
       */
      funding?: Funding.Funding | undefined
      /**
       * The address that Tempo ID's sign-in page fills in its email field, as OpenID Connect's
       * `login_hint`, such as the email of a session whose refresh Tempo ID refused. The field stays
       * editable. Defaults to the saved session's email. A sign-in that overlaps a
       * sign-out uses only an explicit `loginHint`.
       */
      loginHint?: string | undefined
      /**
       * The organization ID, `org_` and 24 base62 characters, whose member signs in. The ID token and
       * the access token then name it as `org_id`, with the user's role as `org_role`. Needs the
       * `openid` scope. A user who is not a member returns with `access_denied` and the reason
       * `organization_membership_required`.
       *
       * Tokens that name no membership of it, such as from an earlier Tempo ID, fail with the reason
       * `organization_membership_required`.
       * Absent, the request names no organization.
       */
      organization?: string | undefined
      /**
       * `none` signs in only a browser that holds a Tempo ID session, and shows no Tempo ID page, as
       * OpenID Connect's `prompt=none`. Without a Tempo ID session, the callback restores no session,
       * and no error. It skips the default access key and takes no `accessKey`, `challenge`, or
       * `funding`. A tab tries at most once an hour, so a page that calls it at each load never
       * loops. After a failed pushed request, it waits a minute. Without `open`, a call at the
       * redirect URI itself replaces the page's history entry, so Back opens the page before it.
       *
       * With `open`, a sign-out before it returns `undefined` without a request. Without `open`,
       * the callback's page restores no session after a sign-out without `everywhere`, and revokes
       * the refresh token. During another tab's sign-out with `everywhere`, it sends no revocation,
       * since that logout ends the token.
       */
      prompt?: 'none' | undefined
      /**
       * The [registered resources](https://github.com/tempoxyz/id/blob/main/docs/resources.md)
       * (RFC 8707) that the tokens are for, such as `https://mercator.sh/mcp`. Each access token
       * names them as `aud`, and each refresh keeps them. A pushed request, with `par`, names at
       * most one. An unknown or disabled resource fails with
       * [`invalid_target`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#invalid_target).
       * Defaults to the instance's `resource`, or else Tempo ID's origin.
       */
      resource?: Accounts.Config['resource']
    }
  }
}

/**
 * Returns the store's key of the email of the app's last signed-in user. The key names the
 * deployment and the app, as the session's key does.
 */
function hintKey(config: Plugin.Context['config']) {
  return `tempo-id:login-hint:${JSON.stringify([new URL(config.url).origin, config.clientId])}`
}

/**
 * Returns the store's key of a sign-out in an app that signs in through a system browser. The key
 * names the deployment and the app, as the session's key does.
 */
function signedOutKey(config: Plugin.Context['config']) {
  return `tempo-id:signed-out:${JSON.stringify([new URL(config.url).origin, config.clientId])}`
}

/**
 * Returns the store's key of the last sign-out flag that a sign-in answered, on a store without an
 * atomic removal of the flag.
 */
function answeredKey(config: Plugin.Context['config']) {
  return `tempo-id:signed-out-answered:${JSON.stringify([new URL(config.url).origin, config.clientId])}`
}

/**
 * The results and failures of `Actions.redirect.complete` that an instance applied, of every instance
 * on the page. Each maps to a promise that resolves once the store holds the instance's session, or
 * the application ended without one. It never rejects.
 */
const applied = new WeakMap<object, Promise<void>>()

/** Stores that started completing a redirect callback on this page. */
const completedStores = new WeakSet<object>()

export namespace machines {
  /**
   * One sign-in that leaves the page. The page takes clicks until Tempo ID responds, so a second
   * sign-in of the same request joins this one while it is `leaving`.
   *
   * | State     | A sign-in of the same request |
   * | --------- | ----------------------------- |
   * | `leaving` | Joins this one.               |
   * | `settled` | Starts its own.               |
   */
  export const leave = setup({
    actors: {
      /** Reports that the page stays, until the machine leaves `leaving`. `redirect.ts` provides it. */
      page: fromCallback<leave.Event>(() => {}),
    },
    delays: {
      /** The time after the start in which a sign-in of the same request joins. */
      joinInterval,
    },
    types: {
      context: {} as leave.Context,
      events: {} as leave.Event,
      input: {} as leave.Input,
    },
  }).createMachine({
    context: (args) => ({ request: args.input.request }),
    id: 'leave',
    initial: 'leaving',
    states: {
      leaving: {
        after: { joinInterval: 'settled' },
        initial: 'pending',
        invoke: { src: 'page' },
        on: { 'page.stay': 'settled', 'signIn.fail': 'settled' },
        states: {
          assigned: { on: { 'page.displace': '#leave.settled' } },
          pending: { on: { 'page.leave': 'assigned' } },
        },
      },
      settled: { type: 'final' },
    },
  })

  /** The types of {@link leave}. */
  export namespace leave {
    /** The context of the machine. */
    export type Context = {
      /**
       * The snapshot of the sign-in's parameters and of the instance's defaults. `undefined` for a
       * request that no other sign-in joins, such as one with a function as `accessKey`.
       */
      request: string | undefined
    }

    /** An event of the machine. */
    export type Event =
      /** An earlier sign-in assigned the location. */
      | { type: 'page.displace' }
      /** This sign-in assigned the location. */
      | { type: 'page.leave' }
      /** The page returned from the back-forward cache, or the user stopped the navigation. */
      | { type: 'page.stay' }
      /** The sign-in failed before the page left. */
      | { type: 'signIn.fail' }

    /** The input of the machine. */
    export type Input = Context

    /** A running sign-in that leaves the page. */
    export type Actor = ActorRefFrom<typeof leave>

    /** A snapshot of the machine. */
    export type Snapshot = SnapshotFrom<typeof leave>
  }

  /** Returns whether a sign-in of `options.request` joins the one of `snapshot`. */
  export function joins(snapshot: leave.Snapshot, options: joins.Options) {
    if (options.signingOut || options.request === undefined) return false
    return (
      snapshot.matches('leaving') &&
      snapshot.context.request === options.request
    )
  }

  export declare namespace joins {
    type Options = leave.Input & {
      /** A pending sign-out has no stable version to match. */
      signingOut?: boolean
    }
  }
}
