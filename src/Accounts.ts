/**
 * Creates a Tempo ID instance: its configuration, the session of its user, and the namespaces of its
 * plugins.
 *
 * @example
 * ```ts
 * import { Accounts, Plugin } from 'accounts'
 * const accounts = Accounts.create({
 *   accessKey: {
 *     expiry: '1d',
 *     limits: [{ limit: '10', token: 'ousd' }],
 *   },
 *   plugins: [email()],
 * })
 *
 * const session = await accounts.session.get()
 * ```
 * @module
 */
import type * as Claim from './internal/Claim.js'
import type * as ClientAssertion from './internal/ClientAssertion.js'
import type * as BackendHandler from './internal/handlers/Backend.js'
import type * as ServerHandler from './internal/handlers/Server.js'
import * as BackendOperations from './internal/BackendOperations.js'
import type * as AccountActions from './actions/account.js'
import type * as PasskeyActions from './actions/passkey.js'
import type * as GuestActions from './actions/guest.js'
import * as AccessKey_internal from './internal/AccessKeyMeta.js'
import type * as Actions from './internal/Actions.js'
import type * as Connections from './internal/Connections.js'
import * as Handler from './internal/Handler.js'
import type { Dpop } from './internal/Dpop.js'
import * as Api from './internal/Api.js'
import * as BackendCookie from './internal/BackendCookie.js'
import * as Callback from './internal/Callback.js'
import * as Chains from './internal/Chains.js'
import * as ClientId from './internal/ClientId.js'
import * as CliStore from './internal/CliStore.js'
import type * as Core from './internal/Core.js'
import * as Refresh from './internal/Refresh.js'
import * as DefaultStore from './internal/DefaultStore.js'
// The request of `session.fetch` is small, so its first call loads no chunk.
import * as Fetch from './internal/Fetch.js'
import * as Hint from './internal/Hint.js'
import * as Login from './internal/Login.js'
import * as InstanceChain from './internal/InstanceChain.js'
import * as InternalSession from './internal/Session.js'
import type * as KeySet from './internal/KeySet.js'
import type * as Payment from './internal/Payment.js'
import * as PaymentFields from './internal/PaymentFields.js'
import * as PopupWindow from './internal/PopupWindow.js'
import * as ViemSettings from './internal/ViemSettings.js'
import type { Permissions } from './Permissions.js'
import * as Plugin from './Plugin.js'
import type { backend } from './plugins/backend.js'
import type { viem } from './plugins/viem.js'
import type * as React from './react/index.js'
import * as Session from './Session.js'
import * as SignIn from './internal/SignIn.js'
import * as SignOut from './internal/SignOut.js'
import type { Store } from './Store.js'
import type * as TempoAccount from './internal/TempoAccount.js'

/**
 * The call needs an access key, but the client's account holds no live access key on the chain:
 * the sign-in requested no access key, its access key expired or the chain holds it revoked, or its
 * access key acts on another chain. Thrown in these cases:
 *
 * - A transaction from the account of a `viem` client whose session holds no access key, outside a
 *   page, or with `retry.accessKey` off for a session with an access key on another chain.
 * - `accounts.viem({ session })` for a session without an access key.
 * - `accounts.pay({ session })` for a session without a live access key on the payment's chain,
 *   unless every access key of the session expired, which throws `Accounts.SignedOutError`.
 * - A payment of `accounts.pay` outside a page that the chain refuses, since it holds the access key
 *   revoked or expired, or does not hold it, with the chain's refusal as `cause`.
 * - A charge of `accounts.fetch` or of a payer of `accounts.mpp` that the chain refuses, since it holds
 *   the access key revoked, with the chain's refusal as `cause`.
 * - A charge of `accounts.fetch` or of a payer of `accounts.mpp` for the instance's session whose access
 *   key on the chain expired, while another of its access keys holds.
 */
export class AccessKeyRequiredError extends Error {
  override readonly name = 'Accounts.AccessKeyRequiredError'

  constructor(options: AccessKeyRequiredError.Options = {}) {
    super(
      "The call needs an access key, but the client's account holds no live access key on the chain. Sign in with an access key on the chain.",
      { cause: options.cause },
    )
  }
}

export declare namespace AccessKeyRequiredError {
  type Options = {
    /** The chain's refusal of an access key that it holds revoked or expired, or does not hold. Absent otherwise. */
    cause?: unknown
  }
}

/**
 * `switchChain` received a chain ID outside the instance's `chains`, such as a chain that the app
 * does not serve. The call selects nothing.
 */
export class ChainInvalidError extends Error {
  override readonly name = 'Accounts.ChainInvalidError'

  constructor(options: ChainInvalidError.Options) {
    super(
      `Invalid chain ID: ${String(options.chainId)} is not a chain that the instance serves. Pass the ID of a chain in \`chains\`, such as \`tempo.id\`, or add it to \`chains\`.`,
    )
  }
}

export declare namespace ChainInvalidError {
  type Options = {
    /** The chain ID that `switchChain` received. */
    chainId: unknown
  }
}

/**
 * `Accounts.create` or `Accounts.from` received a `chain` that is neither `mainnet`, `testnet`, nor a
 * chain ID, such as the string of an environment variable.
 */
export class ChainNameInvalidError extends Error {
  override readonly name = 'Accounts.ChainNameInvalidError'

  constructor(options: ChainNameInvalidError.Options) {
    super(
      `Invalid chain: ${JSON.stringify(options.chain)} names no chain. Pass \`mainnet\`, \`testnet\`, or the chain's ID as a number.`,
    )
  }
}

export declare namespace ChainNameInvalidError {
  type Options = {
    /** The `chain` that the configuration received. */
    chain: unknown
  }
}

/**
 * `Accounts.create` or `Accounts.from` received no `clientId` outside a browser, where no page's
 * origin can serve as one.
 */
export class ClientIdRequiredError extends Error {
  override readonly name = 'Accounts.ClientIdRequiredError'

  constructor() {
    super(
      "Missing client ID: outside a browser, no page origin can serve as the client ID. Pass `clientId`, from the app's registration.",
    )
  }
}

/**
 * A call of a member of `accounts.connections` on an instance created without the `connections`
 * option. Create the API's instance with `connections: { resource, store }`.
 */
export class ConnectionsRequiredError extends Error {
  override readonly name = 'Accounts.ConnectionsRequiredError'

  constructor() {
    super(
      "Missing `connections`: the instance holds no API access keys. Create the API's instance with `connections: { resource, store }`.",
    )
  }
}

/**
 * A `signOut` with `everywhere` from an app that is not first-party, which Tempo ID refuses to end
 * the user's Tempo ID session for, such as an app whose client ID is an origin, a metadata
 * document's URL, an `app_` ID, or a `cli:` name. The call signs nothing out. Sign out without
 * `everywhere`.
 */
export class EverywhereNotAllowedError extends Error {
  override readonly name = 'Accounts.EverywhereNotAllowedError'

  constructor() {
    super(
      "Invalid sign-out: only a first-party app ends the user's Tempo ID session for every app. Sign out without `everywhere`.",
    )
  }
}

/**
 * Thrown for a call that needs a Tempo ID session, such as `account.get`, `connections`, or a read
 * of the access token, while the instance holds a guest session, which Tempo ID issued no tokens
 * for.
 */
export class GuestSessionError extends Error {
  override readonly name = 'Accounts.GuestSessionError'

  constructor() {
    super(
      'The session belongs to a guest account, which Tempo ID issued no tokens for. Sign in with Tempo ID for this call.',
    )
  }
}

/**
 * Thrown for a call that needs a Tempo ID session, such as `account.get`, `connections`, or a read
 * of the access token, while the instance holds a `local` plugin's session, which Tempo ID issued no
 * tokens for.
 */
export class LocalSessionError extends Error {
  override readonly name = 'Accounts.LocalSessionError'

  constructor() {
    super(
      'The session belongs to a local owner key, which Tempo ID issued no tokens for. Sign in with Tempo ID for this call.',
    )
  }
}

/**
 * A backend's `complete` received a session ID without a redirect in progress, such as a callback
 * that arrived twice, or more than 10 minutes after `start`, or 20 with `funding`. Start the
 * sign-in again.
 */
export class PendingNotFoundError extends Error {
  override readonly name = 'Accounts.PendingNotFoundError'

  constructor() {
    super(
      'No sign-in in progress for this session ID, or it started more than 10 minutes ago, or 20 with a funding hint. Start the sign-in again.',
    )
  }
}

/**
 * A redirect sign-in, such as `backend.start` or `redirect.signIn`, received no `redirectUri` outside
 * a browser, where no page's origin can serve as one. It throws before any request or store write.
 */
export class RedirectUriRequiredError extends Error {
  override readonly name = 'Accounts.RedirectUriRequiredError'

  constructor() {
    super(
      "Missing redirect URI: outside a browser, no page origin can serve as the redirect URI. Pass `redirectUri`, one of the app's registered redirect URIs.",
    )
  }
}

/**
 * A request that Tempo ID refused. Every action and every instance member throws it for a refusal,
 * with the fields of the OAuth error response. Its `message` holds the fault and its fix, from
 * `error_description`. Branch on `reason` instead, since the wording may change.
 *
 * A sign-in that fails after Tempo ID signed the user in empties the instance's session, and
 * revokes the refresh token of the session that it ends. Its error has `signedIn: true`.
 *
 * @example
 * ```ts
 * import { Accounts } from 'accounts'
 *
 * const accounts = Accounts.create()
 *
 * try {
 *   await accounts.authorize()
 * } catch (error) {
 *   if (
 *     error instanceof Accounts.RequestError &&
 *     error.reason === 'limit_exceeds_maximum'
 *   )
 *     showMaximum(error.meta?.maximum)
 * }
 * ```
 */
export class RequestError extends Error {
  override readonly name = 'Accounts.RequestError'
  /**
   * The pending claim of a `claim_pending` refusal, or the fresh one of a `claim_expired` refusal
   * whose transaction expired. `Actions.account.claim` submits its signature.
   */
  readonly claim: Claim.Pending | undefined
  /**
   * The OAuth error code, such as `invalid_authorization_details`, or `server_error` for a refusal
   * without a JSON body, or for a success response without one. A redirect in place of a response
   * has `redirect_refused`, and a retry meets the same redirect.
   */
  readonly code: string
  /** The request field at fault, as a dotted path, such as `key_authorization.limits.0.limit`. */
  readonly field: string | undefined
  /**
   * The values that the refusal compared, such as `limit` and `maximum`. Base units are decimal
   * strings.
   */
  readonly meta: Readonly<Record<string, number | string>> | undefined
  /**
   * A stable name for the refusal, to branch on, as
   * [Errors](https://github.com/tempoxyz/id/blob/main/docs/errors.md#reasons) lists. Errors from
   * the OAuth endpoints at `/oauth2/*` carry none.
   */
  readonly reason: RequestError.Reason | undefined
  /**
   * Whether a sign-in's code or passkey verified before Tempo ID refused the authorization, so the
   * user is signed in. The email and passkey sign-ins set it, and so does the read of the account
   * after a passkey sign-in. An instance empties its session for such an error.
   */
  readonly signedIn: boolean
  /**
   * The HTTP status of Tempo ID's response, or 0 for a request without a response. A redirect in
   * place of a response has status 0, since Tempo ID did not answer the request.
   */
  readonly status: number
  /** The page that explains the error, from `error_uri`. */
  readonly uri: string | undefined

  constructor(options: RequestError.Options) {
    super(options.message, { cause: options.cause })
    this.claim = options.claim
    this.code = options.code
    this.field = options.field
    this.meta = options.meta
    this.reason = options.reason
    this.signedIn = options.signedIn ?? false
    this.status = options.status
    this.uri = options.uri
  }
}

export declare namespace RequestError {
  type Options = {
    /** The error that caused this one. */
    cause?: unknown
    /** The pending claim that the refusal carries. */
    claim?: Claim.Pending | undefined
    /** The OAuth `error`. */
    code: string
    /** The request field at fault. */
    field?: string | undefined
    /** The `error_description`. */
    message: string
    /** The values that the refusal compared. */
    meta?: Readonly<Record<string, number | string>> | undefined
    /** The refusal's stable name. Absent from the issuer's own errors. */
    reason?: Reason | undefined
    /** Whether a sign-in verified before the refusal. Defaults to `false`. */
    signedIn?: boolean | undefined
    /** The HTTP status, or 0 without a response. */
    status: number
    /** The `error_uri`. */
    uri?: string | undefined
  }

  /** Each refusal's stable name, as `docs/errors.md` explains. */
  type Reason =
    | 'access_key_changing'
    | 'access_key_endpoint_failed'
    | 'access_key_pending'
    | 'access_key_taken'
    | 'already_decided'
    | 'app_exists'
    | 'authorization_expired'
    | 'backend_sign_in_not_permitted'
    | 'body_too_large'
    | 'challenge_not_permitted'
    | 'checkout_cancelled'
    | 'claim_conflict'
    | 'claim_expired'
    | 'claim_pending'
    | 'config_conflict'
    | 'configurable_accounts_disabled'
    | 'connection_mismatch'
    | 'consent_required'
    | 'cross_site_request'
    | 'duplicate_limit'
    | 'duplicate_scope'
    | 'embed_not_permitted'
    | 'employee_required'
    | 'empty_limits'
    | 'empty_scopes'
    | 'expiry_exceeds_maximum'
    | 'expiry_passed'
    | 'foreign_account'
    | 'funding_unavailable'
    | 'google_unavailable'
    | 'guest_selected'
    | 'insufficient_balance'
    | 'invalid_access_key_endpoint'
    | 'invalid_app'
    | 'invalid_chain'
    | 'invalid_claim'
    | 'invalid_client'
    | 'invalid_client_attestation'
    | 'invalid_client_metadata'
    | 'invalid_code'
    | 'invalid_dpop_proof'
    | 'invalid_expiry'
    | 'invalid_field'
    | 'invalid_id_token_hint'
    | 'invalid_origin'
    | 'invalid_period'
    | 'invalid_public_key'
    | 'invalid_realm'
    | 'invalid_recipients'
    | 'invalid_redirect_uri'
    | 'invalid_resource'
    | 'invalid_scope'
    | 'invalid_session_grant'
    | 'invalid_signature'
    | 'invalid_target'
    | 'invalid_token'
    | 'limit_exceeds_maximum'
    | 'localhost_not_permitted'
    | 'logout_not_permitted'
    | 'malformed_body'
    | 'missing_key'
    | 'missing_permissions'
    | 'organization_membership_required'
    | 'origin_required'
    | 'owner_exists'
    | 'passkey_limit'
    | 'passkey_link_expired'
    | 'passkey_not_permitted'
    | 'passkey_register_not_permitted'
    | 'payment_declined'
    | 'payment_pending'
    | 'payment_reverted'
    | 'post_logout_redirect_not_permitted'
    | 'public_app'
    | 'pushed_authorization_required'
    | 'quote_changed'
    | 'rate_limited'
    | 'realm_exists'
    | 'realm_in_use'
    | 'recipient_not_permitted'
    | 'registrar_required'
    | 'rejected'
    | 'relying_party_taken'
    | 'resource_exists'
    | 'scope_without_limit'
    | 'sentinel_unavailable'
    | 'session_changed'
    | 'session_required'
    | 'sign_not_permitted'
    | 'sign_out_link_expired'
    | 'signing_key_in_use'
    | 'sso_required'
    | 'too_many_signing_keys'
    | 'unexpected'
    | 'unknown_allowance'
    | 'unknown_app'
    | 'unknown_code'
    | 'unknown_endpoint'
    | 'unknown_key'
    | 'unknown_order'
    | 'unknown_realm'
    | 'unknown_resource'
    | 'unknown_screening'
    | 'unknown_session'
    | 'unknown_signing_key'
    | 'unknown_user'
    | 'unsupported_call'
    | 'unsupported_token'
    | 'upgrade_required'
    | 'upstream_unavailable'
    | 'webauthn_rejected'
    | 'webauthn_required'
}

/**
 * A Viem client's account read while the instance holds no session, such as by a transaction before
 * the sign-in. Sign in before sending. While the instance reads its saved session, such as in a new
 * run of a CLI, or a sign-in runs, the message names `session.get`. Await it before sending.
 */
export class SignedOutError extends Error {
  override readonly name = 'Accounts.SignedOutError'

  constructor(options: SignedOutError.Options = {}) {
    super(
      (() => {
        if (options.expired)
          return "The session's access token expired, and the session holds no refresh token. Sign in again, or add `offline_access` to `scope` for a refresh token."
        if (options.stateless)
          return "The instance keeps no session without a `store` outside a browser. Pass the sign-in's session as `session`, or create the instance with a `store`."
        if (options.pending)
          return "The client's account holds no session while the instance reads the saved session or a sign-in runs. Await `session.get()` or the sign-in before sending."
        return "The client's account is signed out. Sign in before sending."
      })(),
      { cause: options.cause },
    )
  }
}

export declare namespace SignedOutError {
  type Options = {
    /**
     * The error that ended the session, such as the `Accounts.RequestError` of a refresh token
     * that Tempo ID refuses. Absent otherwise.
     */
    cause?: unknown
    /**
     * Whether the session's access token expired, and the session holds no refresh token, such as
     * after a sign-in without `offline_access`. The session and its access key stay, so the status
     * stays `signedIn`. Defaults to `false`.
     */
    expired?: boolean | undefined
    /**
     * Whether the session's status is `pending`: the instance has not read its saved session, or a
     * sign-in runs. Defaults to `false`.
     */
    pending?: boolean | undefined
    /**
     * Whether the instance keeps no session, since it runs outside a browser without a `store`. A
     * sign-in then returns its session and keeps none. Defaults to `false`.
     */
    stateless?: boolean | undefined
  }
}

/**
 * A sign-in that another sign-in or a sign-out overtook. The instance keeps the newer session, and
 * the overtaken result is never returned. A sign-in that a sign-out overtook ends the Tempo ID
 * session that it set again.
 */
export class SupersededError extends Error {
  override readonly name = 'Accounts.SupersededError'

  constructor() {
    super(
      'Another sign-in or a sign-out completed while this sign-in was pending. Sign in again.',
    )
  }
}

/**
 * The configuration of an instance, which every action of `Actions` takes. `Accounts.from` returns
 * it with its defaults, and an instance holds it as `accounts.config`.
 */
export type Config = {
  /**
   * `false` signs users in without a Tempo Account: each sign-in requests no access key, and the
   * actions of `Actions` read no Tempo Account, as with their own `account: false`. A page's or a
   * device's sign-in then creates none. A backend's sign-in creates one, unless the app's
   * [first account](https://github.com/tempoxyz/id/blob/main/docs/realms.md#apps-without-a-first-account)
   * is `none`. Absent, each sign-in returns the user's Tempo Account.
   */
  account?: false | undefined
  /** The chain of the app's access keys, unless a sign-in's `accessKey` names another. */
  chainId: number
  /**
   * Signs a new
   * [client assertion](https://github.com/tempoxyz/id/blob/main/docs/apps.md#client-assertions) for
   * each request that authenticates the app, for an app with `private_key_jwt`. Only a backend
   * holds one. Excludes `clientSecret`.
   */
  clientAssertion?: ClientAssertion.Signer | undefined
  /**
   * The app's client ID. In a browser, it defaults to the page's origin. Outside a browser, an
   * instance needs it. It is one of these:
   *
   * - The ID of the app's registration, such as `client_…`, for a registered OAuth app.
   * - The URL of the app's metadata document, for an app that publishes its metadata.
   * - The page's origin, such as `https://app.example`, for a web app without a registration, or a
   *   localhost origin in local development.
   * - `cli:` and the CLI's name, such as `cli:acme-deploy`, for a CLI without a registration, as
   *   [Unregistered CLIs](https://github.com/tempoxyz/id/blob/main/docs/apps.md#unregistered-clis)
   *   describes.
   */
  clientId: string
  /**
   * The app's client secret, which each request that authenticates the app sends. Only a backend
   * holds one. `JSON.stringify` and `util.inspect` of the configuration show it as `[redacted]`.
   */
  clientSecret?: string | undefined
  /**
   * Runs the creation ceremony of a new passkey, in place of `navigator.credentials.create`, such as
   * for `passkey.register` and a new user's passkey account at `email.signIn`. The `passkey` plugin
   * sets its own `createFn`.
   */
  createFn?: PasskeyActions.register.Options['createFn'] | undefined
  /** Millisecond clock for the local expiry of device codes. Defaults to `Date.now`. */
  deviceCodeNow?: (() => number) | undefined
  /**
   * The DPoP key that binds the app's tokens ([RFC 9449](https://www.rfc-editor.org/rfc/rfc9449)).
   * Each token request sends a proof from it, and Tempo ID issues `DPoP` tokens. Absent, the tokens
   * are Bearer tokens, and an app that
   * [requires DPoP](https://github.com/tempoxyz/id/blob/main/docs/dpop.md#required-proofs) cannot
   * redeem a code. A session's tokens refresh only with the DPoP key that bound them, so a page
   * keeps its DPoP key across loads, as the `dpop` plugin of `accounts/plugins` does in the store.
   * An instance with another DPoP key, or none, refreshes no such session, and its refresh throws
   * `invalid_dpop_proof` without a request. `JSON.stringify` and `util.inspect` of the
   * configuration show only the public members of its `jwk`.
   */
  dpop?: Dpop | undefined
  /** Calls Tempo ID. Defaults to the global `fetch`. */
  fetch?: typeof globalThis.fetch | undefined
  /**
   * Runs the ceremony of a passkey that owns the account, in place of `navigator.credentials.get`,
   * also for a session that the instance restores. The `passkey` plugin sets its own `getFn`.
   */
  getFn?: TempoAccount.deserialize.Options['getFn']
  /**
   * Whether the instance holds a guest session: a root Tempo Account whose owner is a P256 key pair in
   * the instance's store, with no Tempo ID sign-in. `true` adds `guest=offer` to each sign-in
   * request, so Tempo ID's sign-in page offers "Continue as guest". With a guest session, `pay`,
   * transactions, and MPP payments sign with the key pair. `false` or absent, the instance holds no
   * guest session, and reads a stored guest session as signed out. The guest account's key pair stays in
   * the store.
   */
  guest?: boolean | undefined
  /**
   * The public issuer of Tempo ID when `url` reaches it at a different address.
   * Sign-in and the token verifiers expect this origin in `iss`. Defaults to the origin of `url`.
   */
  issuer?: string | undefined
  /**
   * The platform capabilities of the key set that the verifiers of Tempo ID's tokens fetch, such as
   * `AccessToken.create`: a cache that instances share, and a function that keeps background work
   * running. A verifier with `cache` starts from its copy, such as in a new Worker isolate, and
   * fetches the set only without one. `defer` also keeps background writes of the `viem` plugin's
   * access key registration marks running after a response; a synchronous throw from `defer` is
   * ignored and leaves the work to run. `KeySet.cacheApi` of `accounts/cloudflare` returns the
   * capabilities of a Worker. Absent, each verifier keeps the set in memory, and leaves its
   * background fetches and writes to run.
   */
  keySet?: KeySet.Runtime | undefined
  /**
   * Whether a redirect or dialog pushes each authorization request to `POST /oauth2/par`
   * ([RFC 9126](https://www.rfc-editor.org/rfc/rfc9126)), so the browser's URL holds only
   * `client_id` and `request_uri`. `dialog.signIn` pushes it too, and then signs in with a popup.
   * An app that
   * [requires pushed requests](https://github.com/tempoxyz/id/blob/main/docs/pushed-authorization-requests.md#required-pushed-requests)
   * sets it, or holds a client secret or a client assertion. The plugin of the flow sets it, since
   * `Accounts.create` takes no `par`: the `dialog` and `redirect` plugins take it instead. Defaults
   * to `true` for an instance with `clientSecret` or `clientAssertion`, and to `false` otherwise.
   */
  par?: boolean | undefined
  /**
   * Where Tempo ID redirects back to, such as a mobile app's custom scheme. Register it with the
   * app first. Defaults to the page's origin in a browser. Outside a browser, a redirect sign-in
   * without it throws {@link RedirectUriRequiredError}.
   */
  redirectUri?: string | undefined
  /**
   * The [registered resources](https://github.com/tempoxyz/id/blob/main/docs/resources.md)
   * ([RFC 8707](https://www.rfc-editor.org/rfc/rfc8707)) that each authorization and device code
   * requests, such as an MCP server at `https://mercator.sh/mcp`. Each access token of the grant
   * names them as `aud`. The redemption of the code, each device poll, and each refresh name no
   * `resource`, so their tokens keep the grant's resources. A pushed request names at most one. An
   * unknown or disabled resource fails with
   * [`invalid_target`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#invalid_target).
   * Absent, the tokens are for Tempo ID's origin. A sign-in's own `resource` replaces it.
   *
   * Tempo ID's own routes that take an access token, such as `GET /v1/account` and
   * `GET /v1/connection`, refuse a token for a registered resource with
   * [`invalid_token`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#invalid_token), also
   * one whose `aud` names Tempo ID's origin beside it. With `resource`, `account.get` and
   * `connection.get` fail, since they send the session's access token. Use an instance without
   * `resource` for those reads.
   */
  resource?: string | readonly string[] | undefined
  /** The scopes of the app's tokens, always with `openid` and `email`. */
  scope: string
  /**
   * Where the instance keeps its session, and where a redirect keeps its state until Tempo ID
   * redirects back. Defaults to IndexedDB in a browser. Outside a browser, an instance with a
   * `cli:` client ID defaults to the file of `Store.file()`, which every CLI of the user shares:
   * `~/.tempo/id/store.json`, or `id/store.json` in the folder that `TEMPO_HOME` names. Any other
   * instance outside a browser holds a session only with a store, such as on a device or in a CLI
   * with a registered client ID, since a backend's instance serves many users. `Accounts.create`
   * also takes `false`, which refuses the file of a `cli:` client ID.
   *
   * It stores values without serializing them, since a browser access key is a non-extractable
   * `CryptoKey`. With the default, `redirect.signIn` also keeps the PKCE verifier, without the
   * access key, in the tab's `sessionStorage`. A custom `store` holds the whole state of a redirect
   * alone. A popup's item, which its callback page reads, also stays in IndexedDB, which every
   * window of the origin shares, as `dialog.callback` describes. If the browser closes the default
   * store's IndexedDB connection, such as when it deletes the site's data, the next read or write
   * opens a new one. If the store refuses a sign-in's save, the sign-in rejects with the store's
   * error, holds no session, and revokes its refresh token at `POST /oauth2/revoke`. In a browser, a
   * store with `json`, such as `Store.redis`, cannot hold the access key that a sign-in generates,
   * so that sign-in throws a `TypeError` before any request.
   */
  store?: Store | undefined
  /**
   * Where Tempo ID runs, such as `https://id.tempo.xyz` or a self-hosted deployment. The actions
   * call its JSON API under `/v1` and its OAuth endpoints under `/oauth2`.
   */
  url: string
}

/**
 * A Tempo ID instance: its configuration, its session, and the namespace of each plugin. Each
 * plugin's namespace sits beside these members, under the plugin's `id`. No plugin may take the
 * name of a member, or `Accounts.create` throws. The root entry's `Accounts.Accounts` adds the
 * plugins that its `Accounts.create` adds.
 *
 * The members and the plugins' actions throw {@link RequestError} for each refusal of Tempo ID, and
 * the package's other error classes, such as {@link SupersededError} for a sign-in that another
 * sign-in or a sign-out overtook.
 */
export type Accounts<
  plugins extends readonly Plugin.Plugin[] = readonly Plugin.Plugin[],
  guest extends Config['guest'] = undefined,
> = GuestNamespaces<Plugin.Namespaces<plugins>, guest> &
  Members<plugins, guest> & {
    /** The user's Tempo Account that Tempo ID selects for the app. */
    account: {
      /**
       * Returns the account on the instance's chain, and creates one for a user who has none in the
       * app's realms, if the app's first realm creates accounts. Outside a browser, such as in a
       * CLI or React Native, the read sends the session's access token, and throws the errors of
       * `session.accessToken`, such as {@link SignedOutError}. There, for a user without an
       * account, it throws `session_required` before the creation request, since only a page's
       * session cookie creates one.
       *
       * A page outside Tempo ID's host sends the session's access token too, since only the browser
       * knows whether the `Lax` session cookie reaches Tempo ID from it. A cross-origin page then
       * sends one CORS preflight. If the session holds no live access token, such as after a
       * refused refresh, or a DPoP token that the instance's `dpop` key does not bind, the page
       * sends the session cookie.
       *
       * A read that the session's access token authenticates, on the instance's chain, saves the
       * account in a session that holds none, such as after a sign-in through a redirect, a dialog,
       * or a device. A later load then restores `session.account` with no request. A session with
       * an access key takes only the account of that access key.
       *
       * If Tempo ID refuses the session's live access token, such as after the user's Tempo ID
       * session ended in another app, and the token targets Tempo ID alone, the call refreshes the
       * tokens once, and reads again. If Tempo ID refuses the refresh token too, the session ends,
       * and the status is `signedOut`. If the refresh returned tokens that another context received
       * after the call read its token, which Tempo ID did not issue since the refusal, and Tempo ID
       * refuses them too, the call refreshes once more, and reads again.
       *
       * @throws {SignedOutError} Outside a page, without a session, such as after a sign-out. The
       *   call sends no account read, since no session cookie reaches Tempo ID there, and waits for
       *   no authorization in progress, which can wait for the read. If the load finds an expired
       *   session, it revokes the session's refresh token in the background.
       * @throws {SignedOutError} Outside a page, when Tempo ID refuses an access token that targets
       *   Tempo ID alone and its refresh token. `cause` holds the refresh's `RequestError`. On a
       *   page, the read sends the session cookie instead.
       * @throws {SignedOutError} Outside a page, when the session ends during the refresh, such as
       *   at a sign-out in another context. `cause` holds the read's refusal.
       * @throws {RequestError} When Tempo ID refuses the session's access token, and the refresh
       *   after it fails without an end of the session, with the refresh's error, as
       *   `session.refresh` throws it, such as `server_error` with status 0 for a refresh without
       *   a response.
       * @throws {RequestError} With `server_error` and status 0, when the read receives no
       *   response, such as offline. `cause` holds the platform's error. Read the account again.
       * @throws {RequestError} When Tempo ID refuses the read, with one of these `reason` values,
       *   which [Errors](https://github.com/tempoxyz/id/blob/main/docs/errors.md) describes:
       *   - `session_required`: The read sends the session cookie, and the browser holds no Tempo
       *     ID session or withholds the cookie, such as on a page of another site. A page sends the
       *     cookie on Tempo ID's own host, and where its session holds no live access token, or a
       *     DPoP token that the instance's `dpop` key does not bind. Or the user holds no account,
       *     and the instance runs outside a page. The call then throws with status 0, and sends no
       *     creation request.
       *   - `invalid_token`: The `accessToken` parameter is expired or revoked, its session ended,
       *     or it belongs to another app. Or Tempo ID refuses the session's access token, and the
       *     session holds no refresh token, the token targets an external `resource` (which skips
       *     refresh), or Tempo ID refuses the refreshed token too. Sign in again.
       *   - `invalid_dpop_proof`: `accessToken` is a DPoP token, and the instance holds no `dpop`
       *     key or another one than the one that bound it. The call sends no request.
       *   - `invalid_field`: The instance's `clientId` is not a valid client ID, `chain` names no
       *     listed chain, or `chainId` is not a listed chain's ID. The call throws the `chainId`
       *     refusal itself, with status 0, before the account request.
       *   - `origin_required`: The request carries no `Origin`, such as from outside a browser, so
       *     it does not prove the app of `clientId`. Call from a page at a redirect URI of the app.
       *   - `rate_limited`: The user exceeded the limit of account reads, or an upstream service
       *     rate limited the request. Retry after `Retry-After` seconds.
       *   - `upstream_unavailable`: An upstream service failed or timed out. Retry later.
       *   - `unexpected`: An unexpected failure. Retry the request.
       *
       * @example
       * ```ts
       * import { Accounts } from 'accounts'
       *
       * const accounts = Accounts.create()
       * const account = await accounts.account.get()
       * ```
       */
      get: (
        parameters?: Core.getAccount.Parameters,
      ) => Promise<TempoAccount.TempoAccount | undefined>
      /**
       * Upgrades a wallet.tempo passkey's account to a
       * [configurable account](https://github.com/tempoxyz/id/blob/main/docs/configurable-accounts.md),
       * when a sign-in returns `upgradeAvailable: true`. The session's access key registers first,
       * so it keeps working. The passkey signs once. The session's account then becomes the
       * upgraded account.
       *
       * @throws {RequestError} When Tempo ID refuses the upgrade, with one of these `reason`
       *   values, which [Errors](https://github.com/tempoxyz/id/blob/main/docs/errors.md)
       *   describes:
       *   - `session_required`: The user is not signed in to Tempo ID.
       *   - `configurable_accounts_disabled`: The chain's accounts are not configurable.
       *   - `foreign_account`: The account is not the user's in the app's realms.
       *   - `origin_required`: The request carries no `Origin`, such as from outside a browser, so
       *     it does not prove the app of `clientId`. Call from a page at a redirect URI of the app.
       *   - `owner_exists`: The account is configurable already.
       *   - `invalid_field`: The account's passkey did not sign `accessKey`, the access key
       *     expired, no scope of the access key allows a TIP-20 transfer of 0 that registers it, or
       *     the account upgraded before the chain registered the access key.
       *   - `webauthn_required`: The passkey's relying party does not cover the page.
       *   - `webauthn_rejected`: The assertion does not verify, or its step expired. Run the call
       *     again.
       *   - `config_conflict`: The chain holds a configuration that Tempo ID did not send.
       *   - `rate_limited`: The user exceeded the limit of account changes. Retry after
       *     `Retry-After` seconds.
       *   - `upstream_unavailable`: The chain or the sponsor refused or failed a transaction. Retry
       *     later.
       *   - `unexpected`: An unexpected failure. Retry the request.
       *
       * @example
       * ```ts
       * import { Accounts } from 'accounts'
       * import { passkey } from 'accounts/plugins'
       *
       * const accounts = Accounts.create({
       *   clientId: 'example-app',
       *   plugins: [passkey()],
       * })
       * const session = await accounts.passkey.signIn()
       * if (session.upgradeAvailable) await accounts.account.upgrade()
       * ```
       */
      upgrade: (
        parameters?: Core.upgradeAccount.Parameters,
      ) => Promise<TempoAccount.TempoAccount>
    }
    /**
     * Requests the app's tokens, and an access key, for the user's Tempo ID session in the
     * browser, with no sign-in. Sets the session, and returns it, or empties it and returns
     * `undefined` when the browser holds no Tempo ID session. If the instance holds no session
     * at the empty result, that result writes nothing to the store, so another tab's sign-in during
     * the call stays. If the result replaces a session that the instance holds, the call revokes
     * that session's refresh token in the background, as a sign-in does.
     * Only a
     * [first-party app](https://github.com/tempoxyz/id/blob/main/docs/apps.md#first-party-apps)
     * authorizes this way, and the access key must fit the
     * [headless ceiling](https://github.com/tempoxyz/id/blob/main/docs/permissions.md#headless-ceiling),
     * unless the app holds `tempo-id:sign`.
     *
     * If neither `Accounts.create` nor the call names an `accessKey`, the renewal of an expired
     * access key that the sign-in named requests its limits, scopes, and lifetime again, for the
     * expired access key's account. The renewal also applies after `session.get` emptied the
     * expired session, in the same instance, until a sign-in or a sign-out. The store no longer
     * holds the expired session, so a later instance, such as after a reload, renews nothing. A
     * renewal never continues without that access key, so in one instance a session with an access
     * key never becomes one without. If Tempo ID refuses that access key, such as for a passkey
     * that must sign it, limits above the headless ceiling, or an account of another user, the
     * authorization throws the refusal, and the session stays empty. The app then shows its
     * sign-in. A refusal of the app, such as `rejected`, a rate limit, and a passkey's ceremony
     * that failed on the page, throw as for any authorization. If the call names another
     * `account`, the renewal requests no such access key. The app's own access key, which the
     * sign-in named by its `publicKey` or as a Viem `account`, renews with no request: the
     * session keeps no signer for it, so the authorization throws `missing_key`, and the app signs
     * in again with its access key.
     *
     * While it runs, `session.status` is `pending`, or `reauthorizing` with the expired session
     * that it renews. If the instance holds a session, or the call renews one, the user most likely
     * holds the browser's Tempo ID session. The call then sends the authorization with no check
     * before it. `session.get` with
     * `reauthorize` restores the saved session and renews it in one call.
     *
     * @throws {RequestError} When Tempo ID refuses the authorization, with one of these `reason`
     *   values, which [Errors](https://github.com/tempoxyz/id/blob/main/docs/errors.md) describes:
     *   - `foreign_account`: The access key names a Tempo Account that is not the user's.
     *   - `invalid_origin`: The request came from an origin other than the redirect URI's.
     *   - `rejected`: Tempo ID refused the app or its request, or the user holds no Tempo Account
     *     and the app's first realm creates none. A third-party client ID, such as an origin,
     *     rejects with status 400 before any authorization request, and `session.status` stays. Sign in with `dialog.signIn`
     *     or `redirect.signIn`, or from a `cli:` client ID with `device.signIn`.
     *   - `webauthn_required`: A passkey owns the Tempo Account, and the call has no `passkey`,
     *     the passkey's relying party does not cover the page, or the ceremony failed, with its
     *     error as `cause`. Pass `passkey: true`, or authorize through `redirect.signIn`. With
     *     `passkey: 'skip'`, a call with an access key and without a challenge authorizes such an
     *     account without the access key in the same request, and the session holds no access key.
     *   - `webauthn_rejected`: The assertion of the passkey step did not verify, or was spent
     *     before.
     * @throws {RequestError} When Tempo ID refuses the access key, with one of these `reason`
     *   values:
     *   - `invalid_chain`, `missing_key`, `missing_permissions`, `invalid_public_key`,
     *     `invalid_expiry`, `expiry_passed`, `empty_limits`, `empty_scopes`, `duplicate_limit`,
     *     `unsupported_token`, `invalid_period`, `scope_without_limit`, `unsupported_call`,
     *     `duplicate_scope`, `invalid_recipients`: The access key breaks a
     *     [key rule](https://github.com/tempoxyz/id/blob/main/docs/errors.md#access-key-rules).
     *   - `invalid_expiry` or `invalid_period` with status 0: `accessKey.expiry` is not a
     *     whole number of seconds or holds milliseconds, or an `accessKey.limits` `period` is fractional, negative,
     *     or above `Number.MAX_SAFE_INTEGER` seconds. The call throws before any request, also
     *     without a Tempo ID session.
     *     `invalid_expiry` also covers an `accessKey.expiry` duration that ends after the year
     *     33658.
     *   - `invalid_field` with status 0: An `accessKey.limits` entry is negative or exceeds 256 bits. The call throws
     *     before any request, also without a Tempo ID session.
     *   - `empty_limits` or `empty_scopes` with status 0: `accessKey.limits` or `accessKey.scopes`
     *     is empty. The call throws before any request, also without a Tempo ID session.
     *   - `expiry_passed`, `duplicate_limit`, or `invalid_public_key` with status 0:
     *     `accessKey.expiry` has passed, two `accessKey.limits` name one token, or
     *     `accessKey.publicKey` holds no uncompressed public key. The call throws before any
     *     request, also without a Tempo ID session.
     *   - `missing_key` with status 0: The renewal of an expired access key finds no signer in the
     *     session: one that the sign-in named by its `publicKey` or as a Viem `account`, or one that
     *     `dialog.revokeAccessKey` revoked. The call throws before any request. Sign in again.
     *   - `duplicate_scope` or `invalid_recipients` with status 0: Two `accessKey.scopes` name
     *     one call on a target, or `spenders` or a scope's `recipients` hold the zero address or
     *     a repeated address. The call throws before any request, also without a Tempo ID session.
     *   - `scope_without_limit` with status 0: An `accessKey.scopes` entry names a token that
     *     Tempo ID lists, such as pathUSD, which `accessKey.limits` leaves out. The call throws
     *     before any request, also without a Tempo ID session.
     *   - `expiry_exceeds_maximum`, `limit_exceeds_maximum`: The access key exceeds the headless
     *     [ceiling](https://github.com/tempoxyz/id/blob/main/docs/errors.md#headless-ceiling). An
     *     app with `tempo-id:sign` has no ceiling.
     *   - `access_key_pending`: The access key has a key authorization with other limits or
     *     scopes, which the chain has not registered. Send a new access key.
     *   - `challenge_not_permitted`: The app sent a `challenge` without the `tempo-id:sign` scope.
     *   - `organization_membership_required`: The user is not a member of `organization`, which
     *     `meta.organization` names.
     *   - `sso_required`: The organization in `meta.organization` requires enterprise SSO, and
     *     the session was not created through its SSO provider.
     * @throws {RequestError} With `invalid_field`, `rate_limited`, `upstream_unavailable`, or
     *   `unexpected`, when a field is missing or malformed, or a retry later may succeed.
     * @throws {RequestError} With `server_error` and status 0, when the check of the browser's
     *   Tempo ID session or the authorization receives no response, such as offline, or the check
     *   receives none within 10 seconds. The session stays as it was. Authorize again.
     *
     * @example
     * ```ts
     * import { Accounts } from 'accounts'
     *
     * const accounts = Accounts.create()
     * const session = await accounts.authorize()
     * ```
     */
    authorize: (
      parameters?: Core.authorize.Parameters,
    ) => Promise<Core.authorize.ReturnType>
    /**
     * The instance's chain: the configured `chain`, or the chain that `switchChain` selected,
     * also at an earlier load. `get` returns the configured chain until the stored selection
     * loads, which the first read of the session waits for. An email, device, or redirect sign-in
     * waits for it too, and a page starts it at creation. `subscribe` calls `listener` at each
     * change, and returns the function that unsubscribes.
     *
     * @example
     * ```ts
     * import { Accounts } from 'accounts'
     * import { useSyncExternalStore } from 'react'
     *
     * const accounts = Accounts.create()
     * const chainId = useSyncExternalStore(
     *   accounts.chain.subscribe,
     *   accounts.chain.get,
     * )
     * ```
     */
    chain: Pick<Plugin.Context['chain'], 'get' | 'subscribe'>
    /**
     * The instance's configuration, with its defaults, which every action of `Actions` takes. Its
     * `chainId` returns the instance's chain at each read, so every action and plugin follows
     * `switchChain`.
     *
     * @example
     * ```ts
     * import { Accounts } from 'accounts'
     *
     * const accounts = Accounts.create()
     * const { chainId, clientId } = accounts.config
     * ```
     */
    config: Config
    /**
     * The connection of the instance's user and app: the app, and the live access keys that the app
     * and the APIs of its connection hold. A member called without a session during an
     * authorization waits for it, as `session.accessToken` does. Each member throws
     * {@link SignedOutError} without a session.
     */
    connection: {
      /**
       * Ends the connection at `POST /v1/connection/disconnect`, with the session's access token:
       * Tempo ID removes the app's consent and tokens. It revokes no access key on the chain, so
       * `remaining` lists each live access key of the connection, the app's own and those that
       * APIs hold, which the user revokes on Tempo ID's connections page.
       * The instance then signs out, unless a session of another user committed during the request,
       * and keeps the user's Tempo ID session. The sign-out sends no revocation of the refresh token
       * that the disconnection revoked. A revocation of a newer one without an answer rejects
       * nothing, since Tempo ID revoked the app's tokens. A failed erasure of the stored session
       * rejects.
       *
       * If Tempo ID refuses the session's live access token with `invalid_token`, and the token
       * targets Tempo ID alone, the call refreshes the tokens once and disconnects again. If Tempo
       * ID refuses the refresh token too, the session ends, and the status is `signedOut`.
       *
       * @throws {SignedOutError} Without a session, when Tempo ID refuses both the access token and
       *   its refresh token (with the refresh's `RequestError` as `cause`), when the session ends
       *   during the refresh (with the disconnection's refusal as `cause`), or when another user
       *   signs in during the refresh.
       * @throws {RequestError} When Tempo ID refuses the session's access token, and the refresh
       *   after it fails without an end of the session, with the refresh's error, as
       *   `session.refresh` throws it.
       * @
[stdout cut after its first 49152 bytes: the command printed 257397 bytes in all, stdout and stderr together, and /tmp/nanocode/950e7d36-d747-7ee3-9bb3-647d93300bd6/tasks/bw4ptlare.output holds them]
