/**
 * The plugin of sign-in with a passkey, and of the registration of one.
 * @module
 */
import * as Accounts from '../Accounts.js'
import type * as PasskeyActions from '../actions/passkey.js'
import * as Api from '../internal/Api.js'
import type * as ApiAccount from '../internal/ApiAccount.js'
import * as SignIn from '../internal/SignIn.js'
import * as Signal from '../internal/Signal.js'
import * as StoreValue from '../internal/StoreValue.js'
import * as Plugin from '../Plugin.js'
import * as Session from '../Session.js'

/**
 * How long concurrent calls of `passkey.available` share one read, in milliseconds. A call after it
 * sends a new request, so a read without a response holds no later call. A read that returns `true`
 * answers later calls for the same `url` and `clientId`, as `passkey.available` describes.
 */
const sharedReadLifetime = 5_000

/**
 * How long a prompt without a `timeout` of its own counts as running, in milliseconds. It is the
 * default timeout that WebAuthn recommends. A `getFn` or a `createFn` that never settles thus
 * holds no later sign-in.
 */
const promptLifetime = 300_000

/** A passkey prompt that runs. */
type Prompt = {
  /** When the prompt counts as ended without a result, in milliseconds since the epoch. */
  expiresAt: number
  /** Aborts the prompt. Absent, only its result or `expiresAt` ends it. */
  signal: AbortSignal | undefined
}

/**
 * Returns the plugin of sign-in with a passkey, and of the registration of one, which adds
 * `passkey.available`, `passkey.prepare`, `passkey.register`, `passkey.signIn`, and `passkey.signInNative`. The browser
 * offers every passkey of the relying party of the app's realms, so the form needs no email. Only a
 * [first-party app](https://github.com/tempoxyz/id/blob/main/docs/apps.md#first-party-apps) signs
 * in this way, on a page that the relying party covers.
 *
 * A wallet.tempo passkey that no account knows yet returns the email step. The `email` plugin's
 * `signIn` with the step's `link` then links the passkey, so an instance with this plugin usually
 * holds `email` too.
 *
 * @example
 * ```ts
 * import { Accounts } from 'accounts'
 * import { email, passkey } from 'accounts/plugins'
 *
 * // The ID of the app's first-party registration. Only a first-party app signs in with `email` or
 * // `passkey`.
 * const accounts = Accounts.create({
 *   clientId: 'example-app',
 *   plugins: [passkey(), email()],
 * })
 *
 * const result = await accounts.passkey.signIn()
 * if ('next' in result) showEmailForm({ link: result.next.link })
 *
 * // After an emailed-code sign-in, one passkey assertion registers the passkey and signs the access key:
 * const session = await accounts.passkey.register({ accessKey: { expiry: '1h' } })
 * ```
 */
export function passkey(options: passkey.Options = {}) {
  return Plugin.from({
    actions: (context) => {
      const { config } = context
      const getFn = options.getFn ?? config.getFn
      // The reads that run, by the Tempo ID and the app that each reads. Concurrent calls of
      // `available` and `prepare` for the same `url` and `clientId` share one, also after a call
      // for another `url` or `clientId` between them. A settled read clears its entry, so a later
      // call reads the realms again.
      const reading = new Map<
        string,
        { promise: Promise<boolean>; startedAt: number }
      >()
      // The last read that returned `true`, with the Tempo ID and the app that it read. The page's
      // origin stays, so a later call for the same `url` and `clientId`, such as the prepared sign-in
      // of the form after a sign-out, sends no read before its options, also after a switch to another
      // `url` or `clientId` and back. Only a `true` for another key replaces it. `false` also follows
      // a failed read, so each later call reads again.
      let confirmed: { key: string; promise: Promise<boolean> } | undefined
      // The prompts of sign-ins and registrations that run, other than autofill ones. The browser
      // runs one ceremony at a time, so `signIn` and `register` throw before their options request
      // while one runs.
      const prompts = new Set<Prompt>()
      // The autofill prompts that run. Each waits for the user's input, and the browser refuses another
      // prompt meanwhile, so another prompt of the instance ends them first.
      const autofills = new Set<AbortController>()

      // Returns whether the prompt runs. An aborted prompt counts as ended at once, also where `getFn`
      // ignores its signal, so a sign-in right after the abort runs.
      function runs({ expiresAt, signal }: Prompt): boolean {
        return !signal?.aborted && Date.now() < expiresAt
      }

      // Throws while a prompt of the instance runs. The browser would refuse another prompt after the
      // options request, so the call sends none.
      function assertUnprompted(): void {
        if (![...prompts].some(runs)) return
        throw Object.assign(
          new Error(
            'Another passkey prompt is pending on the page. Complete or close it, then try again.',
          ),
          { name: 'AbortError' },
        )
      }

      // Ends the autofill prompts that run, right before another prompt shows.
      function endAutofill(): void {
        for (const controller of autofills)
          controller.abort(
            Object.assign(
              new Error('Another passkey prompt ended the autofill.'),
              {
                name: 'AbortError',
              },
            ),
          )
      }

      // An account that the session restores, or that another action reads, signs through the instance's
      // `getFn`, so its prompt ends an autofill one too. The instance's own `getFn` can differ from the
      // plugin's. Without `getFn` or a browser's credentials, the instance runs no ceremony, so it
      // keeps none.
      const instanceGetFn = config.getFn
      if (instanceGetFn || globalThis.navigator?.credentials)
        config.getFn = async (parameters) => {
          endAutofill()
          return instanceGetFn
            ? await instanceGetFn(parameters)
            : ((await navigator.credentials.get(parameters as never)) as never)
        }

      // Runs an autofill prompt, which takes `request`, until it ends, `signal` aborts, or
      // `endAutofill` ends it, as the next autofill prompt does. A `getFn` can ignore its signal, so the
      // end also rejects the call.
      async function autofill<value>(
        request: unknown,
        options: {
          show: (request: unknown) => Promise<value>
          signal: AbortSignal | undefined
        },
      ): Promise<value> {
        const { show, signal } = options
        endAutofill()
        if (signal?.aborted) throw Signal.aborted(signal)
        const controller = new AbortController()
        // Native composition survives a caller that stops propagation of the abort event.
        const combined =
          signal &&
          typeof globalThis.AbortSignal?.any === 'function' &&
          signal instanceof AbortSignal
            ? AbortSignal.any([signal, controller.signal])
            : controller.signal
        const abort = () => controller.abort(signal?.reason)
        if (combined === controller.signal)
          signal?.addEventListener('abort', abort, { once: true })
        autofills.add(controller)
        try {
          return await Signal.abortable(
            show({ ...(request as object), signal: combined }),
            { signal: combined },
          )
        } finally {
          autofills.delete(controller)
          if (combined === controller.signal)
            signal?.removeEventListener('abort', abort)
        }
      }

      // Runs `show`, whose prompt takes `request`, and holds the prompt in `prompts` until it ends.
      // An autofill prompt waits for the user's input, and another prompt ends it, so it counts as
      // none.
      async function prompt<value>(
        request: unknown,
        show: (request: unknown) => Promise<value>,
      ): Promise<value> {
        const { mediation, publicKey, signal } = (request ?? {}) as {
          mediation?: passkey.signIn.Parameters['mediation']
          publicKey?: { timeout?: number | undefined } | undefined
          signal?: AbortSignal | undefined
        }
        if (mediation === 'conditional')
          return await autofill(request, { show, signal })
        if (mediation !== 'silent') endAutofill()
        // The app's own listener of the autofill's abort can abort this sign-in.
        if (signal?.aborted) throw Signal.aborted(signal)
        const running = {
          expiresAt: Date.now() + (publicKey?.timeout ?? promptLifetime),
          signal,
        }
        // A prompt that ended without a result, such as one whose `getFn` never settles, leaves here.
        for (const ended of prompts) if (!runs(ended)) prompts.delete(ended)
        prompts.add(running)
        try {
          return await show(request)
        } finally {
          prompts.delete(running)
        }
      }

      // Loads the actions of a sign-in. A load that fails in an offline browser throws as a request
      // without a response does.
      function load() {
        return import('../actions/passkey.js').catch((error: unknown) =>
          Api.unloaded(error),
        )
      }

      // Returns the read of `GET /v1/realms` that returned `true`, the read that runs, or starts one.
      function read(): Promise<boolean> {
        // The request reads the `url` and `clientId` of the call, so a change during the import
        // neither redirects the read nor caches its answer under another key.
        const { clientId, url } = config
        const key = JSON.stringify([url, clientId])
        if (confirmed?.key === key) return confirmed.promise
        // A request without a response never settles, so a call after `sharedReadLifetime`
        // sends its own request, and a stalled read holds no later call. A read of another `url` or
        // `clientId` answers for another app, so the call sends its own request.
        const startedAt = Date.now()
        const pending = reading.get(key)
        if (pending && startedAt - pending.startedAt < sharedReadLifetime)
          return pending.promise

        const entry = {
          promise: import('../actions/passkey.js').then(
            (PasskeyActions) =>
              PasskeyActions.available({ ...config, clientId, url }),
            () => false,
          ),
          startedAt,
        }
        reading.set(key, entry)
        // The read resolves to `false` for any failure, also a `fetch` that throws at once. The cleanup
        // clears the entry once the read settles, unless a later read of the same key replaced it.
        const clear = () => {
          if (reading.get(key) === entry) reading.delete(key)
        }
        void entry.promise.then((passkeys) => {
          if (passkeys) confirmed = { key, promise: entry.promise }
          clear()
        }, clear)
        return entry.promise
      }

      // Returns the ceremony of a sign-in or of a registration's proof, whose calls throw once a
      // sign-out overtakes the sign-in, also during the prompt, until `settle`. Its commit would
      // throw and revoke the tokens, so an overtaken sign-in shows no prompt, sends no assertion, and
      // `change.fail` throws `SupersededError`. The first call is the sign-in's assertion. A later
      // call before `settle`, such as the passkey step that signs the access key, also belongs to
      // the sign-in, so an overtaken one sends no `POST /v1/authorize`, whose tokens the commit
      // would revoke. After `settle`, the session's account keeps the function for its own
      // signatures, which no later sign-out refuses.
      function ceremony(
        change: ReturnType<Plugin.Context['session']['change']>,
        signal?: AbortSignal,
      ): {
        /** Fails the change with `error`, as `change.fail` does, without a logout before the assertion. */
        fail: (error: unknown) => Promise<never>
        getFn: NonNullable<passkey.Options['getFn']>
        settle: () => void
      } {
        let call: 'account' | 'assertion' | 'signIn' = 'assertion'
        // Only the assertion starts a Tempo ID session, so a sign-in that fails before it has none
        // for a logout to end.
        let unsent = true
        const run: NonNullable<passkey.Options['getFn']> = async (
          parameters,
        ) => {
          const checked = call === 'assertion'
          const signingIn = call !== 'account'
          if (checked) call = 'signIn'
          if (signingIn && change.overtaken())
            throw new Accounts.SupersededError()
          // Only the assertion takes `signal`, since the browser runs one ceremony at a time. The
          // session's account signs later, without it. An abort before the prompt shows none.
          if (checked && signal?.aborted)
            throw new Error('The sign-in was aborted.')
          const request =
            checked && signal ? { ...parameters, signal } : parameters
          const show = async (request: unknown) =>
            getFn
              ? await getFn(request as never)
              : await navigator.credentials.get(request as never)
          // The session's account signs outside a sign-in, so its prompts count as none.
          if (!signingIn) endAutofill()
          // A `getFn` can ignore `signal`, so the abort ends the ceremony itself, and an assertion
          // that arrives after the abort is never sent. The listener comes before the prompt, whose
          // `getFn` can abort at once.
          let abort: (() => void) | undefined
          const aborted = new Promise<never>((_, reject) => {
            if (!checked || !signal) return
            abort = () => reject(new Error('The sign-in was aborted.'))
            signal.addEventListener('abort', abort, { once: true })
          })
          const credential = await Promise.race([
            (async () => {
              if (!signingIn) return await show(request)
              const credential = await prompt(request, show)
              // The assertion starts a Tempo ID session, whose cookie the response of a logout in
              // progress would remove. The prompt shows meanwhile.
              if (checked) await context.session.loggedOut()
              return credential
            })(),
            aborted,
          ]).finally(() => {
            if (abort) signal?.removeEventListener('abort', abort)
          })
          if (checked && signal?.aborted)
            throw new Error('The sign-in was aborted.')
          if (signingIn && change.overtaken())
            throw new Accounts.SupersededError()
          // The caller sends the assertion once this returns.
          unsent = false
          return credential as never
        }
        return {
          fail: (error) => change.fail(error, { unsent }),
          getFn: run,
          settle: () => {
            call = 'account'
          },
        }
      }

      // Returns the creation ceremony of a registration, which throws `SupersededError` before the
      // prompt once a sign-out overtakes the registration. The proof's `ceremony` checks again
      // around its prompt, so an overtaken registration sends no verify request, and Tempo ID stores
      // no passkey for the user who signed out.
      function creation(
        change: ReturnType<Plugin.Context['session']['change']>,
        createFn: PasskeyActions.register.Options['createFn'],
      ): NonNullable<PasskeyActions.register.Options['createFn']> {
        return async (parameters) => {
          if (change.overtaken()) throw new Accounts.SupersededError()
          const credential = await prompt(parameters, async (request) =>
            createFn
              ? await createFn(request as never)
              : await navigator.credentials.create(request as never),
          )
          return credential as never
        }
      }

      // Commits the session of a sign-in's result. The email step leaves the session as it is.
      async function finish(
        change: ReturnType<Plugin.Context['session']['change']>,
        result: PasskeyActions.signIn.ReturnType,
        withAccount: boolean,
      ): Promise<passkey.signIn.ReturnType> {
        if ('next' in result) {
          await change.check()
          return result
        }

        // The sign-in's own response holds the account that Tempo ID selects for the app. A server
        // that predates it is read once, unless an access key names the account. A sign-in without
        // a Tempo Account reads none.
        const account = await (async () => {
          if ('account' in result) return result.account
          if (!withAccount || 'accessKey' in result) return undefined
          // A refused read leaves the session without the account, since the user is signed in.
          return await SignIn.account(config, {
            getFn,
            userId: result.user.id,
          }).catch(() => undefined)
        })()
        const session = SignIn.toSession({ ...result, account })
        await change.commit(session)
        return { ...session, upgradeAvailable: result.upgradeAvailable }
      }

      // Returns whether the browser offers every passkey. A sign-out without `everywhere` keeps the
      // browser's Tempo ID session, for whose user alone Tempo ID offers passkeys, so another user of
      // the page could pick none. Until the next sign-in, the browser thus offers every passkey.
      // An instance that holds a session reads the mark too, since another process on the store,
      // such as a replica on one `Store.postgres` table, posts it no message of its sign-out.
      async function select(
        parameters: Pick<passkey.signIn.Parameters, 'credentialId' | 'select'>,
      ): Promise<boolean | undefined> {
        if (parameters.select !== undefined) return parameters.select
        // `credentialId` names the passkeys to offer, which `select` would replace.
        if (parameters.credentialId !== undefined) return undefined
        return (await context.session.signedOut()) || undefined
      }

      return {
        /**
         * Returns whether a passkey sign-in runs on this page, from `GET /v1/realms`. Never rejects.
         * Returns `false` when the response and its body do not arrive within 25 seconds.
         * Concurrent calls for the same `url` and `clientId`, such as the two effects of a React
         * StrictMode mount, share one request for up to 5 seconds after it starts, also with
         * `passkey.prepare`. A call for another `url` or `clientId` sends its own request.
         *
         * A read that returns `true` answers each later call with no request while the instance's
         * `url` and `clientId` are the ones it read. The sign-in form after a `signOut` then prepares
         * its options in one round. After `false`, a later call reads again.
         *
         * The instance keeps only the last `true`, with the `url` and `clientId` that it read. A
         * switch to another `url` or `clientId` and back reuses that `true`, unless a read there
         * also returned `true`.
         *
         * @example
         * ```ts
         * if (await accounts.passkey.available()) showPasskeyButton()
         * ```
         */
        available(): Promise<boolean> {
          return read()
        },
        /**
         * Registers a new passkey for the signed-in user, with the plugin's `createFn` and `getFn`, and returns
         * its `address` and `id`. The new passkey owns an account of its own. Leaves the session as
         * it is. Call it from a click, since the user approves two prompts.
         *
         * Without `accessKey`, the new passkey owns its account on `chain`, which defaults to the
         * instance's chain, also one that `switchChain` selected in another instance on the same
         * store. The `address` is that account's, which a sign-in with the passkey on that chain then
         * holds with no upgrade.
         *
         * `registration` saves the options request while the user of its sign-in stays signed in. If
         * the instance's session is another user's, such as after a sign-in in another tab, or
         * absent, the call requests its own options before any prompt.
         *
         * After a `signOut` without `everywhere`, or one with it that rejects or whose logout has
         * no answer yet, such as after a reload during it, and before the next sign-in, the call throws `session_required` before any request or prompt, also in a new
         * instance on the same store, and in one that holds the session from before the sign-out,
         * such as a replica on the same `Store.postgres` table. The call reads the store for the
         * sign-out once. Such a sign-out can keep the browser's Tempo ID session, so the
         * passkey would belong to the user who signed out. A sign-in in another instance
         * on the same store, such as another tab, is the next sign-in. The call reads the stored
         * session, and sets it as the instance's session. While a sign-out runs in the instance,
         * the call throws without that read.
         *
         * With `accessKey`, the proof's one assertion also signs the access key for the account
         * that the new passkey owns. The call then sets the instance's session and returns it, as
         * `passkey.signIn` does, with `address`, `id`, and `upgradeAvailable`. The access key names
         * the chain that `switchChain` selected, also in another instance on the same store. The
         * user approves two prompts: the creation, then the proof. On a chain whose accounts are configurable,
         * the access key's digest binds the account that the new passkey owns. The call then
         * derives the proof's challenge from the new passkey's public key, with the same prompts
         * and requests.
         *
         * With `challenge` too, the access key's witness is the challenge's EIP-191 hash, so the
         * proof signs it, and the session holds its `challengeSignature`. A Tempo ID that binds its
         * own witness signs its EIP-191 hash in a third prompt. If that prompt fails, the session
         * still holds the registration's access key, and the call throws the failure.
         *
         * @throws {Accounts.RequestError} With `invalid_request`, the field `account`, and status 0,
         *   before any request, on an instance with `account: false`, since a new passkey owns a
         *   Tempo Account.
         * @throws {Accounts.RequestError} When Tempo ID refuses the registration, with one of these
         *   `reason` values, which
         *   [Errors](https://github.com/tempoxyz/id/blob/main/docs/errors.md) describes:
         *   - `session_required`: The user is not signed in to Tempo ID. With `status` 0 and no
         *     request, the user signed out of the app with `signOut` without `everywhere`, or with
         *     `everywhere` and a rejection or a logout without an answer yet, and did not sign in again.
         *   - `session_changed`: The browser's Tempo ID session is not the one that signed the app in,
         *     such as after a sign-in of another user in another tab. The call throws after the
         *     options request, before any prompt, so the passkey never belongs to another user. Sign
         *     in again.
         *   - `passkey_limit`: The user holds 10 passkeys.
         *   - `passkey_register_not_permitted`: No app at the page's origin holds the
         *     `tempo-id:sign` scope.
         *   - `passkey_not_permitted`: The `default` realm's relying party does not cover the page
         *     and Tempo ID.
         *   - `webauthn_rejected`: The credential or the proof does not verify, its step expired,
         *     or Tempo ID or wallet.tempo stores the credential ID. Run the action again.
         *   - `configurable_accounts_disabled`: The chain's accounts are not configurable.
         *   - `invalid_field`, with the field `chain`: Tempo ID does not list the `chain` of the call.
         *     The call throws before any prompt.
         *   - `rate_limited`: The user exceeded the limit of account changes. Retry after
         *     `Retry-After` seconds.
         *   - `upstream_unavailable`: wallet.tempo or the chain failed. Retry later.
         *   - `unexpected`: An unexpected failure. Retry the request.
         * @throws {Accounts.RequestError} With `accessKey`, also for these refusals. The options
         *   request returns the authorization and access key refusals of `passkey.signIn`, before
         *   any prompt. A refusal after the store keeps the passkey on the device.
         *   - `code: 'invalid_request'` and `field: 'accessKey'`, without a `reason`: `accessKey`
         *     came with `chain`. The call throws before any request.
         *   - `invalid_origin`: The page's origin is missing, or is no redirect URI's origin.
         *   - `invalid_field`: The access key names an account.
         *   - `passkey_register_not_permitted`: The instance's app does not hold the
         *     `tempo-id:sign` scope.
         *   - `foreign_account`: The app's realms do not reach the new passkey's account, after the
         *     store.
         *   - `code: 'server_error'`, without a `reason`, after the store: Tempo ID returned no
         *     authorization, or one for another account or for another access key, whose refresh
         *     token the call revokes. Sign in with the new passkey.
         * @throws {Accounts.RequestError} With `server_error` and `status` 0, when a request
         *   receives no response, such as offline, or no response and body within 25 seconds. If the
         *   last request receives no response, Tempo ID can hold the passkey, so the authenticator
         *   keeps it. A page of no first-party app receives no CORS grant, so its options request
         *   also receives no response, and the message names that cause.
         * @throws {Error} Named `AbortError`, when the user closes the passkey prompt, or
         *   lets it time out, or when another passkey prompt of the page is pending, such as at a
         *   second click. That prompt continues. The session does not change. While a prompt of this
         *   plugin's sign-ins or registrations runs, other than an autofill one, the call throws
         *   before any request. It throws for another prompt after the options request.
         *   The creation prompt ends an autofill sign-in of this plugin that waits.
         * @throws {Error} Named `InvalidStateError`, when the authenticator already holds one of
         *   the user's passkeys, before any request after the options. Offer a sign-in with that
         *   passkey. The session does not change.
         * @throws {Accounts.SupersededError} When a sign-out completes during the call, before the
         *   proof's assertion. If it completes before the creation prompt, the call shows no prompt.
         *   If it completes later, the call sends no verify request and no logout, so Tempo ID stores
         *   no passkey, and the authenticator drops the new passkey. With `accessKey`, a sign-out that completes
         *   after the proof's assertion also throws it. Tempo ID then holds the passkey, and the call
         *   revokes the new tokens, so the user can sign in with the new passkey.
         * @throws {Store.InvalidFileError} Before any request, when the `Store.file` file holds no
         *   valid JSON object. Remove the file, and sign in again.
         * @throws {Error} Before any request, with the store's error, when the read of the store
         *   fails, such as for a database that does not respond. The store holds the session, whose
         *   ID the options request names. A stored chain selection that throws
         *   `Store.InvalidValueError` keeps the configured chain instead.
         * @throws {TypeError} On a page, when the instance's `store` has `json`, such as
         *   `Store.redis`, and the call generates an access key. The call throws before any
         *   request.
         *
         * @example
         * ```ts
         * await accounts.email.signIn({ code, email: address })
         * // The emailed code creates no account, so the new passkey's account holds the access key:
         * const signedIn = await accounts.passkey.register({ accessKey: permissions })
         * ```
         */
        async register<
          const parameters extends passkey.register.Parameters =
            passkey.register.Parameters,
        >(
          parameters: parameters = {} as parameters,
        ): Promise<passkey.register.ReturnType<parameters>> {
          // A sign-out without `everywhere` keeps the browser's Tempo ID session, which would
          // receive the passkey, so the user who signed out would hold it. A sign-in in another
          // instance on the same store clears the mark, as `signedOut` reads it. An instance that
          // holds a session reads the mark too, since another process on the store, such as a
          // replica on one `Store.postgres` table, posts it no message of its sign-out.
          // A new passkey always owns a Tempo Account, which an instance with `account: false` holds
          // none of.
          if (config.account === false)
            throw new Accounts.RequestError({
              code: 'invalid_request',
              field: 'account',
              message:
                'Invalid account: a passkey registration creates a Tempo Account, which `account: false` creates none of. Create the instance without `account`.',
              status: 0,
            })
          assertUnprompted()
          // The passkey owns its account on the stored chain, unless `chain` names another. The read
          // runs beside the sign-out mark's, and the read of the session shares it.
          const reading =
            'chain' in parameters && parameters.chain !== undefined
              ? Promise.resolve(undefined)
              : context.chain.load().then(
                  () => undefined,
                  (error: unknown) => ({ error }),
                )
          const loading = reading.then(() => undefined)
          const change = context.session.change({ loading })
          // The stored session names the Tempo ID session that signed the app in. A new instance reads
          // it beside the mark, so a call right after `Accounts.create` names it too.
          const stored = context.session.load({ expired: 'keep' }).then(
            () => undefined,
            (error: unknown) => ({ error }),
          )
          const [signedOut, read, unread] = await Promise.all([
            context.session.signedOut(),
            reading,
            stored,
          ])
          if (signedOut)
            throw new Accounts.RequestError({
              code: 'login_required',
              message:
                'The user signed out of the app, so the passkey would belong to the user who signed out. Sign in before the registration.',
              reason: 'session_required',
              status: 0,
            })
          // Options without the session's ID accept any browser session, so a failed read throws.
          if (unread) {
            if (change.overtaken()) throw new Accounts.SupersededError()
            throw unread.error
          }

          // The options name the Tempo ID session that signed the app in, so Tempo ID refuses them
          // where another user's sign-in, such as in another tab, replaced the browser's session.
          // `get` returns an expired session that `load` kept, and `renewing` one that an earlier
          // load moved to renewal.
          const current = context.session.get() ?? context.session.renewing()
          const accessToken = current?.accessToken
          const sessionId = accessToken ? Api.sessionId(accessToken) : undefined

          // Tempo ID accepts the options of a sign-in only for its user. Another tab can sign another
          // user in since then, so the registration requests options of its own, in place of two
          // prompts whose passkey Tempo ID refuses.
          const { registration: offered } = parameters
          const registration =
            offered?.userId === undefined ||
            offered.userId === (current && Session.subject(current))
              ? offered
              : undefined

          // The type parameter follows the caller's parameters. The union narrows on `accessKey`.
          const input: passkey.register.Parameters = {
            ...parameters,
            registration,
          }
          const proof = ceremony(change)
          const ceremonies = {
            createFn: creation(change, input.createFn ?? config.createFn),
            getFn: proof.getFn,
          }
          // A registration without an access key commits no session, so only its rejection reports
          // the sign-out that overtook it.
          const superseded = (error: unknown): never => {
            if (change.overtaken()) throw new Accounts.SupersededError()
            throw error
          }
          // The store also holds the session, so after a failed read its save fails too, and the
          // registration rejects before the creation prompt. An entry that holds no valid value
          // fails its own read only, and keeps the chain. The registration sent nothing, so the error
          // ends no session, whatever it is.
          const checkChain = () => {
            if (!read || read.error instanceof StoreValue.InvalidValueError)
              return
            superseded(read.error)
          }
          const loadRegistration = () =>
            import('../actions/passkey.js').catch((error: unknown) =>
              Api.unloaded(error, { noun: 'registration' }),
            )
          if (input.accessKey === undefined) {
            checkChain()
            const PasskeyActions = await loadRegistration()
            return (await PasskeyActions.register(config, {
              ...input,
              ...ceremonies,
              sessionId,
            }).catch(superseded)) as passkey.register.ReturnType<parameters>
          }

          const { accessKey: requested, ...rest } = input
          const accessKey = SignIn.accessKey(context, requested)
          checkChain()
          const PasskeyActions = await loadRegistration()
          // A function that returns no access key registers without one, as the action checks.
          if (!accessKey)
            return (await PasskeyActions.register(config, {
              ...rest,
              ...ceremonies,
              sessionId,
            } as PasskeyActions.register.Options<undefined>).catch(
              superseded,
            )) as passkey.register.ReturnType<parameters>

          const result = await PasskeyActions.register(config, {
            ...rest,
            accessKey,
            ...ceremonies,
            sessionId,
          }).catch(proof.fail)
          proof.settle()
          // The registration's response lists the new passkey's account, so the session holds it.
          const session = SignIn.toSession({
            ...result.authorization,
            ...(result.account ? { account: result.account } : {}),
          })
          await change.commit(session)
          // The registration and its access key stand, so the session holds them, and the call
          // reports the challenge's failure on its own.
          if (result.challengeError) throw result.challengeError
          return {
            ...session,
            address: result.address,
            id: result.id,
            upgradeAvailable: result.authorization.upgradeAvailable,
          } as passkey.register.ReturnType<parameters>
        },
        /**
         * Prepares a passkey sign-in ahead of the user's gesture, such as when the form shows, as
         * `Actions.passkey.prepare` does, and returns its handle. Its options name the chain that
         * `switchChain` selected, also in another instance on the same store, once that selection
         * loads. The handle's `signIn` starts the ceremony without a request, except as below, and
         * sets the instance's session as `passkey.signIn` does. Never throws. If Tempo ID refuses
         * the options request, each `signIn` of the handle within 4 minutes, on the same chain,
         * throws that refusal without a request. Create a new handle when `accessKey` changes. If
         * the signed-in user changes, or a `signOut` completes here or in another tab, after the
         * options request, the handle's next `signIn` requests options of its own before the
         * ceremony. Their `select` defaults as `passkey.signIn` defaults it, so after a `signOut`
         * without `everywhere` they offer every passkey. The load of the stored session after the
         * options request changes no user, and neither does a read that empties an expired one. A
         * restore from the browser's Tempo ID session, such as `session.get` with `reauthorize`,
         * keeps the options too, since their request read the same Tempo ID session. A form can
         * thus prepare the handle at its mount, beside `session.get`. If `switchChain`
         * selects another chain after the options request, the handle's next `signIn` also
         * requests options on that chain. Prepare a new handle after a `signOut` or `switchChain`
         * to keep that request out of the gesture. A `signIn` during the passkey prompt of the
         * handle's sign-in, such as at a double click, returns that sign-in's promise, with no
         * request or prompt of its own. If the read of the store fails, such as for a `Store.file`
         * file that holds no valid JSON, the handle's `signIn` throws the store's error before any
         * request or prompt, as `passkey.signIn` does.
         *
         * @example
         * ```ts
         * const prepared = accounts.passkey.prepare()
         * if (await prepared.available) showPasskeyButton()
         *
         * // On the passkey button:
         * const result = await prepared.signIn()
         * ```
         */
        prepare(
          parameters: passkey.prepare.Parameters = {},
        ): passkey.prepare.ReturnType {
          // The handle's requests name the instance's chain once the stored selection loads, so a
          // handle that a page prepares at its mount names the chain that another tab selected. A
          // failed read keeps the chain.
          let chain: number | undefined
          const loaded = context.chain
            .load()
            .catch(() => undefined)
            .then(() => {
              chain = config.chainId
              return chain
            })
          // A refused access key, such as for a store with `json` on a page, prepares no options, and
          // the handle's `signIn` throws it, so the call itself never throws.
          const resolved = (() => {
            try {
              return {
                accessKey: SignIn.accessKey(context, parameters.accessKey, {
                  account: parameters.account,
                  challenge: parameters.challenge !== undefined,
                }),
                account: SignIn.withAccount(context, parameters),
              }
            } catch (error) {
              return { error }
            }
          })()
          if ('error' in resolved)
            return {
              available: Promise.resolve(parameters.available ?? read()).catch(
                () => false,
              ),
              signIn: () => Promise.reject(resolved.error),
            }
          // The options of a signed-in user name only that user's passkeys, and a sign-out without
          // `everywhere` makes `select` offer every passkey. The handle compares the user and the
          // sign-outs in memory, so a sign-in with no change since reads nothing. `select: true` and
          // `credentialId` name the passkeys alone.
          const fixed =
            parameters.select === true || parameters.credentialId !== undefined
          // A session whose access key expired stays the user's once a read empties it, so an expiry
          // changes no user.
          const subject = () => {
            const session = context.session.get() ?? context.session.renewing()
            return session ? Session.subject(session) : undefined
          }
          const request = (
            available: boolean | Promise<boolean>,
            chainId?: number,
          ) => {
            // The options request names the Tempo ID and the app of the call, as its realms read
            // does, so a change during the wait for the chain pairs no answer with another app.
            const { clientId, url } = config
            let requested = subject()
            // The stored session can load after the request, such as for a form that mounts with the
            // page. Its user signed in before the request, so the options stay. An update yields to
            // any change of the session but that load, so a sign-in before it still counts.
            const loading = context.session.change({ update: true })
            void context.session.preload().then(() => {
              if (!loading.overtaken()) requested = subject()
            })
            // The change commits nothing. It reports a sign-out since the request, here or in
            // another tab, also one between a sign-in and now, whose user before and after is none.
            const { overtaken, restored } = context.session.change()
            // The read of the mark runs beside the realms read and the chain's, and only the options
            // request awaits it.
            const selecting = select(parameters)
            const target =
              chainId === undefined ? loaded : Promise.resolve(chainId)
            const handle = Promise.all([target, load()]).then(
              ([named, PasskeyActions]) =>
                PasskeyActions.prepare(
                  { ...config, chainId: named, clientId, url },
                  {
                    accessKey: resolved.accessKey,
                    account: resolved.account,
                    available,
                    chainId: named,
                    challenge: parameters.challenge,
                    credentialId: parameters.credentialId,
                    mediation: parameters.mediation,
                    organization: parameters.organization,
                    select: selecting,
                    user: () => SignIn.cancellationUser(context.session),
                  },
                ),
            )
            // The sign-in reads a failed load, so a handle that never signs in throws nothing.
            void handle.catch(() => undefined)
            return {
              // Whether passkeys run on the page needs no chain, so only the options request waits
              // for the stored selection.
              available: Promise.resolve(available).catch(() => false),
              handle,
              // The handle's own later requests, such as after its options expire, keep this
              // request's chain and `select`, so a change since then needs a new handle.
              stale: (next: number | undefined) => {
                if (next !== undefined && (chainId ?? chain) !== next)
                  return true
                if (fixed) return false
                // A restore reads the browser's Tempo ID session, as the options request did, so a
                // visitor whom it signs in keeps the options.
                if (requested === undefined && restored()) return false
                return subject() !== requested || overtaken()
              },
            }
          }
          // Without `available`, the handle shares the read of `available` that runs, such as the
          // sign-in form's read for its passkey button.
          let prepared = request(parameters.available ?? read())
          // The sign-in whose ceremony runs, which a call during the ceremony, such as a double
          // click, joins. The browser refuses a second ceremony while one runs, so that call's own
          // options request and prompt would only fail. A call during a request starts its own
          // sign-in, so a stalled request holds no retry.
          let running: Promise<passkey.signIn.ReturnType> | undefined
          return {
            available: prepared.available,
            signIn() {
              if (running) return running
              const current = (async (): Promise<passkey.signIn.ReturnType> => {
                // The store also holds the session, so after a failed read its save fails too, and
                // the sign-in rejects before the passkey prompt. A read that succeeded settles at
                // once. A failed read reads the store again, which can select another chain.
                const reading = context.chain.load().then(
                  () => undefined,
                  (error: unknown) => ({ error }),
                )
                // The change starts at the call, so a sign-out during the read supersedes the
                // sign-in. It binds to the chain once the read settles, as the prepared request does.
                const change = context.session.change({ loading: reading })
                const read = await reading
                // The sign-in sent nothing, so a sign-out during the read, or the error of a failed
                // read, ends no session, and the handle requests no new options.
                if (change.overtaken()) throw new Accounts.SupersededError()
                if (
                  read &&
                  !(read.error instanceof StoreValue.InvalidValueError)
                )
                  throw read.error
                const next = chain === undefined ? undefined : config.chainId
                if (prepared.stale(next))
                  // The realms read of the handle answered already, so the new options need none.
                  prepared = request(prepared.available, next)
                // A load that failed, such as at an offline start of the page, left no handle, so the
                // sign-in loads again.
                const handle = await prepared.handle.catch(() => {
                  prepared = request(prepared.available, next)
                  return prepared.handle
                })
                const signing = ceremony(change)
                let call: 'account' | 'assertion' = 'assertion'
                const result = await handle
                  .signIn({
                    getFn: async (parameters) => {
                      // Only the assertion is the prompt that a call during it joins. Later calls,
                      // such as the passkey step, run the sign-in's ceremony as they are.
                      if (call === 'account')
                        return await signing.getFn(parameters)
                      call = 'account'
                      running = current
                      try {
                        return await signing.getFn(parameters)
                      } finally {
                        if (running === current) running = undefined
                      }
                    },
                    superseded: change.overtaken,
                  })
                  .catch(signing.fail)
                signing.settle()
                return finish(change, result, resolved.account)
              })()
              return current
            },
          }
        },
        /**
         * Signs the user in with a passkey, sets the instance's session, and returns it with
         * `upgradeAvailable`. Returns the email step as the next action,
         * `{ next: { link, type: 'email' } }`, with no change to the session, for a passkey that no
         * account knows yet. The session holds the user's Tempo Account from the sign-in's own
         * response, with no request after it: the account that the access key names, else the one
         * that Tempo ID selects for the app. Without an access key, a Tempo ID that predates the
         * account in that response is read once more. The request names the chain that `switchChain`
         * selected, also in another instance on the same store, such as another tab. During a
         * `signOut({ everywhere: true })` of the instance that emptied the session, the prompt
         * shows at once, and the assertion follows the logout.
         *
         * A refusal of Tempo ID after the sign-in has `signedIn: true`, and empties the session. A
         * response that the call refuses after the sign-in, such as one without the challenge's
         * signature, has `signedIn: true` too, and the call revokes the refresh token of its
         * authorization.
         *
         * @throws {Accounts.RequestError} When Tempo ID refuses the sign-in, with one of these
         *   `reason` values, which
         *   [Errors](https://github.com/tempoxyz/id/blob/main/docs/errors.md) describes:
         *   - `webauthn_rejected`: Tempo ID refused the passkey or its challenge. Sign in again.
         *   - `passkey_not_permitted`: No realm's relying party covers both the page and Tempo ID.
         *   - `invalid_origin`: The page's origin is missing, or is no redirect URI's origin.
         *   - `rejected`: The app is not a first-party app, or is a native app, which signs in
         *     through `redirect.signIn`. On a page, the browser refuses the response of an app
         *     that is not first-party, so the call throws with `status` 0 instead.
         * @throws {Accounts.RequestError} When Tempo ID refuses the authorization. The user is
         *   signed in, and `signedIn` is `true`.
         *   - `foreign_account`: The access key names a Tempo Account that is not the user's.
         *   - `invalid_origin`: The request came from an origin other than the redirect URI's.
         *   - `rejected`: Tempo ID refused the app or its request, or the user holds no Tempo
         *     Account.
         *   - `webauthn_required`: Another passkey owns the Tempo Account, or the prompt that
         *     signs the access key failed while the session holds another user. Authorize through
         *     `redirect.signIn`.
         * @throws {Accounts.RequestError} When Tempo ID refuses the access key.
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
         *     An app with `tempo-id:sign` has no ceiling. These return before the ceremony, so the
         *     user is not signed in.
         *   - `access_key_pending`: The access key has a key authorization with other limits or
         *     scopes, which the chain has not registered. Send a new access key.
         *   - `challenge_not_permitted`: The app sent a `challenge` without the `tempo-id:sign`
         *     scope.
         *   - `organization_membership_required`: The user is not a member of `organization`,
         *     which `meta.organization` names.
         *   - `sso_required`: The organization in `meta.organization` requires enterprise SSO.
         * @throws {Accounts.RequestError} With `invalid_field`, `rate_limited`,
         *   `upstream_unavailable`, or `unexpected`, when a field is missing or malformed, such as
         *   a padded `credentialId`, or a retry later may succeed.
         * @throws {Accounts.RequestError} With `server_error` and `status` 200, when the response
         *   holds a key authorization of another access key, or whose key ID is no address. The
         *   user is signed in, and `signedIn` is `true`: the call revokes the refresh token of its
         *   authorization, saves no new session, and empties the current one.
         * @throws {Accounts.RequestError} With `server_error` and `status` 0, when a request
         *   receives no response, such as offline, or no response and body within 25 seconds. The
         *   time in a prompt never counts. Before the sign-in verifies, `signedIn` is `false` and
         *   the session does not change. A page of no first-party app receives no CORS grant, so its
         *   options request also receives no response, and the message names that cause.
         * @throws {Error} Named `AbortError`, when the user closes the passkey prompt, or
         *   lets it time out, or when another passkey prompt of the page is pending, such as at a
         *   second click. That prompt continues. The session does not change. This also applies to
         *   the prompt that signs the access key with the passkey of the sign-in, unless the
         *   session holds another user. While a prompt of this plugin's sign-ins or registrations
         *   runs, other than an autofill one, the call throws before any request. It throws for
         *   another prompt, such as one of `email.signIn`, after the options request. An autofill
         *   sign-in also throws it once another prompt of this plugin shows, which ends the autofill.
         * @throws {Error} With the reason of `signal`, or an `AbortError` where the signal has no
         *   reason, when `signal` aborts before or during the passkey prompt. The session does
         *   not change.
         * @throws {Accounts.SupersededError} When another sign-in or a sign-out completed while
         *   this sign-in was pending, also after the email step. If a sign-out completes before
         *   the passkey prompt, the call shows no prompt. If it completes during the prompt, the
         *   call sends no assertion. Neither sends a logout, so a Tempo ID session that another app
         *   started since stays. If it completes after the assertion, but before the passkey
         *   step that signs the access key ends, the call sends no authorization request. A
         *   sign-in that starts before a sign-out empties the session sends no request until the
         *   session empties. It then throws for a sign-out with `everywhere`, and continues after
         *   one without, unless another sign-out started here, or another tab signed in or out,
         *   while it ran.
         * @throws {Store.InvalidFileError} Before any request, when the `Store.file` file holds no
         *   valid JSON object. Remove the file, and sign in again.
         * @throws {Error} Before any request, with the store's error, when the read of the store
         *   fails, such as for a database that does not respond. The store also holds the session,
         *   so its save would fail after the passkey prompt. A stored chain selection that throws
         *   `Store.InvalidValueError` keeps the configured chain instead.
         * @throws {TypeError} On a page, when the instance's `store` has `json`, such as
         *   `Store.redis`, and the call generates an access key. The call throws before any
         *   request.
         *
         * @example
         * ```ts
         * // Autofill, which waits until the user picks a passkey, or until the button's sign-in:
         * const result = await accounts.passkey.signIn({ mediation: 'conditional' })
         * ```
         */
        async signIn(
          parameters: passkey.signIn.Parameters = {},
        ): Promise<passkey.signIn.ReturnType> {
          const { signal } = parameters
          // Native's `AbortSignal` has no `reason`. A `null` reason is the app's own, so it stays.
          const reason = () =>
            signal?.reason !== undefined
              ? signal.reason
              : Object.assign(new Error('The sign-in was aborted.'), {
                  name: 'AbortError',
                })
          if (signal?.aborted) throw reason()
          assertUnprompted()
          // The request names the instance's chain, so the stored selection loads first. The store
          // also holds the session, so after a failed read its save fails too, and the sign-in
          // rejects before the passkey prompt. An entry that holds no valid value fails its own read
          // only, and keeps the chain. The change starts first, so a sign-out that starts during a
          // read supersedes the sign-in.
          //
          // The action module loads beside the chain read, while the sign-out mark read runs beside
          // access-key creation. An abort before the options request throws its reason and sends no
          // request.
          const reading = context.chain.load().then(
            () => undefined,
            (error: unknown) => ({ error }),
          )
          const loading = reading.then(() => undefined)
          const change = context.session.change({
            followsSignOut: true,
            loading,
          })
          // A sign-out with `everywhere` that has not emptied the session yet overtakes the sign-in once
          // it does, so the sign-in waits for any such sign-out beside the read of the chain, and sends
          // no options request in vain.
          // The wait skips the sign-out's revocation and logout. Without such a sign-out, it ends at
          // once.
          const emptying = context.session.emptied()
          const selecting = select(parameters)
          // An abort before `PasskeyActions.signIn` leaves `selecting` unawaited, so swallow its rejection.
          void selecting.catch(() => undefined)
          const importing = load()
          // An abort during the chain read leaves `importing` unawaited, so swallow its rejection.
          void importing.catch(() => undefined)
          const read = await reading
          // An abort during the chain read rejects once the read settles, before the module loads.
          if (signal?.aborted) throw reason()
          // The sign-in sent nothing, so the error ends no session, whatever it is.
          if (read && !(read.error instanceof StoreValue.InvalidValueError)) {
            if (change.overtaken()) throw new Accounts.SupersededError()
            throw read.error
          }
          // An abort during the wait rejects at once with its reason. The wait removes its listener
          // once it settles, so a long-lived signal keeps none.
          const emptied = await (signal
            ? new Promise<boolean>((resolve, reject) => {
                const abort = () => reject(reason())
                signal.addEventListener('abort', abort, { once: true })
                // `emptied` never rejects.
                void emptying
                  .then(resolve)
                  .finally(() => signal.removeEventListener('abort', abort))
              })
            : emptying)
          // The sign-in sent nothing, so an overtaken one throws with no cleanup, as `ceremony` does.
          if (emptied && change.overtaken())
            throw new Accounts.SupersededError()
          // A failed module load after an abort keeps the abort's reason.
          const PasskeyActions = await importing.catch((error: unknown) => {
            throw signal?.aborted ? reason() : error
          })
          // An abort during the module load sends no options request.
          if (signal?.aborted) throw reason()
          const account = SignIn.withAccount(context, parameters)
          const requestConfig = signal
            ? {
                ...config,
                fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
                  const path = new URL(
                    input instanceof Request ? input.url : input,
                  ).pathname
                  // Verification can commit a sign-in, so only the options request takes the signal.
                  if (!path.endsWith('/v1/auth/passkey/options'))
                    return (config.fetch ?? fetch)(input, init)
                  // Identify this cancellation through the transport error, even without a native reason.
                  if (signal.aborted) throw signal
                  // The abort cancels the request until its response arrives. The body reader drops a
                  // transport error, so an abort during the read ends at the ceremony's check. The
                  // listener then leaves the app's long-lived signal.
                  const controller = new AbortController()
                  const abort = () => controller.abort(signal.reason)
                  signal.addEventListener('abort', abort, { once: true })
                  // The request's own signal ends it at its deadline, also while its body arrives.
                  init?.signal?.addEventListener(
                    'abort',
                    () => controller.abort(),
                    { once: true },
                  )
                  try {
                    return await (config.fetch ?? fetch)(input, {
                      ...init,
                      signal: controller.signal,
                    })
                  } catch (error) {
                    // A fetch can reject an abort with its own error, such as a polyfill's.
                    throw signal.aborted ? signal : error
                  } finally {
                    signal.removeEventListener('abort', abort)
                  }
                },
              }
            : config
          const signing = ceremony(change, signal)
          const result = await PasskeyActions.signIn(requestConfig, {
            accessKey: SignIn.accessKey(context, parameters.accessKey, {
              account: parameters.account,
              challenge: parameters.challenge !== undefined,
            }),
            account,
            chainId: config.chainId,
            challenge: parameters.challenge,
            credentialId: parameters.credentialId,
            getFn: signing.getFn,
            mediation: parameters.mediation,
            organization: parameters.organization,
            select: selecting,
            superseded: change.overtaken,
            user: () => SignIn.cancellationUser(context.session),
          }).catch((error: unknown) =>
            // The options request wraps a fetch abort as a network error. Keep the original
            // reason for that abort and the ceremony, but preserve a refusal from Tempo ID.
            signing.fail(
              signal?.aborted &&
                (!(error instanceof Accounts.RequestError) ||
                  error.cause === signal)
                ? reason()
                : error,
            ),
          )
          signing.settle()
          return finish(change, result, account)
        },
        /**
         * Signs in an existing passkey holder on an attested iOS installation. The
         * configured fetch must omit cookies and refuse redirects. The session has
         * API tokens but no access key, even if the instance defaults to one.
         * An email step leaves the session unchanged. No browser opens.
         *
         * @throws {Accounts.RequestError} When the issuer refuses native sign-in:
         *   - `invalid_client_attestation`: The installation proof or App Attest assertion failed.
         *   - `invalid_origin`, `cross_site_request`, or `rejected`: The issuer refused the app,
         *     its origin, or its request.
         *   - `passkey_not_permitted`, `webauthn_rejected`, or `authorization_expired`: The relying
         *     party, passkey, or challenge did not pass verification.
         *   - `invalid_chain`, `invalid_scope`, or `invalid_dpop_proof`: The issuer refused the
         *     chain, scope, or token binding.
         * @throws {Accounts.RequestError} With `body_too_large`, `invalid_field`, or `malformed_body` for
         *   an invalid request, or `rate_limited`, `upstream_unavailable`, or `unexpected` when a
         *   retry may succeed.
         * @throws {Accounts.RequestError} With code `server_error` and status 0 for no response or
         *   status 200 for invalid options or a response outside the native flow.
         * @throws {Error} If the app omits the native transport, ceremony, redirect URI or proof.
         * @throws {Accounts.SupersededError} If a later session change overtakes the sign-in.
         * @example
         * ```ts
         * import { Accounts } from 'accounts'
         * import { passkey } from 'accounts/plugins'
         * import { attest, getFn, store, transport } from './ios.js'
         *
         * const accounts = Accounts.create({
         *   clientId: 'example-ios',
         *   fetch: transport,
         *   plugins: [passkey()],
         *   redirectUri: 'com.example.app:/callback',
         *   store,
         * })
         * const result = await accounts.passkey.signInNative({ attest, getFn })
         * ```
         */
        async signInNative(
          parameters: PasskeyActions.signInNative.Options,
        ): Promise<passkey.signIn.ReturnType> {
          if (typeof parameters.getFn !== 'function')
            throw new Error('Supply the native passkey ceremony.')
          const loading = context.chain.load().catch((error: unknown) => {
            if (!(error instanceof StoreValue.InvalidValueError)) throw error
          })
          const change = context.session.change({
            loading: loading.catch(() => undefined),
            signIn: true,
            transport: 'native',
          })
          const result = await (async () => {
            const [, , actions] = await Promise.all([
              loading,
              context.session.emptied(),
              load(),
            ])
            await change.check()
            return await actions.signInNative(config, {
              attest: async () => {
                await change.check()
                const proof = await parameters.attest()
                await change.check()
                return proof
              },
              getFn: async (request) => {
                await change.check()
                return await parameters.getFn(request)
              },
            })
          })().catch(change.fail)
          if ('next' in result) change.release()
          return finish(change, result, false)
        },
      }
    },
    // The instance's `getFn` also runs the ceremonies of a restored session's account. The instance's
    // `createFn` also runs the creation of a new user's passkey account at `email.signIn`.
    config: () => ({
      ...(options.createFn ? { createFn: options.createFn } : {}),
      ...(options.getFn ? { getFn: options.getFn } : {}),
    }),
    id: 'passkey',
  })
}

export declare namespace passkey {
  type Options = {
    /**
     * Runs the creation ceremony of `passkey.register` in place of `navigator.credentials.create`,
     * such as on a device. A `createFn` of the call replaces it. It is also the instance's default
     * `createFn`, which a new user's passkey account at `email.signIn` uses.
     */
    createFn?: PasskeyActions.register.Options['createFn'] | undefined
    /**
     * Runs the passkey ceremony in place of `navigator.credentials.get`, such as on a device. Its
     * assertion must report the page's origin. It is also the instance's default `getFn`, which a
     * restored session's account uses.
     */
    getFn?: ApiAccount.tempoAccount.Options['getFn'] | undefined
  }

  namespace prepare {
    /** The parameters of `passkey.signIn`, except `signal`, and `available`. */
    // `Omit` over each member keeps the union of `account` and `accessKey`.
    type Parameters = (signIn.Parameters extends infer parameters
      ? parameters extends unknown
        ? Omit<parameters, 'signal'>
        : never
      : never) & {
      /**
       * Whether a passkey sign-in runs on this page, if the app knows it, such as a first-party app
       * on its own origin. The handle then sends no `GET /v1/realms`. With `true`, it requests the
       * options at once. With `false`, it requests no options until its `signIn`. Absent, the
       * handle shares the read of `passkey.available`, also one that runs.
       *
       * Absent, when `passkey.available` answers `true` from an earlier read, the handle requests the
       * options at once.
       */
      available?: boolean | undefined
    }

    /** The prepared sign-in's handle. */
    type ReturnType = {
      /** Whether a passkey sign-in runs on this page. Never rejects. */
      available: Promise<boolean>
      /**
       * Signs in as `passkey.signIn` does, with the handle's options, and sets the instance's
       * session. Requests new options if the handle holds none, after 4 minutes, or when the
       * access key's duration ends. A call during the prompt returns the same sign-in promise.
       *
       * @throws {Accounts.RequestError} With `expiry_passed` if the access key's Unix expiry has passed.
       *
       * @throws {Accounts.RequestError} With `server_error` and `status` 0, when a request receives
       *   no response, as `passkey.signIn` throws it.
       * @throws {Error} Named `AbortError`, when the user closes the passkey prompt, or when
       *   another passkey prompt of the page is pending, as `passkey.signIn` throws it.
       * @throws {TypeError} On a page, when the instance's `store` has `json`, such as
       *   `Store.redis`, and the sign-in generates an access key. The handle sends no request.
       */
      signIn: () => Promise<signIn.ReturnType>
    }
  }

  namespace register {
    /**
     * The parameters of a registration, one of two sets, which the types keep apart. A registration
     * with `accessKey` takes `challenge`, and no `chain`. A registration without `accessKey` takes
     * `chain`, and no `challenge`. Both take `createFn` and `registration`.
     */
    type Parameters = Pick<
      PasskeyActions.register.Options,
      'createFn' | 'registration'
    > &
      (Parameters.WithAccessKey | Parameters.WithoutAccessKey)

    namespace Parameters {
      /**
       * The parameters of a registration that signs an access key for the account that the new
       * passkey owns, and sets the session.
       */
      type WithAccessKey = Omit<
        PasskeyActions.register.Options.WithAccessKey,
        'accessKey'
      > & {
        /**
         * The access key to request, or a function that returns it. The proof's assertion signs it
         * for the new passkey's account, as a
         * [sign-in with key signature](https://github.com/tempoxyz/id/blob/main/docs/passkeys.md#registration-with-an-access-key)
         * does, and the call sets the session. It fits the headless ceiling, unless the app holds
         * `tempo-id:sign`. Absent, the registration authorizes no access key, and the instance's
         * `accessKey` does not apply. Options from `email.signIn` with `registration: true` are not
         * used. With `challenge`, a function that returns no access key throws `invalid_request`
         * before any prompt.
         */
        accessKey: Exclude<SignIn.AccessKeyOption_external, false | undefined>
      }

      /**
       * The parameters of a registration that authorizes no access key, and leaves the session as
       * it is.
       */
      type WithoutAccessKey = PasskeyActions.register.Options.WithoutAccessKey
    }

    /**
     * The new passkey and the account that it owns. With `accessKey`, also the instance's new
     * session, and whether its account can upgrade.
     */
    type ReturnType<parameters extends Parameters = Parameters> =
      parameters extends { accessKey: infer value }
        ? undefined extends Resolved<value>
          ? // A function that can return no access key registers without one.
            Signed | PasskeyActions.register.ReturnType
          : Signed
        : PasskeyActions.register.ReturnType

    /** The access key that `accessKey` resolves to: a function's result, or the value itself. */
    type Resolved<value> = value extends () => infer permissions
      ? permissions
      : value

    /** The new passkey, the account that it owns, and the instance's new session. */
    type Signed = PasskeyActions.register.ReturnType &
      Session.Session & {
        /**
         * Whether the account is a wallet.tempo passkey's that waits for its upgrade on the access
         * key's chain.
         */
        upgradeAvailable: boolean
      }
  }

  namespace signIn {
    type Parameters = SignIn.AccountOption<SignIn.AccessKeyOption_external> & {
      /**
       * The access key to request: what it may do, a function that returns it, or `false` for a
       * sign-in without an access key. Defaults to the instance's `accessKey`.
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
       * authorization's `witness` binds that hash, and the signature is the key authorization's.
       * A sign-in on the app's page needs the `tempo-id:sign` scope.
       */
      challenge?: string | undefined
      /** The credential ID, or up to 16 IDs, that the browser offers. Defaults to every passkey. */
      credentialId?: readonly string[] | string | undefined
      /**
       * The browser's mediation, such as `conditional` for autofill. Defaults to its own. An autofill
       * prompt ends once another prompt of the `passkey` plugin shows, such as of a button.
       */
      mediation?: 'conditional' | 'optional' | 'required' | 'silent' | undefined
      /**
       * The organization ID, `org_` and 24 base62 characters, whose member signs in. The ID token and
       * the access token then name it as `org_id`, with the user's role as `org_role`. Needs the
       * `openid` scope. A user who is not a member fails with `organization_membership_required`.
       * Absent, the request names no organization.
       */
      organization?: string | undefined
      /**
       * Cancels the sign-in, such as a `conditional` one before a prompt of `email.signIn`, since the
       * browser runs one ceremony at a time. An abort before the ceremony shows no prompt, and sends
       * no assertion. An abort skips the options request, or cancels it until its response arrives.
       * An abort during the ceremony ends it, also for a `getFn` that ignores the signal.
       * The call rejects with the signal's reason.
       */
      signal?: AbortSignal | undefined
      /**
       * Whether the browser offers every passkey of the relying party, such as to switch accounts.
       * Defaults to `true` after a `signOut` without `everywhere` and before the next sign-in,
       * also in a new instance on the same store, unless `credentialId` names passkeys. Defaults to
       * `false` otherwise. With `false` and a Tempo ID session in the browser, the browser offers
       * only the passkeys of that session's user.
       */
      select?: boolean | undefined
    }

    type ReturnType =
      | (Session.Session & {
          /**
           * Whether the account is a wallet.tempo passkey's that waits for its upgrade on the access key's
           * chain.
           */
          upgradeAvailable: boolean
        })
      | {
          /**
           * The next action, the email step: the passkey's user verifies an email, which links
           * the passkey.
           */
          next: PasskeyActions.signIn.EmailStep
        }
  }
}
