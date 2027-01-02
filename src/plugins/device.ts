/**
 * The plugin of sign-in with the device grant (RFC 8628), such as for a CLI.
 * @module
 */
import type { Account } from 'viem/tempo'
import { type Config, SupersededError } from '../Accounts.js'
import * as DeviceActions from '../actions/device.js'
import type * as Funding from '../internal/Funding.js'
import * as Signal from '../internal/Signal.js'
import * as SignIn from '../internal/SignIn.js'
import * as StoreValue from '../internal/StoreValue.js'
import * as Plugin from '../Plugin.js'
import type { Permissions, WithAccount } from '../Permissions.js'
import type * as Session from '../Session.js'
import type { Store } from '../Store.js'

/**
 * The plugin has no `onCode`, so the device grant cannot show its user code. `device.request` and
 * `device.signIn` throw it before any request. The `viem` plugin's retry then rejects with the
 * transaction's own error. Match it by `name`.
 */
export class OnCodeRequiredError extends Error {
  override readonly name = 'Plugins.device.OnCodeRequiredError'

  constructor() {
    super(
      'The device grant has no handler of its user code. Pass `onCode` to `device()`, or use `device.authorize` and `device.poll`.',
    )
  }
}

/**
 * Returns the plugin of sign-in with the
 * [device grant](https://github.com/tempoxyz/id/blob/main/docs/device-grant.md)
 * ([RFC 8628](https://www.rfc-editor.org/rfc/rfc8628)), such as for a CLI, which adds
 * `device.signIn`, `device.authorize`, and `device.poll`. The sign-in passes the user code to
 * `onCode`, waits for the user to approve it on Tempo ID's device page in any browser, sets the
 * instance's session, and returns it. No redirect URI or local server is involved. `authorize` and
 * `poll` run the same grant across requests, such as on a backend, and set no session.
 *
 * The `viem` plugin's retry shows the code of its device grant through `onCode` too, for a
 * transaction above the balance or the limit of the access key. For a balance, the code's `funding`
 * names the balance that the account must hold, so the app can ask for a deposit.
 *
 * The user approves the limits of the grant's access key, so they may exceed the headless
 * [ceiling](https://github.com/tempoxyz/id/blob/main/docs/permissions.md#headless-ceiling).
 * Outside a browser, an instance with a `cli:` client ID keeps the session in the file that every
 * CLI of the user shares, `~/.tempo/id/store.json`. An instance with a registered client ID holds
 * the session only with a `store`, such as `Store.file()`. With `store: false`, a `cli:` instance
 * holds no session either, as a service that signs in many users needs.
 *
 * @example
 * ```ts
 * import { Accounts } from 'accounts'
 * import { device } from 'accounts/plugins'
 *
 * const accounts = Accounts.create({
 *   accessKey: () => ({
 *     expiry: '7d',
 *     limits: [{ limit: '100', token: 'ousd' }],
 *   }),
 *   clientId: 'cli:acme-deploy',
 *   plugins: [
 *     device({
 *       onCode: (code) =>
 *         console.log(
 *           `Open ${code.verificationUriComplete}, and confirm ${code.userCode}.`,
 *         ),
 *     }),
 *   ],
 * })
 *
 * if (!(await accounts.session.get())) await accounts.device.signIn()
 * ```
 */
export function device(options: device.Options = {}) {
  const { device: name, onCode } = options
  // The sign-ins in progress of each instance, with whether a completed change overtook each. An
  // instance without a session serves many users, and saves none, so no change of one user's ends
  // another's sign-in.
  const pending = new WeakMap<Config, Set<Entry>>()

  /** Aborts each sign-in of the instance that a completed sign-out overtook. */
  function abort(context: Plugin.Context) {
    for (const entry of pending.get(context.config) ?? [])
      if (entry.overtaken()) entry.controller.abort()
  }

  return Plugin.from({
    actions: (context) => {
      /**
       * Starts the device grant, passes its code to `onCode`, and resolves with the authorization
       * once the user approves the code. An aborted request shows no code.
       */
      async function request(
        parameters: device.request.Parameters,
      ): Promise<device.request.ReturnType> {
        if (!onCode) throw new OnCodeRequiredError()
        const { signal } = parameters
        // The request names the instance's chain, so the stored selection loads first. A failed read
        // keeps the chain.
        await context.chain.load().catch(() => undefined)
        // A grant without an access key or a challenge only signs the user in.
        const accessKey = SignIn.accessKey(context, parameters.accessKey, {
          account: parameters.account !== false,
          challenge: parameters.challenge !== undefined,
        })

        // An abort rejects the code request and `onCode` at once, and aborts the code request's
        // fetch, so a stalled request holds no connection. The wait lets a poll in flight
        // finish, so an approval that it carries reaches the caller, which revokes its tokens. React
        // Native's `AbortSignal` has no `reason`.
        const reason = () =>
          signal?.reason ??
          Object.assign(new Error('The request was aborted.'), {
            name: 'AbortError',
          })
        if (signal?.aborted) throw reason()
        // The call removes its listener once it settles, so a signal that many calls share, such as
        // a CLI's Ctrl+C, keeps none of them.
        let abort_signal: (() => void) | undefined
        // The code request's own signal, since a fetch can keep its listener on the signal it takes.
        const controller = new AbortController()
        const aborted = new Promise<never>((_, reject) => {
          abort_signal = () => {
            const error = reason()
            controller.abort(error)
            reject(error)
          }
          signal?.addEventListener('abort', abort_signal, { once: true })
        })
        aborted.catch(() => undefined)
        /** Settles with `promise`, or rejects at once when `signal` aborts. */
        const until = <value>(promise: Promise<value>) =>
          Promise.race([promise, aborted])

        try {
          const grant = await until(
            DeviceActions.authorize(context.config, {
              accessKey,
              account:
                typeof parameters.account === 'string'
                  ? parameters.account
                  : undefined,
              challenge: parameters.challenge,
              device: parameters.device ?? name,
              funding: parameters.funding,
              resource: parameters.resource,
              scope: parameters.scope,
              signal: controller.signal,
            }),
          )
          const now = context.config.deviceCodeNow ?? Date.now
          const deadline = now() + grant.expiresIn * 1000
          const shown = onCode({
            expiresIn: grant.expiresIn,
            funding: parameters.funding,
            userCode: grant.userCode,
            verificationUri: grant.verificationUri,
            verificationUriComplete: grant.verificationUriComplete,
          })
          if (shown) {
            // At expiry, let the grant report its own error without sending a poll. The timer reads
            // the clock again at each interval, as the grant's wait does, so a jump of the clock,
            // such as after a sleep, ends the race.
            let timer: ReturnType<typeof setTimeout> | undefined
            const expiry = new Promise<void>((resolve) => {
              const arm = () => {
                const left = deadline - now()
                if (left <= 0) return resolve()
                timer = setTimeout(
                  arm,
                  Math.min(left, grant.interval * 1000, 2 ** 31 - 1),
                )
              }
              arm()
            })
            try {
              await until(Promise.race([shown, expiry]))
            } finally {
              clearTimeout(timer)
            }
          }
          return await grant.wait({ signal })
        } finally {
          if (abort_signal) signal?.removeEventListener('abort', abort_signal)
        }
      }

      return {
        /**
         * Starts the device grant for an access key, and returns its code and the device code that
         * `poll` redeems. Sets no session, so a backend can start the grant in one request and poll
         * in later ones. The grant uses the stored chain selection, as `device.signIn` does.
         * Keep `deviceCode` as secret as a session until the code expires.
         *
         * @throws {Accounts.RequestError} When Tempo ID refuses the code request, or the code request
         *   receives no response, as `device.signIn` lists.
         * @throws {Accounts.RequestError} With `server_error` and the HTTP response status, when the code response holds
         *   no device code, user code, verification URI, or positive lifetime. Check `url`.
         * @throws {Accounts.RequestError} With `invalid_public_key` and status 0, before any request,
         *   when `accessKey.publicKey` holds no uncompressed public key, such as a private key in its
         *   place. The error quotes none of the value.
         * @throws {Accounts.RequestError} With `invalid_claim` and status 0, before any request, for a
         *   `claim` without exactly one local secp256k1 owner that meets its threshold. A grant with
         *   `claim` returns `claim`, which `poll` passes again, and which `Claim.verify` checks a
         *   `claim_pending` poll against.
         *
         * @example
         * ```ts
         * const { deviceCode, verificationUriComplete } = await accounts.device.authorize({
         *   accessKey: {
         *     expiry: '1d',
         *     limits: [{ limit: '10', token: 'ousd' }],
         *     publicKey,
         *   },
         * })
         * ```
         */
        async authorize(
          parameters: device.authorize.Parameters,
        ): Promise<device.authorize.ReturnType> {
          await Signal.abortable(
            context.chain.load().catch(() => undefined),
            {
              signal: parameters.signal,
            },
          )

          // A claim's access key takes the instance's access key, or the default one.
          const grant = await DeviceActions.authorize(context.config, {
            ...parameters,
            ...(parameters.claim
              ? {
                  accessKey:
                    parameters.accessKey ??
                    (SignIn.accessKey(context, undefined) as
                      | Permissions
                      | undefined),
                }
              : {}),
            device: parameters.device ?? name,
          })
          return {
            claim: grant.claim,
            deviceCode: grant.deviceCode,
            expiresIn: grant.expiresIn,
            interval: grant.interval,
            userCode: grant.userCode,
            verificationUri: grant.verificationUri,
            verificationUriComplete: grant.verificationUriComplete,
          }
        },
        /**
         * Starts the funding code of the guest account that `guest` proves, and passes the code to
         * `onCode`, as `Actions.device.fund` describes. A guest payment outside a page, such as a
         * CLI's `pay`, calls it for a guest account that holds less than the payment on a chain
         * without a faucet, then waits for the funds. An aborted call shows no code.
         *
         * @throws {Accounts.RequestError} As `Actions.device.fund` throws it, such as with
         *   `upstream_unavailable` and status 503 when Tempo ID cannot read the guest account's
         *   balance. Retry later.
         * @throws {Plugins.device.OnCodeRequiredError} Without the plugin's `onCode`, before any
         *   request.
         *
         * @example
         * ```ts
         * const code = await accounts.device.fundGuest({
         *   funding: { amount: '5', token: 'ousd' },
         *   guest,
         * })
         * ```
         */
        async fundGuest(
          parameters: device.fundGuest.Parameters,
        ): Promise<device.fundGuest.ReturnType> {
          if (!onCode) throw new OnCodeRequiredError()
          const { signal } = parameters
          const reason = () =>
            signal?.reason !== undefined
              ? signal.reason
              : Object.assign(new Error('The request was aborted.'), {
                  name: 'AbortError',
                })
          if (signal?.aborted) throw reason()
          // The call removes its listener once it settles, so a signal that many calls share, such
          // as a CLI's Ctrl+C, keeps none of them.
          let abort_signal: (() => void) | undefined
          // The code request's own signal, since a fetch can keep its listener on the signal it
          // takes.
          const controller = new AbortController()
          const aborted = new Promise<never>((_, reject) => {
            abort_signal = () => {
              const error = reason()
              controller.abort(error)
              reject(error)
            }
            signal?.addEventListener('abort', abort_signal, { once: true })
          })
          aborted.catch(() => undefined)
          /** Settles with `promise`, or rejects at once when `signal` aborts. */
          const until = <value>(promise: Promise<value>) =>
            Promise.race([promise, aborted])

          try {
            const code = await until(
              DeviceActions.fund(context.config, {
                ...parameters,
                device: parameters.device ?? name,
                signal: controller.signal,
              }),
            )
            if (signal?.aborted) throw reason()
            // A guest payment's hint is a shortfall, not a balance, so it stays out of `Code.funding`.
            await until(
              Promise.resolve(
                onCode({
                  expiresIn: code.expiresIn,
                  userCode: code.userCode,
                  verificationUri: code.verificationUri,
                  verificationUriComplete: code.verificationUriComplete,
                }),
              ),
            )
            return code
          } finally {
            if (abort_signal) signal?.removeEventListener('abort', abort_signal)
          }
        },
        /**
         * Sends one poll of a device code that `authorize` started, as `Actions.device.poll` does.
         * Returns `pending` until the user decides, with `slowDown` when the poll came before the
         * interval, and `approved` with the authorization once. Sets no session. For a grant with
         * `claim`, a poll that passes `authorize`'s `claim` returns `claim_pending` once the user
         * approves, until the owner key's signature of the claim is submitted, as
         * `Actions.device.poll` describes.
         *
         * `accessKey` names the same access key as `authorize`, or `false` for a grant that signs a
         * challenge alone. The authorization of such a grant holds the tokens, the user, `address`,
         * and `challengeSignature`. With `accessKey: false`, an approval without `challengeSignature`
         * throws, unless the poll passes `challenged: false` for a grant without a challenge.
         *
         * @throws {Accounts.RequestError} When the token endpoint refuses the poll, with one of these
         *   `code` values:
         *   - `access_denied`: The user denied the code.
         *   - `expired_token`: The code expired.
         *   - `invalid_grant`: The code was already collected, is unknown, or belongs to another
         *     client ID. A poll whose approval received no response collected it, and its tokens
         *     stay live until they expire. Request a new code. With the `reason`
         *     `organization_app_access_required`, `organization_membership_required`, or
         *     `sso_required`, Tempo ID refused the user's organization, and a new code meets the same
         *     refusal.
         * @throws {Accounts.RequestError} For a poll without a decision, after which the code stays
         *   valid. A poll without a response, such as offline, or without its response and body for 25
         *   seconds, has `server_error` and status 0, and `cause` holds the platform's error. Poll
         *   again.
         * @throws {Accounts.RequestError} With `server_error` and status 200, after the approval, when
         *   the token response holds a key authorization that does not parse, such as of a newer
         *   signature type. The approval redeemed the code, so a later poll fails with
         *   `invalid_grant`. The error quotes none of it. Update the package, then start a new grant.
         * @throws {Accounts.RequestError} With `server_error` and status 200, after the approval, when
         *   the key authorization authorizes another access key than `accessKey` names, such as the
         *   access key of another grant. The approval redeemed the code. The poll tries to revoke
         *   the refresh token, and the access token stays live until it expires. Pass the access
         *   key of `authorize`, then start a new grant.
         * @throws {Accounts.RequestError} With `invalid_public_key` and status 0, before any request,
         *   as `device.authorize` throws it.
         * @throws {Accounts.RequestError} For a grant with `claim`, as `Actions.device.poll` lists:
         *   `claim_pending` for a poll without `claim`, and `server_error` with status 200 for tokens
         *   of another account than the claimed one.
         *
         * @example
         * ```ts
         * const result = await accounts.device.poll({
         *   accessKey: { publicKey },
         *   deviceCode,
         * })
         * if (result.status === 'approved') await save(result.authorization.accessKey)
         * ```
         */
        poll<
          const parameters extends device.poll.Parameters =
            device.poll.Parameters,
        >(parameters: parameters): Promise<device.poll.ReturnType<parameters>> {
          return DeviceActions.poll(context.config, parameters) as Promise<
            device.poll.ReturnType<parameters>
          >
        },
        /**
         * Starts the device grant, and passes its code to `onCode`. It then polls until the user
         * approves the code, and returns the authorization, as `device.poll` returns it. Sets no
         * session, so the caller checks and keeps the authorization, such as the `viem` plugin's
         * retry, which keeps it only for the same user and Tempo Account. It takes the parameters of
         * `device.signIn`, where `account` can also be the address of the Tempo Account that the
         * access key acts for. `signal` aborts the code request and stops the polls. An aborted call
         * shows no code.
         *
         * @throws {Accounts.RequestError} As `device.signIn` throws it.
         * @throws {Plugins.device.OnCodeRequiredError} Without the plugin's `onCode`.
         * @throws {TypeError} Before any request, for the address of an `account` without an access
         *   key, such as with a `challenge` alone.
         *
         * @example
         * ```ts
         * const authorization = await accounts.device.request({
         *   accessKey: { expiry: '1d', limits: [{ limit: '10', token: 'ousd' }] },
         * })
         * ```
         */
        request,
        /**
         * Starts the device grant, and passes its code to `onCode`. It then polls until the user
         * approves the code, sets the instance's session, and returns it. The session holds no Tempo
         * Account. The grant requests the access key of the call or the instance, unless it carries
         * `challenge`, which the account then signs as the session's `challengeSignature`. A grant
         * without an access key or a challenge, such as with `accessKey: false` or `account: false`,
         * only signs the user in. Tempo ID creates a Tempo Account for a user without one, unless the
         * app's first account is `none`.
         *
         * If a poll fails with a network error, a rate limit, or a server error, the wait doubles,
         * up to 8 intervals, until a poll is answered. The poll continues until the code expires. A
         * poll without its response and body for 25 seconds fails with a network error.
         *
         * The code expires after 10 minutes, or after 5 minutes with an access key or a `challenge`,
         * including the time in `onCode`. The first poll follows the code response by the grant's
         * interval, so the time in `onCode` counts toward the interval.
         *
         * If the instance signs out first, the sign-in sends no further poll. A poll in flight
         * finishes, and the sign-out revokes the tokens of an approval that it carries.
         *
         * If `signal` aborts, such as at a timeout or a Ctrl+C, the sign-in sends no
         * further poll, changes no session, and rejects with the signal's reason. A poll in flight
         * finishes, and an approval that it carries signs in.
         *
         * With `guest: true`, a request without a challenge adds `guest=offer`, so Tempo ID's
         * device page offers "Continue as guest". The poll then refuses the code with
         * `guest_selected`, and the call sets and returns a guest session in place of the refusal.
         *
         * @throws {Accounts.RequestError} When Tempo ID refuses the code request, with one of these
         *   `reason` values, which [Errors](https://github.com/tempoxyz/id/blob/main/docs/errors.md)
         *   describes:
         *   - `rejected`: `clientId` names no enabled public first-party device app.
         *   - `invalid_target`: `resource` names a resource that is not registered, or is disabled.
         *   - `invalid_scope`: `scope` names a resource's own scope that the request names no
         *     resource for, or that the resource does not define or the app may not request.
         *   - `invalid_chain`, `missing_key`, `missing_permissions`, `invalid_public_key`,
         *     `invalid_expiry`, `expiry_passed`, `empty_limits`, `empty_scopes`, `duplicate_limit`,
         *     `unsupported_token`, `invalid_period`, `scope_without_limit`, `unsupported_call`,
         *     `duplicate_scope`, `invalid_recipients`: The access key breaks a
         *     [key rule](https://github.com/tempoxyz/id/blob/main/docs/errors.md#access-key-rules).
         *   - `invalid_expiry` or `invalid_period` with status 0: `accessKey.expiry` is not a
         *     whole number of seconds or holds milliseconds, or an `accessKey.limits` `period` is fractional, negative,
         *     or above `Number.MAX_SAFE_INTEGER` seconds. The call throws before the request that
         *     carries the access key.
         *     `invalid_expiry` also covers an `accessKey.expiry` duration that ends after the year
         *     33658.
         *   - `invalid_field` with status 0: An `accessKey.limits` entry is negative or exceeds 256 bits, or a `funding`
         *     amount, currency, or token is malformed, with the `field`, such as `funding.amount`. The
         *     call throws before the request that carries the access key.
         *   - `empty_limits` or `empty_scopes` with status 0: `accessKey.limits` or
         *     `accessKey.scopes` is empty. The call throws before the request that carries the access
         *     key.
         *   - `duplicate_scope` or `invalid_recipients` with status 0: Two `accessKey.scopes`
         *     name one call on a target, or `spenders` or a scope's `recipients` hold the zero
         *     address or a repeated address. The call throws before the request that carries the
         *     access key.
         *   - `scope_without_limit` with status 0: An `accessKey.scopes` entry names a token that
         *     Tempo ID lists, such as pathUSD, which `accessKey.limits` leaves out. The call throws
         *     before the request that carries the access key.
         *   - `invalid_field`, `rate_limited`, `upstream_unavailable`, `unexpected`: A field is
         *     missing or malformed, or a retry later may succeed.
         * @throws {Accounts.RequestError} With `server_error` and status 0, when the code request
         *   receives no response, such as offline, or no response and body within 25 seconds. `cause`
         *   holds the platform's error.
         * @throws {Accounts.RequestError} With `redirect_refused` and status 0, before `onCode`, when
         *   `url` answers the code request with a redirect. Set `url` to the origin of Tempo ID.
         * @throws {Accounts.RequestError} With `server_error` and the HTTP response status, before `onCode`, when the
         *   code response holds no device code, user code, verification URI, or positive lifetime.
         *   Check `url`.
         * @throws {Accounts.RequestError} While the call polls, with one of the `code` values of
         *   `device.poll` from the token endpoint: `access_denied`, `expired_token`, or
         *   `invalid_grant`.
         * @throws {Accounts.RequestError} With `server_error` and status 200, after the approval, when
         *   the token response holds a key authorization that does not parse, such as of a newer
         *   signature type. The error quotes none of it. Update the package, then sign in again.
         * @throws {Accounts.RequestError} With `expired_token`, when the code expires, even during `onCode` before the
         *   first poll. A poll without a response by then ends at the expiry. If the last
         *   poll failed with a network error, a rate limit, or a server error, `cause` holds that
         *   error. Request a new code.
         * @throws {Accounts.SupersededError} When another `device.signIn` of the instance or a sign-out
         *   completed while this sign-in was pending. The other sign-in throws it once the store holds
         *   its session, so one whose save fails ends no other. A sign-out of the instance throws it once the sign-out completes. Both also
         *   apply while the code request or `onCode` is pending, and no poll follows. The call
         *   revokes the tokens of an approval that a poll in flight carries, and a revocation
         *   without an answer stays for the next sign-out. A sign-in that
         *   starts while a sign-out runs requests no code until the sign-out settles. It then throws
         *   for a sign-out with `everywhere`, and continues after one without, unless another
         *   sign-out started here, or another tab signed in or out, while it ran.
         *   An instance without a session, such as a backend's, keeps its sign-ins.
         * @throws {Error} With the reason of `signal` once it aborts, or an `AbortError` where the
         *   platform's `AbortSignal` has no `reason`. An aborted call shows no code.
         * @throws {Store.InvalidFileError} Before the code request, when the `Store.file` file holds
         *   no valid JSON object. Remove the file, and sign in again.
         * @throws {Error} Before the code request, with the store's error, when the read of the store
         *   fails, such as for a database that does not respond. The store also holds the session,
         *   so its save would fail after the user approves the code. A stored chain selection that
         *   throws `Store.InvalidValueError` keeps the configured chain instead.
         * @throws {Error} Before the code request, with the file system's error, such as `EACCES`, when
         *   the program cannot write to the folder of the `Store.file` file.
         * @throws {Plugins.device.OnCodeRequiredError} Without the plugin's `onCode`, since the user
         *   then never sees the code.
         *
         * @example
         * ```ts
         * const session = await accounts.device.signIn()
         * ```
         */
        async signIn(
          parameters: device.signIn.Parameters = {},
        ): Promise<Session.GuestSession | Session.Session> {
          if (!onCode) throw new OnCodeRequiredError()
          // The request names the instance's chain, so the stored selection loads first. The store
          // also holds the session, so after a failed read its save fails too, and the sign-in
          // rejects before the user approves a code. An entry that holds no valid value fails its
          // own read only. The change starts at the call, so a sign-out after it overtakes it.
          const loading = context.chain.load()
          const change = context.session.change({
            followsSignOut: true,
            loading: loading.catch(() => undefined),
            // The instance holds one session, so the user completed one sign-in of several. The polls
            // of the others would otherwise run until their codes expire. A failed save leaves no
            // session, so the others continue. A sign-in that an `afterSignIn` hook starts follows
            // this one, and those hooks run later.
            onSaved() {
              for (const other of entries)
                if (other !== entry) other.controller.abort()
            },
            signIn: true,
          })
          // The sign-in registers before its first await, so a sign-out at any later point ends it.
          const controller = new AbortController()
          // `signal` stops the polls as `device.request` does, and rejects with its reason.
          const { signal } = parameters
          const stop = new AbortController()
          // React Native's `AbortSignal` has no `reason`, and Hermes has no `DOMException`.
          const stopped = new Promise<never>((_, reject) =>
            stop.signal.addEventListener(
              'abort',
              () =>
                reject(
                  stop.signal.reason !== undefined
                    ? stop.signal.reason
                    : Object.assign(new Error('The sign-in was aborted.'), {
                        name: 'AbortError',
                      }),
                ),
              { once: true },
            ),
          )
          stopped.catch(() => undefined)
          const abort_signal = () => stop.abort(signal?.reason)
          controller.signal.addEventListener('abort', () => stop.abort(), {
            once: true,
          })
          if (signal?.aborted) abort_signal()
          else signal?.addEventListener('abort', abort_signal, { once: true })
          const entry = { controller, overtaken: change.overtaken }
          const entries = pending.get(context.config) ?? new Set()
          pending.set(context.config, entries.add(entry))
          // React Native's `AbortSignal` has no `reason`, so the sign-out's error comes from here.
          const cancelled = new Promise<never>((_, reject) =>
            controller.signal.addEventListener(
              'abort',
              () => reject(new SupersededError()),
              { once: true },
            ),
          )
          cancelled.catch(() => undefined)
          /** Settles with `promise`, or rejects at once when a sign-out or `signal` ends the sign-in. */
          const until = <value>(promise: Promise<value>) =>
            Promise.race([promise, cancelled, stopped])
          /**
           * Rethrows the error of an abort of `signal`. The app chose its reason, so even a refusal
           * marked `signedIn` runs no cleanup of the session that the sign-in started from.
           */
          const fail = async (error: unknown): Promise<never> => {
            const aborted =
              stop.signal.aborted &&
              (error === stop.signal.reason ||
                (error instanceof Error && error.name === 'AbortError'))
            if (!aborted) return change.fail(error)
            await change.check()
            // The request and its wait replace a `null` reason with an `AbortError`.
            throw stop.signal.reason !== undefined ? stop.signal.reason : error
          }
          try {
            // A sign-out with `everywhere` that runs at the call overtakes the sign-in once it settles,
            // so the sign-in waits for any sign-out beside the read of the store, and shows no code
            // that the user approves in vain. Without a sign-out, the wait ends at once.
            const [, signingOut] = await until(
              Promise.all([
                Promise.all([
                  loading.catch((error: unknown) => {
                    // A store that parses each entry alone, such as `Store.postgres`, saves the
                    // session under its own entry, so an invalid selection keeps the configured
                    // chain.
                    if (error instanceof StoreValue.InvalidValueError)
                      return undefined
                    throw error
                  }),
                  writable(context.config.store, { signal: stop.signal }),
                ]).catch((error: unknown) => {
                  // The sign-out that aborted the sign-in ended the session already, so the change
                  // runs no cleanup of its own.
                  if (controller.signal.aborted) throw new SupersededError()
                  // An abort of `signal` rejected the call already, so a later failure changes nothing.
                  if (stop.signal.aborted) return undefined
                  return change.fail(error)
                }),
                context.session.ended(),
              ]),
            ).catch((error: unknown) => {
              // A sign-out also aborts `stop`, and either rejection can win the race.
              if (controller.signal.aborted) throw new SupersededError()
              // An abort of `signal` during a read that stalls rejects with its reason.
              if (stop.signal.aborted) return fail(error)
              throw error
            })
            if (signingOut) await change.check()
            // The request rejects at the abort, except in its wait, which lets a poll in flight
            // finish. So an approval in flight reaches the commit, which revokes its tokens.
            const result = await request({
              ...parameters,
              signal: stop.signal,
            }).catch((error: unknown) => {
              // An aborted sign-in received no tokens, and the sign-out that aborted it ended the
              // session already, so it fails without the cleanup of an overtaken change.
              if (controller.signal.aborted) throw new SupersededError()
              // The user selected "Continue as guest", which issues no tokens.
              if (SignIn.guestSelected(context, error)) return undefined
              return fail(error)
            })
            // Another sign-in completed while the poll that carried this approval was in flight. The
            // instance keeps that session, so no one uses these tokens. The session revokes them
            // beside the call, and keeps a token without an answer for the next sign-out. A sign-out
            // also aborts the sign-in, and the commit below then revokes them.
            if (controller.signal.aborted && !change.overtaken()) {
              if (result) context.session.discard(SignIn.toSession(result))
              throw new SupersededError()
            }
            if (!result)
              return await SignIn.guest(context, {
                change,
                signal: stop.signal,
              }).catch((error: unknown) => {
                // Another sign-in completed while the guest session loaded.
                if (controller.signal.aborted) throw new SupersededError()
                throw error
              })
            const session = SignIn.toSession(result)
            await change.commit(session)
            return session
          } finally {
            signal?.removeEventListener('abort', abort_signal)
            entries.delete(entry)
            // An abort of `signal` ends the sign-in without a commit or a failure of the change.
            change.release()
          }
        },
      }
    },
    hooks: {
      // Another tab's sign-out runs only this hook.
      afterSignOut(context) {
        abort(context)
      },
      // A sign-out that rejects, such as for a revocation without an answer, runs no `afterSignOut`,
      // but it overtakes the sign-ins too. The session's sign-out starts once this hook yields, and
      // `ended` settles with it, also when it rejects.
      beforeSignOut(context) {
        // The wait runs beside the sign-out, so the hooks of later plugins start at once. It never
        // rejects, since `ended` never rejects.
        void (async () => {
          await Promise.resolve()
          await context.session.ended()
          abort(context)
        })()
      },
    },
    id: 'device',
  })
}

/**
 * Rejects with the store's error when the program cannot write to the file of a `private` store,
 * such as in a folder that another user owns. The store's `lock` writes and removes a file beside
 * it, as each save does. Every sign-in takes one key, so the next one removes the lock file of a
 * process that ended during the check. A `local` store, such as the `expo` preset's, holds no file.
 * Any other store resolves at once, since a write to a database costs the sign-in a round trip.
 */
async function writable(
  store: Store | undefined,
  options: { signal: AbortSignal },
) {
  if (!store?.private || store.local) return
  await store.lock?.(
    'tempo-id:device:writable',
    () => Promise.resolve(),
    options,
  )
}

/** A sign-in in progress of the device plugin. */
type Entry = {
  /** Aborts the sign-in. */
  controller: AbortController
  /** Returns whether a change that overtakes the sign-in completed. */
  overtaken: () => boolean
}

export declare namespace device {
  type Options = {
    /**
     * The name that the device page shows for each code request of the instance, up to 64
     * characters, such as `Build server`. The `viem` plugin's retry sends it too. The `device` of a
     * call replaces it. Defaults to the hostname in Node, Bun, and Deno, or `Unknown device`.
     */
    device?: string | undefined
    /**
     * Shows the user code and the page to approve it on, such as in a terminal. `device.signIn`
     * needs it, and so does the `viem` plugin's retry outside a page. Absent, only
     * `device.authorize` and `device.poll` run. If the code expires while the callback is pending,
     * the sign-in rejects without waiting for the callback or sending a poll.
     */
    onCode?: ((code: Code) => Promise<void> | void) | undefined
  }

  namespace authorize {
    type Parameters = DeviceActions.authorize.Base &
      (
        | {
            /**
             * The access key to request: what it may do, and the app's own access key as `account`
             * or `publicKey`, which `poll` names again, such as a public key whose private key the
             * backend holds elsewhere. Defaults to a new access key, which `poll` cannot name.
             * `undefined` requests none, for a grant that signs `challenge` alone.
             */
            accessKey: WithAccount | undefined
            claim?: undefined
          }
        | {
            /**
             * What the claim's access key, the account's owner key, may do after the claim. Defaults
             * to the instance's `accessKey`, or its default access key.
             */
            accessKey?: Permissions | undefined
            /**
             * An account that the program configured for the user, from `Account.fromConfig` with
             * one local secp256k1 owner, whose owner key becomes the access key, as
             * `Actions.device.authorize` describes.
             */
            claim: Account.ConfigurableAccount
          }
      )

    type ReturnType = Omit<DeviceActions.authorize.ReturnType, 'wait'>
  }

  namespace fundGuest {
    type Parameters = DeviceActions.fund.Options

    type ReturnType = DeviceActions.fund.ReturnType
  }

  namespace poll {
    type Parameters = DeviceActions.poll.Options

    /**
     * The poll's result, keyed unless `accessKey` is `false`, with `claim_pending` only for a poll
     * with `claim`. A union of both stays a union.
     */
    type ReturnType<parameters extends Parameters = Parameters> =
      DeviceActions.poll.ReturnType<
        number,
        HasAccessKey<parameters['accessKey']>,
        'claim' extends keyof parameters
          ? IsClaimed<parameters['claim']>
          : false
      >

    /** Whether `accessKey` names an access key, distributed over a union. */
    type HasAccessKey<accessKey> = accessKey extends false ? false : true

    /** Whether the poll names a claim, distributed over a union. */
    type IsClaimed<claim> = claim extends undefined ? false : true
  }

  /** A device grant's code. */
  type Code = {
    /** Seconds until the code expires. */
    expiresIn: number
    /**
     * The balance that the account must hold after the approval, not the shortfall, such as the
     * balance that a transaction needs in the `viem` plugin's retry. Absent for a sign-in without
     * `funding`, and for `fundGuest`, whose hint is the amount that the guest account lacks.
     */
    funding?: Funding.Funding | undefined
    /** The code that the user enters on the device page, such as `BCDF-GHJK`. */
    userCode: string
    /** The device page. */
    verificationUri: string
    /** The device page with the code filled in. */
    verificationUriComplete: string
  }

  namespace request {
    type Parameters =
      | signIn.Parameters
      | (Omit<signIn.Parameters, 'accessKey' | 'account'> & {
          /** The access key to request, as `device.signIn` takes it, except `false`. */
          accessKey?: Exclude<SignIn.AccessKeyOption, false>
          /**
           * The address of the Tempo Account that the access key acts for, such as the account of the
           * session that the new access key replaces. A user with several accounts then selects none
           * on Tempo ID's page.
           */
          account: `0x${string}`
        })

    type ReturnType = DeviceActions.authorize.Authorized<number, boolean>
  }

  namespace signIn {
    type Parameters = SignIn.AccountOption<SignIn.AccessKeyOption> & {
      /**
       * The access key to request: what it may do, a function that returns it, or `false` for a
       * sign-in without an access key. Defaults to the instance's `accessKey`. With `challenge`,
       * `false` requests none, and the account signs the challenge alone.
       */
      accessKey?: SignIn.AccessKeyOption
      /**
       * A message, as [Challenges](https://github.com/tempoxyz/id/blob/main/docs/challenges.md)
       * describes, which `challengeSignature` signs as `address`. Without an access key, the
       * signature is over its EIP-191 hash, as `personal_sign` signs it. With one, the key
       * authorization's `witness` binds that hash, and the signature is the key authorization's.
       * Tempo ID's page shows the message, from any app, with or without an access key.
       */
      challenge?: string | undefined
      /**
       * The name of the access key, up to 64 characters, such as `laptop`. Tempo ID's device page
       * and connections page show it, and `connection.get` returns it as the access key's `device`.
       * Defaults to the plugin's `device`.
       */
      device?: string | undefined
      /**
       * The amount that the app needs in the user's Tempo Account. After the approval, an account
       * that holds less opens Tempo ID's funding page in place of the approved screen, as
       * [Funding hints](https://github.com/tempoxyz/id/blob/main/docs/funding-hints.md) describes.
       */
      funding?: Funding.Funding | undefined
      /**
       * The [registered resources](https://github.com/tempoxyz/id/blob/main/docs/resources.md)
       * (RFC 8707) that the tokens are for, such as `https://mercator.sh/mcp`. Each access token
       * names them as `aud`, and each refresh keeps them. The device code request names each one as
       * its own `resource` parameter, and the poll names none. Defaults to the instance's
       * `resource`, or else Tempo ID's origin. An unknown or disabled resource fails with
       * `invalid_target`.
       */
      resource?: Config['resource']
      /**
       * Scopes beside the instance's `scope`, separated by spaces, such as `data:read` for an API that
       * defines it as [its own scope](https://github.com/tempoxyz/id/blob/main/docs/resources.md)
       * with `resource` naming it. The device page lists the API's scopes, and the tokens carry those
       * that the user keeps. A scope that the API does not define, or that the app may not request,
       * fails with `invalid_scope`.
       */
      scope?: string | undefined
      /**
       * Aborts the code request, stops the polls, and rejects with the signal's reason. An aborted
       * call shows no code. A poll in flight finishes, so an approval that it carries still returns.
       * Absent, the polls end only with the code.
       */
      signal?: AbortSignal | undefined
    }
  }
}
