/**
 * The plugin of sign-in with an emailed code. On an instance with `clientSecret` or
 * `clientAssertion`, which only a backend holds, it calls the backend's routes.
 * @module
 */
import * as Accounts from '../Accounts.js'
import type * as EmailActions from '../actions/email.js'
import * as Api from '../internal/Api.js'
import type * as ApiAccount from '../internal/ApiAccount.js'
import * as DefaultStore from '../internal/DefaultStore.js'
import * as EmailCode from '../internal/EmailCode.js'
import * as SignIn from '../internal/SignIn.js'
import * as StoreValue from '../internal/StoreValue.js'
import type * as TempoAccount from '../internal/TempoAccount.js'
import * as Plugin from '../Plugin.js'
import type * as Session from '../Session.js'

/** The milliseconds that Tempo ID's refusal of an unlisted chain holds for later sign-ins. */
const unlistedTtl = 10 * 60_000

/**
 * Returns the store's key of the chains that Tempo ID refused as unlisted. The key names only the
 * deployment, since its list of chains holds for each app.
 */
function unlistedKey(config: Plugin.Context['config']) {
  return `tempo-id:unlisted:${new URL(config.url).origin}`
}

/**
 * Returns the unexpired deadlines of a stored value of {@link unlistedKey}, as chain ID and deadline
 * pairs. A value of another shape holds none.
 */
function unlistedOf(value: unknown) {
  if (!value || typeof value !== 'object') return []
  const now = Date.now()
  return Object.entries(value).flatMap(([chain, deadline]) =>
    typeof deadline === 'number' && deadline > now
      ? [[Number(chain), deadline] as const]
      : [],
  )
}

/**
 * Returns the stored value of {@link unlistedKey} that holds the unexpired deadlines of `value` and
 * of `deadlines`, the later one of each chain, and when the latest expires.
 */
function unlistedMerge(value: unknown, deadlines: ReadonlyMap<number, number>) {
  const merged = new Map(unlistedOf(value))
  for (const [chain, deadline] of unlistedOf(Object.fromEntries(deadlines)))
    merged.set(chain, Math.max(merged.get(chain) ?? 0, deadline))
  return {
    expiresAt: Math.max(0, ...merged.values()),
    value: Object.fromEntries(merged),
  }
}

/**
 * Returns the plugin of sign-in with an emailed code, which adds `email.sendCode` and `email.signIn`.
 * An app renders its own form, and Tempo ID emails a 6-digit code to the address. On a page, only a
 * [first-party app](https://github.com/tempoxyz/id/blob/main/docs/apps.md#first-party-apps) signs
 * in this way, at the origin of one of its redirect URIs. The sign-in names the instance's
 * `redirectUri`, else the root of the page's origin, which the app must then register. Unless the
 * app holds `tempo-id:sign`, the access key must fit the headless
 * [ceiling](https://github.com/tempoxyz/id/blob/main/docs/permissions.md#headless-ceiling).
 *
 * On an instance with `clientSecret` or `clientAssertion`, the plugin calls the backend's routes
 * instead, as [Backend sign-in](https://github.com/tempoxyz/id/blob/main/docs/backend-sign-in.md)
 * describes. A backend's instance holds no session, so it saves the result with `backend.save`.
 *
 * @example
 * ```ts
 * import { Accounts } from 'accounts'
 * import { email } from 'accounts/plugins'
 *
 * // A first-party app's registration ID, and one of its redirect URIs on the page's origin. A page
 * // origin names a third-party app.
 * const accounts = Accounts.create({
 *   clientId: 'example-app',
 *   plugins: [email()],
 *   redirectUri: 'https://app.example.com/callback',
 * })
 *
 * await accounts.email.sendCode({ email: 'user@example.com' })
 * const session = await accounts.email.signIn({
 *   code: '123456',
 *   email: 'user@example.com',
 * })
 * ```
 */
export function email(options: email.Options = {}) {
  return Plugin.from({
    actions: (context) => {
      const { config } = context
      // Only a backend holds the app's client authentication.
      const backend = Boolean(config.clientSecret || config.clientAssertion)
      // The time in milliseconds until which each chain counts as unlisted, after Tempo ID refused
      // its account view. A later sign-in on it sends no chain, and no second request. The refusal
      // expires, so a chain that Tempo ID lists later returns its Tempo Account again. The store
      // holds it too, so a later instance on the store, such as another tab, skips the chain.
      const unlisted = new Map<number, number>()
      const store = backend ? undefined : DefaultStore.get(config.store)
      /**
       * Adds the unexpired deadlines of `value`, a stored value of {@link unlistedKey}, to
       * `unlisted`.
       */
      function hold(value: unknown) {
        for (const [chain, deadline] of unlistedOf(value))
          unlisted.set(chain, Math.max(unlisted.get(chain) ?? 0, deadline))
      }
      // The other instances on the store hear each refusal through the store's `connect`, so an
      // instance that read the stored refusals before it sends no refused chain either. The
      // returned function holds the listener while the instance lives.
      const post = store?.connect?.(unlistedKey(config), hold)
      // A page's store without `connect`, such as IndexedDB, delivers no refusal of another tab, so
      // each sign-in there reads the stored refusals again.
      const rereads = !!store && !post && Api.page() !== undefined
      // The read of the stored refusals, shared by every sign-in. A failed read clears it, so the
      // next sign-in reads again, as does each read where `rereads` holds.
      let loadingUnlisted: Promise<void> | undefined
      function loadUnlisted() {
        loadingUnlisted ??= (async () => {
          hold(await store?.getItem(unlistedKey(config)))
        })().then(
          () => {
            if (rereads) loadingUnlisted = undefined
          },
          () => {
            loadingUnlisted = undefined
          },
        )
        return loadingUnlisted
      }

      /**
       * Saves the refusals of the instance, merged with the stored ones, so a refusal that another
       * instance saved since this one read them stays. A store with `update` merges in one
       * conditional write.
       */
      async function saveUnlisted() {
        if (!store) return
        const key = unlistedKey(config)
        if (store.update) {
          await store.update(key, (value) => ({
            ...unlistedMerge(value, unlisted),
            result: undefined,
          }))
          return
        }
        const { expiresAt, value } = unlistedMerge(
          await store.getItem(key),
          unlisted,
        )
        await store.setItem(key, value, { expiresAt })
      }

      /**
       * Starts the loads of the modules that a page's sign-in needs: its actions, those of the
       * passkey prompt that follows the code, and the one that writes the session's account to the
       * store. `signIn` awaits each, and throws its failure.
       */
      function preload() {
        for (const loading of [
          import('../actions/email.js'),
          import('../actions/passkey.js'),
          import('../internal/WebAuthn.js'),
          ...(config.account === false
            ? []
            : [import('../internal/TempoAccount.js')]),
        ])
          loading.catch(() => undefined)
      }

      return {
        /**
         * Emails a sign-in code to `email`. The response is the same for every address, so it
         * reveals no account. Tempo ID emails the code after its response, so the call does not
         * report a failed send. The call returns without waiting for the store reads or the
         * modules that `signIn` needs, such as the module of a new user's passkey prompt.
         *
         * @throws {Accounts.RequestError} When Tempo ID refuses the request, with one of these
         *   `reason` values, which
         *   [Errors](https://github.com/tempoxyz/id/blob/main/docs/errors.md) describes:
         *   - `invalid_field`: A field is missing or malformed, such as `userIp` on a backend.
         *   - `rate_limited`: The request exceeded a rate limit. Retry later.
         *   - `unexpected`: An unexpected failure. Retry the request.
         *   - `invalid_client`: On a backend, the app is unknown or disabled, or its secret or keys
         *     refuse the request.
         *   - `backend_sign_in_not_permitted`: On a backend, the app has no client secret or keys,
         *     or does not hold backend sign-in.
         * @throws {Accounts.RequestError} With `rejected` and status 400, when `clientId` names a
         *   third-party app, such as an origin, without client authentication. The call reads no
         *   store and sends no request.
         * @throws {Accounts.RequestError} With `server_error` and `status` 0, when the request
         *   receives no response and body within 25 seconds, such as offline.
         *
         * @example
         * ```ts
         * await accounts.email.sendCode({ email: 'user@example.com' })
         * ```
         */
        async sendCode(parameters: email.sendCode.Parameters): Promise<void> {
          if (backend) {
            // Only a backend calls these routes, so a page's bundle loads them on demand.
            const BackendEmail = await import('../actions/backend/email.js')
            return BackendEmail.sendCode(config, {
              email: parameters.email,
              userIp: parameters.userIp,
            })
          }
          EmailCode.firstParty(config)
          const sent = EmailCode.sendCode(config, { email: parameters.email })
          // Only signIn needs these preloads. It joins pending reads and retries failed loads,
          // so the form can accept the code as soon as the request succeeds.
          preload()
          void context.chain.load().catch(() => undefined)
          // Where each sign-in reads the refusals itself, a read here serves none.
          if (!rereads) void loadUnlisted()
          return sent
        },
        /**
         * Signs the user in with the emailed code, sets the instance's session, and returns it.
         * With an access key, the session holds it. On a browser page, the session holds the
         * user's Tempo Account from the sign-in's own response, with no request after it. A chain
         * that Tempo ID does not list leaves the account out.
         *
         * After Tempo ID refuses the chain, a sign-in on it sends no chain for 10 minutes.
         * This holds after a wrong code and on another instance on the same `store`.
         *
         * An instance that already read the store receives refusals through `connect`, as in `Store.memory`.
         * On a page, each sign-in on a store without `connect`, such as the default store, reads the refusals again.
         * It skips a chain that Tempo ID refused in another tab.
         *
         * A new user of an app whose first account is a passkey holds no account to sign the access
         * key. On the page of an app with `tempo-id:sign`, Tempo ID then returns the passkey
         * account's registration in place of the authorization. The call registers the passkey
         * there: its creation, then its proof, which signs the access key, as `passkey.register`
         * with `accessKey` does. The proof signs a `challenge` too, as the access key's witness. A
         * Tempo ID that binds its own witness signs the challenge's EIP-191 hash in a third
         * ceremony. If that ceremony fails, the session still holds the passkey's account and its
         * access key, and the call throws the failure.
         *
         * With `account: false`, of the instance or of the call, the sign-in requests no access key
         * and reads no Tempo Account, and the session holds none. Tempo ID then creates no Tempo
         * Account on the page's sign-in.
         *
         * A backend's sign-in creates no Tempo Account, since only a page creates the passkey that
         * owns it. The backend also requests no default access key, since no page signs it. The user
         * approves an access key later, such as through `backend.start`.
         *
         * A refusal of Tempo ID after the sign-in has `signedIn: true`, and empties the session. On a
         * page, a response that the call refuses after the sign-in, such as one without the
         * challenge's signature, has `signedIn: true` too, and the call revokes the refresh token
         * of the sign-in's authorization. A backend, and the registration of a new user's passkey
         * account, revoke none.
         * [Errors](https://github.com/tempoxyz/id/blob/main/docs/errors.md) describes each
         * `reason`.
         *
         * @throws {Accounts.RequestError} With `rejected` and status 400, when `clientId` names a
         *   third-party app, such as an origin, without client authentication. The call skips the
         *   access key callback, reads no store, and sends no request.
         * @throws {Accounts.RequestError} With `invalid_field`, the field `code`, and status 0,
         *   unless `code` is a string with 6 digits. The call sends no request, and prompts for no
         *   passkey, so the code stays valid.
         * @throws {Accounts.RequestError} When Tempo ID refuses the sign-in. After a refusal of a
         *   `link`, the code stays valid, so call again without `link`.
         *   - `invalid_code`: The code is wrong or expired. On a backend, also when the code is
         *     used, or the address has no code. Request a new code.
         *   - `passkey_link_expired`: The `link` expired, or the browser holds no link cookie for
         *     it.
         *   - `passkey_not_permitted`: The passkey's relying party does not cover the app's realms
         *     or page.
         *   - `invalid_origin`: With `link`, the page's origin is no redirect URI's origin.
         *   - `webauthn_rejected`: The assertion of the passkey that `link` names did not verify.
         *   - `invalid_client`: On a backend, the app is unknown or disabled, or its secret or keys
         *     refuse the request.
         *   - `backend_sign_in_not_permitted`: On a backend, the app has no client secret or keys,
         *     or does not hold backend sign-in.
         * @throws {Accounts.RequestError} When Tempo ID refuses the authorization request. Tempo ID
         *   checks it before the code, so the code stays valid, and `signedIn` is `false`.
         *   - `invalid_origin`: The request came from an origin other than the redirect URI's.
         *   - `rejected`: Tempo ID refused the app or its request, such as a redirect URI that
         *     the app did not register. Without `redirectUri`, the message names the default
         *     redirect URI.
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
         *   - `invalid_field` with status 0: An `accessKey.limits` entry is negative or exceeds 256 bits. The call
         *     throws before the request that carries the access key.
         *   - `empty_limits` or `empty_scopes` with status 0: `accessKey.limits` or
         *     `accessKey.scopes` is empty. The call throws before the request that carries the
         *     access key.
         *   - `duplicate_scope` or `invalid_recipients` with status 0: Two `accessKey.scopes`
         *     name one call on a target, or `spenders` or a scope's `recipients` hold the zero
         *     address or a repeated address. The call throws before the request that carries the
         *     access key.
         *   - `scope_without_limit` with status 0: An `accessKey.scopes` entry names a token that
         *     Tempo ID lists, such as pathUSD, which `accessKey.limits` leaves out. The call throws
         *     before the request that carries the access key.
         *   - `expiry_exceeds_maximum`, `limit_exceeds_maximum`: The access key exceeds the
         *     headless
         *     [ceiling](https://github.com/tempoxyz/id/blob/main/docs/errors.md#headless-ceiling).
         *     On a page, an app with `tempo-id:sign` has no ceiling.
         *   - `access_key_pending`: The access key has a key authorization with other limits or
         *     scopes, which the chain has not registered. Send a new access key.
         *   - `challenge_not_permitted`: The app sent a `challenge` without the `tempo-id:sign`
         *     scope.
         * @throws {Accounts.RequestError} On a page, when Tempo ID refuses the authorization. The
         *   user is signed in, and `signedIn` is `true`.
         *   - `foreign_account`: The access key names a Tempo Account that is not the user's.
         *   - `organization_membership_required`: The user is not a member of `organization`,
         *     which `meta.organization` names.
         *   - `rejected`: The user holds no Tempo Account, and the app's first realm creates none.
         *   - `sso_required`: The organization in `meta.organization` requires enterprise SSO.
         *   - `upgrade_required`: The call cannot run a passkey ceremony, and the access key waits
         *     for a wallet.tempo passkey's upgrade. For a user without an account,
         *     `meta.credentialId` names the email's passkey.
         *   - `session_changed`: Only from a server that returns no authorization with the sign-in.
         *     Another sign-in replaced the session after this one verified. Sign in again.
         *   - `webauthn_required`: A passkey owns the Tempo Account, and the call cannot run its
         *     ceremony. There is no browser or `getFn`, the passkey's relying party does not cover
         *     the page, or the ceremony failed, such as when the user dismisses the prompt. A
         *     failed ceremony's error is the `cause`. Sign in through `redirect.signIn`.
         *   - `webauthn_rejected`: The assertion of the passkey step did not verify, or was spent
         *     before.
         * @throws {Accounts.RequestError} On a backend, when Tempo ID refuses the access key. It
         *   returns the key rule, limit outside the uint256 range, empty limits or scopes, headless ceiling, and
         *   `challenge_not_permitted` refusals of the authorization request, and these `reason`
         *   values:
         *   - `foreign_account`: The access key names an account that is not the user's.
         *   - `webauthn_required`: A passkey owns the access key's account, and no page signs its
         *     access key.
         *   - `rejected`: No account can sign the access key, or the app has no redirect URI.
         * @throws {Accounts.RequestError} When the registration of a new user's passkey account
         *   fails. The user is signed in without an account, and `signedIn` is `true`. If a
         *   ceremony failed, `passkey.register` of the `passkey` plugin, with `accessKey`,
         *   creates the passkey and the account, with no new code. Pass it the sign-in's
         *   `challenge`. It runs the `createFn` of the `passkey` plugin.
         *   - `server_error` with status 0: The creation or proof ceremony failed, such as when the
         *     user dismisses the prompt.
         *   - `passkey_limit`, `passkey_not_permitted`, `webauthn_rejected`: Tempo ID refused the
         *     registration, as for `passkey.register`.
         *   - `session_changed`: The registration signed in another user than the code's.
         * @throws {Accounts.RequestError} With `invalid_field`, `rate_limited`,
         *   `upstream_unavailable`, or `unexpected`, when a field is missing or malformed, or a
         *   retry later may succeed.
         * @throws {Accounts.RequestError} With `server_error` and `status` 200, when the sign-in
         *   response holds an ID token that the app cannot read.
         * @throws {Accounts.RequestError} With `server_error` and `status` 0, when a request
         *   receives no response, such as offline. The request that carries the code waits 25
         *   seconds for its response and body. Before the code verifies, `signedIn` is `false`
         *   and the session does not change. The request may have spent the code, so if Tempo ID
         *   refuses it with `invalid_code`, request a new code. On a page, if the body of a success
         *   response after the code verified does not arrive, `signedIn` is `true`, and the code is
         *   spent. Otherwise, the session does not change.
         * @throws {Error} Named `AbortError`, when the user closes the prompt of the passkey that
         *   `link` names, or lets it time out, or when another passkey prompt of the page is
         *   pending. The code stays valid.
         * @throws {Authentication.SignFailedError} From `ox/webauthn`, when that ceremony fails
         *   otherwise. The code stays valid.
         * @throws {Accounts.SupersededError} When another sign-in, or a sign-out that started
         *   after this sign-in, completed while this sign-in was pending. A sign-in that starts
         *   during a sign-out without `everywhere` of the instance follows it. One that starts before a
         *   sign-out with `everywhere` empties the session sends no request, so the code stays valid.
         *   A superseded call shows no further passkey prompt, and creates no passkey. If it sent no
         *   request with the code, the code stays valid, and the call sends no logout. If the code
         *   verified, the call revokes the refresh token that it received, also after a later sign-in,
         *   unless a logout since the start of the call can have ended it.
         * @throws {Error} Without client authentication, with the store's error, when the store's
         *   read fails. The call throws before any request, since the session's save would fail
         *   too, so the code stays valid. A stored chain selection that throws
         *   `Store.InvalidValueError` keeps the configured chain.
         * @throws {TypeError} On a page, when a module of the sign-in does not load, such as after a
         *   deploy that replaced the app's chunks. The call throws before the request that carries the
         *   code, so the code stays valid. Load the page again.
         * @throws {TypeError} On a page, when the instance's `store` has `json`, such as
         *   `Store.redis`, and the call generates an access key. The call throws before any
         *   request, so the code stays valid.
         *
         * @example
         * ```ts
         * const session = await accounts.email.signIn({ code, email: address })
         * if (session.accounts.length > 1) {
         *   const [, other] = session.accounts
         *   await accounts.authorize({ account: other!.address, passkey: true })
         * }
         * ```
         */
        async signIn(
          parameters: email.signIn.Parameters,
        ): Promise<email.signIn.ReturnType> {
          if (!backend) EmailCode.firstParty(config)
          // The request names the instance's chain, so the stored selection loads first. On a page,
          // the store also holds the session, so after a failed read its save fails too. The sign-in
          // then rejects before the request spends the code. An entry that holds no valid value
          // fails its own read only, and keeps the chain. The change starts at the call, so a
          // sign-out after it overtakes it. It follows a sign-out that runs already, such as a
          // switch of accounts in one click handler.
          const reading = context.chain.load().then(
            () => undefined,
            (error: unknown) => ({ error }),
          )
          const loading = reading.then(() => undefined)
          const change = context.session.change({
            followsSignOut: true,
            loading,
          })
          // A sign-out that runs already can empty the session after the code verifies, so the sign-in
          // waits until it does, beside the reads. The wait skips the revocation and the logout.
          // The stored refusals load beside the chain's first read. Where `rereads` holds, each
          // sign-in reads them, else only the first one does.
          const [read, , emptied] = await Promise.all([
            reading,
            loadUnlisted(),
            context.session.emptied(),
          ])
          // The sign-in sent nothing, so the error ends no session, whatever it is.
          if (
            !backend &&
            read &&
            !(read.error instanceof StoreValue.InvalidValueError)
          ) {
            change.release()
            if (change.overtaken()) throw new Accounts.SupersededError()
            throw read.error
          }
          // The sign-in sent nothing, so the code stays valid.
          if (emptied && change.overtaken()) {
            change.release()
            throw new Accounts.SupersededError()
          }
          // The code starts a Tempo ID session, whose cookie the response of a logout in progress
          // would remove.
          await context.session.loggedOut()
          if (change.overtaken()) {
            change.release()
            throw new Accounts.SupersededError()
          }
          const { challenge, code, link, userIp } = parameters
          const accessKey = SignIn.accessKey(context, parameters.accessKey, {
            account: parameters.account,
            backend,
            challenge: challenge !== undefined,
          })
          // Without a Tempo Account, the sign-in reads none, so Tempo ID creates none on the read.
          const account = SignIn.withAccount(context, parameters)
          const getFn = options.getFn ?? config.getFn
          const createFn = options.createFn ?? config.createFn

          // Only the request that carries the code starts a Tempo ID session, so a sign-in that fails
          // before it has none for a logout to end.
          let unsent = true
          const { result, saved } = await (async () => {
            if (backend) {
              // Only a backend calls these routes, so a page's bundle loads them on demand.
              const BackendEmail = await import('../actions/backend/email.js')
              const result = {
                ...(await BackendEmail.signIn(config, {
                  accessKey,
                  challenge,
                  code,
                  email: parameters.email,
                  userIp,
                })),
                upgradeAvailable: false,
              }
              return { result, saved: undefined }
            }
            const chain = accessKey?.chainId ?? config.chainId
            const skipped = (unlisted.get(chain) ?? 0) > Date.now()
            // The write of a refusal, which never rejects.
            let saved: Promise<void> | undefined
            const request = {
              accessKey,
              account,
              chainId: config.chainId,
              ...(skipped ? { chainListed: false as const } : {}),
              challenge,
              code,
              createFn,
              email: parameters.email,
              getFn,
              link,
              // Only a refusal that Tempo ID returned starts the deadline. A sign-in that sent no
              // chain keeps it, so the refusal expires on time. The refusal holds whatever the code,
              // so a sign-in that then fails, such as for a wrong code, keeps it too.
              onChainUnlisted() {
                const deadline = Date.now() + unlistedTtl
                unlisted.set(chain, deadline)
                // The refusal only saves a request, so a failed post or write keeps the sign-in. The
                // write runs beside the request without the chain, since neither depends on the other.
                try {
                  post?.({ [chain]: deadline })
                } catch {}
                saved = saveUnlisted().catch(() => undefined)
              },
              onSend() {
                unsent = false
              },
              organization: parameters.organization,
              registration: parameters.registration,
              superseded: change.overtaken,
            }
            // After a page load at the code step, the modules load beside each other.
            preload()
            // The save of the session's account needs its module. The module loads before the request
            // spends the code, so a failed load leaves the code valid, and the save waits for none.
            // A chain that Tempo ID refused as unlisted returns no account, so it needs no module. An
            // access key can still create a new user's passkey account there, which returns it.
            const [EmailActions] = await Promise.all([
              import('../actions/email.js'),
              account && (!skipped || accessKey)
                ? import('../internal/TempoAccount.js')
                : undefined,
            ])
            const result = await EmailActions.signIn(config, request).catch(
              async (error: unknown) => {
                // The rejection waits for the write, so a retry in another instance on the store
                // reads the refusal.
                await saved
                throw error
              },
            )
            return { result, saved }
          })().catch((error: unknown) => change.fail(error, { unsent }))

          // The sign-in's own response holds the accounts. A browser sign-in without an access key
          // against a Tempo ID that predates them reads the account once. A refused read leaves the
          // session without the account, since the user is signed in.
          const userId = result.user.id
          const fallback = await (async () => {
            if (
              backend ||
              !account ||
              'account' in result ||
              'accessKey' in result ||
              change.overtaken()
            )
              return undefined
            return await SignIn.account(config, { getFn, userId }).catch(
              () => undefined,
            )
          })()
          const session = SignIn.toSession(
            fallback ? { ...result, account: fallback } : result,
          )
          // Without a refusal to save, the call returns at the commit's own tick, since a sign-in's caller
          // can race the revocation that the commit starts in the background.
          await (saved
            ? Promise.all([change.commit(session), saved])
            : change.commit(session))
          // A new user's passkey account and its access key stand, so the session holds them, and the
          // call reports the challenge's failure on its own, as `passkey.register` does.
          if ('challengeError' in result && result.challengeError)
            throw result.challengeError
          return {
            ...session,
            accounts:
              ('accounts' in result && result.accounts) ||
              (fallback ? [fallback] : []),
            ...('registration' in result && result.registration
              ? { registration: result.registration }
              : {}),
            upgradeAvailable: result.upgradeAvailable,
          }
        },
      }
    },
    // The instance's `getFn` also runs the ceremonies of a restored session's account.
    config: () => (options.getFn ? { getFn: options.getFn } : {}),
    id: 'email',
  })
}

export declare namespace email {
  type Options = {
    /**
     * Runs the creation ceremony of a new user's passkey account in place of
     * `navigator.credentials.create`. Defaults to the instance's `createFn`, such as the `passkey`
     * plugin's.
     */
    createFn?: EmailActions.signIn.Options['createFn'] | undefined
    /**
     * Runs the ceremony of the passkey that a sign-in's `link` names, of the passkey that owns the
     * account, or of a new user's passkey account's proof, in place of `navigator.credentials.get`.
     */
    getFn?: ApiAccount.tempoAccount.Options['getFn'] | undefined
  }

  namespace sendCode {
    /** The parameters of a backend's request, or of a page's. */
    type Parameters = Backend | Page

    /** The parameters on a backend, which an instance with `clientSecret` or `clientAssertion` is. */
    type Backend = Shared & {
      /** The end user's IP address, which rate limits count in place of the backend's. */
      userIp?: string | undefined
    }

    /** The parameters on the app's page. */
    type Page = Shared & {
      userIp?: undefined
    }

    /** The parameters of both modes. */
    type Shared = {
      /** The user's email address. */
      email: string
    }
  }

  namespace signIn {
    /**
     * The parameters of a backend's sign-in, or of a page's. A call that mixes the two sets does
     * not compile. The instance's `clientSecret` or `clientAssertion` selects the mode at run time.
     */
    type Parameters = Backend | Page

    /** The parameters on a backend, which an instance with `clientSecret` or `clientAssertion` is. */
    type Backend = Shared & {
      link?: undefined
      organization?: undefined
      registration?: undefined
      /** The end user's IP address, which rate limits count in place of the backend's. */
      userIp?: string | undefined
    }

    /** The parameters on the app's page. */
    type Page = Shared & {
      /**
       * The `link` from the email step of `passkey.signIn`, which links that passkey to the user.
       * The call first runs the passkey's ceremony. If the ceremony fails or the link expires, the
       * code stays valid, so call again without `link`.
       */
      link?: string | undefined
      /**
       * The organization ID, `org_` and 24 base62 characters, whose member signs in. The ID token and
       * the access token then name it as `org_id`, with the user's role as `org_role`. Needs the
       * `openid` scope. A user who is not a member fails with `organization_membership_required`.
       * Absent, the request names no organization.
       */
      organization?: string | undefined
      /**
       * Whether to return passkey registration options as `registration`, in the same request as
       * the sign-in, which `passkey.register` takes. Defaults to `false`.
       */
      registration?: boolean | undefined
      userIp?: undefined
    }

    /** The parameters of both modes. */
    type Shared = SignIn.AccountOption<SignIn.AccessKeyOption_external> & {
      /**
       * The access key to request: what it may do, a function that returns it, or `false` for a
       * sign-in without an access key. Defaults to the instance's `accessKey`. On a backend, an
       * instance without one requests none.
       *
       * With `publicKey`, the sign-in authorizes another app's access key, whose private key that
       * app holds, such as the access key of an app whose dialog a wallet shows. The session then
       * holds its key authorization. The account's owner signs the session's messages and typed
       * data, since the session cannot sign with that access key. A transaction throws
       * `Accounts.AccessKeyRequiredError`. A `publicKey` that holds no uncompressed public key,
       * such as a private key in its place, throws `invalid_public_key` before any request, and the
       * error quotes none of it.
       */
      accessKey?: SignIn.AccessKeyOption_external
      /**
       * A message, as [Challenges](https://github.com/tempoxyz/id/blob/main/docs/challenges.md)
       * describes, which `challengeSignature` signs as `address`. Without an access key, the
       * signature is over its EIP-191 hash, as `personal_sign` signs it. With one, the key
       * authorization's `witness` binds that hash, and the signature is the key authorization's, a
       * new user's passkey account's too. A sign-in on the app's page needs the `tempo-id:sign`
       * scope.
       */
      challenge?: string | undefined
      /**
       * The 6-digit code that Tempo ID emailed. The call drops each character other than a digit,
       * such as the spaces of a pasted code. It reads a full-width or Arabic-Indic digit, as a
       * Japanese input method or a Persian keyboard types it, as its ASCII digit.
       */
      code: string
      /** The address that received the code. */
      email: string
    }

    type ReturnType = Session.Session & {
      /**
       * Every Tempo Account of the user in the app's realms, on the instance's chain: the session's
       * account first, then oldest first. Empty on a backend, and where the session holds no account.
       * The access key acts for the first account. With more than one, the app asks the user, then
       * calls `accounts.authorize` with the chosen `account`.
       */
      accounts: readonly TempoAccount.TempoAccount[]
      /**
       * The options of a passkey registration, for `passkey.register`'s `registration`, which save
       * its options request. Absent without `registration`, and where the options request would
       * refuse them.
       */
      registration?: EmailActions.signIn.ReturnType['registration']
      /**
       * Whether the account is a wallet.tempo passkey's that waits for its upgrade on the access key's
       * chain. `account.upgrade` runs the upgrade.
       */
      upgradeAvailable: boolean
    }
  }
}
