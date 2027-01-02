/**
 * Creates a Tempo ID instance: its configuration, the session of its user, and the namespaces of its
 * plugins.
 *
 * @example
 * ```ts
 * import { Accounts } from 'accounts'
 * import { email } from 'accounts/plugins'
 *
 * const accounts = Accounts.create({
 *   accessKey: {
 *     expiry: '1d',
 *     limits: [{ limit: '10', token: 'ousd' }],
 *   },
 *   // The ID of the app's first-party registration. Only a first-party app signs in with `email`.
 *   clientId: 'example-app',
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
import * as Chains from './internal/Chains.js'
import * as ClientId from './internal/ClientId.js'
import * as CliStore from './internal/CliStore.js'
import type * as Core from './internal/Core.js'
import * as Refresh from './internal/Refresh.js'
import * as DefaultStore from './internal/DefaultStore.js'
// The request of `session.fetch` is small, so its first call loads no chunk.
import * as Fetch from './internal/Fetch.js'
import * as Login from './internal/Login.js'
import * as InstanceChain from './internal/InstanceChain.js'
import * as InternalSession from './internal/Session.js'
import * as SessionHint from './internal/SessionHint.js'
import type * as KeySet from './internal/KeySet.js'
import type * as Payment from './internal/Payment.js'
import * as PaymentFields from './internal/PaymentFields.js'
import * as PopupWindow from './internal/PopupWindow.js'
import * as Presence from './internal/Presence.js'
import * as ViemSettings from './internal/ViemSettings.js'
import type { Permissions } from './Permissions.js'
import * as Plugin from './Plugin.js'
import type { backend } from './plugins/backend.js'
import type { viem } from './plugins/viem.js'
import type * as React from './react/index.js'
import * as Session from './Session.js'
import * as Signal from './internal/Signal.js'
import * as SignIn from './internal/SignIn.js'
import * as SignOut from './internal/SignOut.js'
import * as SiteStorage from './internal/SiteStorage.js'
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
 * - A read of the account of a `viem` client, or a payment, for a signed-in user without a Tempo
 *   Account, such as a new user's sign-in with `accessKey: false`. A sign-in with an access key
 *   creates the account.
 * - `accounts.pay({ session })` for a session without a live access key on the payment's chain,
 *   unless every access key of the session expired, which throws `Accounts.SignedOutError`.
 * - A payment of `accounts.pay` outside a page that the chain refuses, since it holds the access key
 *   revoked or expired, or does not hold it, with the chain's refusal as `cause`.
 * - A charge of `accounts.fetch` or of a payer of `accounts.mpp` outside the access key's signed
 *   limits, if a read finds the access key revoked before it signs, without a `cause`.
 * - A charge of `accounts.fetch`, or a payment of a payer of `accounts.mpp`, that the chain refuses,
 *   since it holds the access key revoked or expired, or does not hold it, with the chain's refusal
 *   as `cause`.
 * - A proof of `accounts.fetch` or a payer's `fetch` that the endpoint refuses, since the
 *   chain holds the access key revoked, without a `cause`.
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
   * The OAuth error code, such as `invalid_authorization_details`. A refusal without one, such as a
   * gateway's error, has `server_error`, and so does a success response without a JSON body. A
   * redirect in place of a response has `redirect_refused`, and a retry meets the same redirect.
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
    | 'configured_passkey'
    | 'connection_mismatch'
    | 'consent_required'
    | 'cross_site_request'
    | 'duplicate_limit'
    | 'duplicate_scope'
    | 'embed_not_permitted'
    | 'employee_required'
    | 'empty_limits'
    | 'empty_scopes'
    | 'events_expired'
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
    | 'invalid_sso_provider'
    | 'invalid_target'
    | 'invalid_token'
    | 'last_owner'
    | 'limit_exceeds_maximum'
    | 'localhost_not_permitted'
    | 'logout_not_permitted'
    | 'malformed_body'
    | 'member_exists'
    | 'missing_key'
    | 'missing_permissions'
    | 'name_unavailable'
    | 'open_app'
    | 'organization_app_access_required'
    | 'organization_exists'
    | 'organization_has_providers'
    | 'organization_membership_required'
    | 'organization_retired'
    | 'organization_role_required'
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
    | 'sso_domain_verification_failed'
    | 'sso_provider_exists'
    | 'sso_required'
    | 'too_many_signing_keys'
    | 'unexpected'
    | 'unknown_allowance'
    | 'unknown_app'
    | 'unknown_code'
    | 'unknown_endpoint'
    | 'unknown_invitation'
    | 'unknown_key'
    | 'unknown_member'
    | 'unknown_order'
    | 'unknown_organization'
    | 'unknown_passkey'
    | 'unknown_realm'
    | 'unknown_resource'
    | 'unknown_screening'
    | 'unknown_session'
    | 'unknown_signing_key'
    | 'unknown_sso_provider'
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
   * Sign-in and the token verifiers expect this origin in `iss`. Each DPoP proof of a request to
   * Tempo ID names it in `htu`. Defaults to the origin of `url`.
   */
  issuer?: string | undefined
  /**
   * The platform capabilities of the key set that the verifiers of Tempo ID's tokens fetch, such as
   * `AccessToken.create`: a cache that instances share, and a function that keeps background work
   * running. A verifier with `cache` starts from its copy, such as in a new Worker isolate, and
   * fetches the set only without one. `defer` also keeps background writes of the `viem` plugin's
   * access key registration marks running after a response, and the `backend` plugin's revocation of
   * the refresh token of a session whose access key expired; a synchronous throw from `defer` is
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
   * opens a new one. If another page deletes the `tempo-id` database, the instance closes its
   * connection for the deletion, and also opens a new one. The deletion signs no open page out, so
   * the next save of such a page writes its session again. If the database holds the DPoP key of the
   * `dpop` plugin or an owner key of the `local` plugin, the deletion waits until every page of the origin closes. Where the browser denies
   * the page storage, such as for a user who blocks the site's data, the default is a
   * `Store.memory()` of the instance, so the user can sign in, and a page load ends the session. The
   * `local` plugin refuses that store, which would lose the owner key. If the store refuses a sign-in's
   * save, the sign-in rejects with the store's error, holds no session, and revokes its refresh token
   * at `POST /oauth2/revoke`. In a browser, a store with `json`, such as `Store.redis`, cannot hold
   * the access key that a sign-in generates, so that sign-in throws a `TypeError` before any
   * request.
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
       * @throws {RequestError} With `rejected` and status 400, when the client ID names a third-party
       *   app, such as an origin. Tempo ID returns the account only to a first-party app, so the call
       *   sends no account read. Sign in with an access key on the chain, and read
       *   `session.accessKey.account`.
       * @throws {RequestError} When Tempo ID refuses the session's access token, and the refresh
       *   after it fails without an end of the session, with the refresh's error, as
       *   `session.refresh` throws it, such as `server_error` with status 0 for a refresh without
       *   a response.
       * @throws {RequestError} With `server_error` and status 0, when the read receives no
       *   response, such as offline. `cause` holds the platform's error. Read the account again.
       * @throws {RequestError} With `server_error` and the HTTP response status, when the response
       *   holds no list of accounts, such as a page of a proxy at `url`. Check `url`.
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
       * @throws {RequestError} With `server_error` and status 0, when the read receives no response
       *   and body within 25 seconds, such as offline. Read the account again.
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
       * @throws {RequestError} With `server_error` and status 0, when the upgrade receives no
       *   response, such as offline. `cause` holds the platform's error. Upgrade the account again.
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
     *     The renewal of an expired access key that only passkeys signed throws with `status` 0,
     *     with no request.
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
     *   Tempo ID session or the authorization receives no response, such as offline. The check waits
     *   10 seconds, and each authorization request 25 seconds. The session stays as it was.
     *   Authorize again.
     * @throws {Error} Named `AbortError`, when a call with `passkey: true` meets another passkey
     *   prompt of the page that is pending, such as at a second click. That prompt continues, and
     *   the session does not change.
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
     * An error of a listener at the load of the stored selection rejects no call. It reports as an
     * uncaught exception.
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
       * @throws {RequestError} With `server_error` and status 0, when the disconnection receives
       *   no response, such as offline. `cause` holds the platform's error. The session stays.
       *   Disconnect again.
       *
       * @example
       * ```ts
       * import { Accounts } from 'accounts'
       *
       * const accounts = Accounts.create()
       * await accounts.connection.disconnect()
       * ```
       */
      disconnect: () => Promise<AccountActions.disconnect.ReturnType>
      /**
       * Returns the connection at `GET /v1/connection`: the app, and its live access keys, newest
       * first, with each one's `holder`, `{ kind: 'app' }`, or `{ kind: 'api', identifier, name }`
       * for an API that holds it for the connection, and the `device` name of the device grant that
       * approved it, or `null`.
       *
       * If Tempo ID refuses the session's live access token with `invalid_token`, and the token
       * targets Tempo ID alone, the call refreshes the tokens once and reads again. If Tempo ID
       * refuses the refresh token too, the session ends, and the status is `signedOut`.
       *
       * @throws {SignedOutError} Without a session, when Tempo ID refuses both the access token and
       *   its refresh token (with the refresh's `RequestError` as `cause`), when the session ends
       *   during the refresh (with the read's refusal as `cause`), or when another user signs in
       *   during the refresh.
       * @throws {RequestError} When Tempo ID refuses the session's access token, and the refresh
       *   after it fails without an end of the session, with the refresh's error, as
       *   `session.refresh` throws it.
       * @throws {RequestError} With `server_error` and status 0, when the read receives no
       *   response, such as offline. `cause` holds the platform's error. Read the connection again.
       * @throws {RequestError} With `server_error` and the HTTP response status, when the response
       *   holds no list of access keys, such as a page of a proxy at `url`. Check `url`.
       *
       * @example
       * ```ts
       * import { Accounts } from 'accounts'
       *
       * const accounts = Accounts.create()
       * const { accessKeys } = await accounts.connection.get()
       * ```
       */
      get: () => Promise<AccountActions.Connection>
    }
    /**
     * The connections of a
     * [registered resource's](https://github.com/tempoxyz/id/blob/main/docs/resources.md) API,
     * such as a paid MCP server: for each user's connection of an app, the API access key that the
     * API holds. Each member throws
     * {@link ConnectionsRequiredError} on an instance created without `connections`.
     */
    connections: {
      /**
       * Verifies an app's access token for the resource, and returns its claims and its
       * connection, with the
       * [API access keys](https://github.com/tempoxyz/id/blob/main/docs/api-access-keys.md) that
       * the API holds for it. The token verifies by its RS256 signature, `typ: at+jwt`, `iss`, an
       * `aud` of `resource` and nothing else but the `userinfo` URL, `exp`, and a `client_id` of
       * `clientIds`. It claims each access key that the access key endpoint prepared and the token
       * names.
       *
       * The access key endpoint of `handler` prepares the access key at the approval. The first
       * token of the connection names it in `api_access_keys`, and the call redeems it at
       * `POST /v1/access-keys/connect` with the access key request's `nonce`.
       *
       * Later calls return the stored access keys without a request. Concurrent calls of one
       * connection redeem once, since the instance serializes them, so one process serves every
       * request of a connection. If a redemption ends without a response, the next call sends the
       * same public key. Tempo ID returns the same key authorization, or refuses the public key
       * with `access_key_pending` if the user approved other limits or scopes since. If the chain
       * does not answer Tempo ID, that refusal is `upstream_unavailable`, and the call keeps the
       * private key for the next call. A token that Tempo ID issues more than a minute after the
       * last redemption names every live access key in `api_access_keys`, so the connection drops
       * the others, as after a revocation. If Tempo ID refuses a prepared access key with
       * `connection_mismatch`, the call discards it. If no live access key remains, the call throws
       * `unknown_allowance` with status 0.
       *
       * @throws {AccessToken.InvalidError} When the token does not verify, has expired, names
       *   another audience, or belongs to an app outside `clientIds`. The API responds with 401.
       *   Since later calls send no request, the call also refuses each DPoP-bound token, whose
       *   `cnf` names a DPoP key.
       * @throws {RequestError} When Tempo ID refuses the redemption, with one of these `reason`
       *   values, which [Errors](https://github.com/tempoxyz/id/blob/main/docs/errors.md)
       *   describes:
       *   - `access_key_pending`: The access key has a key authorization with other limits or
       *     scopes, which the chain has not registered. The next call sends a new one.
       *   - `access_key_taken`: Another app or connection holds the access key. The next call
       *     sends a new one.
       *   - `connection_mismatch`: The `nonce` or public key of a prepared access key does not
       *     match the allowance, such as after a new approval. The call discards that access key,
       *     and redeems the next one.
       *   - `invalid_client`: The client authentication fails, or names another OAuth app than the
       *     policy. Without `clientSecret` or `clientAssertion`, the call throws it before any
       *     request.
       *   - `invalid_token`: Tempo ID refuses the token, such as a DPoP token.
       *   - `rate_limited`: Too many requests from the API or for the user. Retry later.
       *   - `unknown_allowance`: The user approved no connection, the approval expired, or the
       *     app's grant ended. The app authorizes again. With status 0, the connection holds no live
       *     access key, and the token names no prepared one.
       *   - `upstream_unavailable`: A service that Tempo ID depends on failed, such as the chain.
       *     The call keeps the private key that it sent. Retry later.
       *   - `webauthn_required`: The account's passkey did not sign the access key at the
       *     approval. The app authorizes again.
       * @throws {RequestError} With status 0, when the issuer's key set cannot be fetched, as
       *   during an outage.
       *
       * @example
       * ```ts
       * import { Accounts } from 'accounts'
       * import { mpp } from 'accounts/mpp'
       *
       * const accounts = Accounts.create({
       *   clientId,
       *   clientSecret,
       *   connections: { resource: 'https://api.example/mcp', store },
       *   plugins: [mpp()],
       * })
       * const { connection, token } = await accounts.connections.connect({
       *   accessToken,
       * })
       * await accounts.mpp({ session: connection }).fetch(upstream)
       * ```
       */
      connect: (
        parameters: Connections.attach.connect.Parameters,
      ) => Promise<Connections.attach.connect.ReturnType>
      /**
       * Returns the stored connection of the app `clientId` and the user `userId`, without a token
       * and without a request, such as for a payment outside a request. Returns `undefined`
       * without a live access key.
       *
       * @example
       * ```ts
       * import { Accounts } from 'accounts'
       *
       * const accounts = Accounts.create({
       *   clientId,
       *   clientSecret,
       *   connections: { resource: 'https://api.example/mcp', store },
       * })
       * const connection = await accounts.connections.get({ clientId, userId })
       * ```
       */
      get: Connections.attach.ReturnType['get']
    }
    /**
     * The instance's guest account: a root Tempo Account whose owner is a P256 key pair in the
     * instance's store, with no Tempo ID sign-in. With `guest`, a sign-in that selects "Continue as
     * guest" starts a guest session of it, and the first guest session creates it. `signOut` ends the guest session, and keeps the key pair,
     * so the next guest session holds the same account.
     *
     * @example
     * ```ts
     * import { Accounts } from 'accounts'
     *
     * const accounts = Accounts.create({ guest: true })
     * const address = await accounts.guest.get()
     * ```
     */
    guest: {
      /**
       * Forgets the guest account: removes its key pair from the store, and signs out a guest
       * session. Its funds stay on its address, and no key signs for it again. The next guest
       * session creates a new guest account.
       */
      disconnect: () => Promise<void>
      /** Returns the guest account's address, or `undefined` before a guest session creates one. */
      get: () => Promise<`0x${string}` | undefined>
    }
    /**
     * The handler of the instance's server routes, as a function of the Fetch API, under the
     * `handler` option's `basePath`: `POST /access-keys`, the access key endpoint of a policy, with
     * `connections`, `GET /client.json`, the app's metadata document, with `connections.metadata`,
     * `/auth/login`, `/auth/callback`, `POST /auth/logout`, and
     * `GET /auth/session` with the `backend` plugin, `POST /auth/siwe/challenge`,
     * `POST /auth/siwe`, and `POST /auth/siwe/verify` with the `siwe` plugin, and `POST /relay` with the `relay` plugin
     * and `handler.relay`. Any other request receives 404. Mount it on the app's server, such as
     * `app.all('/api/*', (c) => accounts.handler.fetch(c.req.raw))`. With `connections.metadata`, it
     * also serves the protected resource metadata at `/.well-known/oauth-protected-resource` and the
     * resource's path, outside `basePath`, so the app routes that path to it too. The metadata's
     * policy names the handler's `/access-keys` route as its access key endpoint.
     *
     * It runs in any server that serves Fetch requests, such as Hono, a Worker, or Bun. One mount
     * routes each request. Each route matches its exact path only, without a trailing slash, so a
     * guard of the host's router on the same path runs for each request that the route serves. The
     * router loads at the first request, so a page's bundle holds none of it.
     *
     * The relay accepts each signed-in user of the app, so each one can spend the fee payer's
     * balance. Limit callers with the `relay` plugin's `authorize`. With `verify: false`, the relay
     * checks no caller. Tempo ID calls `/access-keys` without the app's session, so then guard the
     * exact `/relay` path, such as with `app.use('/accounts/relay', requireSession)`.
     *
     * The
     * [access key endpoint](https://github.com/tempoxyz/id/blob/main/docs/api-access-keys.md#access-key-endpoint)
     * verifies the access key request token with the issuer's signing keys: its RS256 signature,
     * `typ: access-key-request+jwt`, `iss`, an `aud` of `resource` alone, and `exp`. It refuses a
     * repeated `jti` or `nonce` with 401. It then generates a secp256k1 access key, keeps it under
     * the token's app until a redemption claims it or `pendingLifetime` passes, and returns
     * `{ key_type, public_key }`. A key set that cannot be fetched receives 503. The policy's
     * `accessKeyEndpoint` is the route's URL, such as `https://api.example/accounts/access-keys`.
     *
     * @example
     * ```ts
     * import { Accounts } from 'accounts'
     *
     * const accounts = Accounts.create({
     *   clientId,
     *   clientSecret,
     *   connections: { resource: 'https://api.example/mcp', store },
     *   handler: { basePath: '/accounts' },
     * })
     *
     * app.all('/accounts/*', (c) => accounts.handler.fetch(c.req.raw))
     * ```
     */
    handler: AccountsHandler
    /**
     * Requests one payment from the user's Tempo Account on Tempo ID's payment page, in a frame in
     * a dialog or in a popup window, and resolves with the hash of the transaction once the chain
     * includes the transfer. The account's owner signs on the page, and Tempo ID's sponsor pays the
     * network fee. With the `viem` plugin, the session's access key sends the transfer in place of
     * the page, if it signs on the chain, acts for the account, and its limits hold the amount. The
     * access key's transaction pays its own fee, or the plugin's relay sponsors it. If the relay refuses
     * to pay the fee, a payment that leaves the limit no fee opens the payment page, and sends nothing
     * with the access key. Its own fee
     * spends the limit of the fee token, so a payment in the fee token or in a `USD` stablecoin other than MACH leaves 0.1 of its limit for the fee, on a page. In a frame, the
     * payment page loads in a hidden dialog while the access key's transfer runs, so a transfer that
     * lands shows no dialog. On a page, a transfer that the chain refuses for a low balance opens the
     * deposit page, unless the plugin's `retry` turns off `balance`, and the access key sends again
     * once the deposit arrives. A payment through a relay that leaves the limit no fee opens the payment page in
     * its place, which offers the deposit too. A close of the deposit page rejects with
     * `Plugins.viem.RetryClosedError`. Outside a page, with the `device` plugin, a payment above the
     * access key's limit starts a device grant for an access key whose limit adds the amount, and the
     * access key sends again after the approval. So does a payment that the chain reverts since its fee
     * spent the rest of the limit, such as a payment of the whole limit. A refusal or a failure of the grant rejects with its
     * {@link RequestError}, such as `expired_token` for a code that the user did not approve. On a page, the payment page shows after a transfer that the
     * chain refuses for the access key, such as for its scopes or a spent limit, or for a balance
     * that is still low after the deposit. Without `account`, the session's account on the chain pays. The
     * instance reads the stored session first, and Tempo ID only if the session holds no account.
     * Outside a page, an instance without a session reads the store again, since another process on
     * the store can sign in later. If only the Viem plugin handles payments, a revoked or expired
     * access key triggers another read. The payment can then use a later access key of the same user and
     * account. The plugin's `retry` turns that off with `false`, or with `accessKey: false`.
     * A third-party client ID, such as an origin, sends no read, and the payment page picks the
     * account. So does a session that signed in without a Tempo Account on an instance with
     * `account: false`, so the read creates no account. Outside a page, a call without a session throws {@link SignedOutError} before any request. So does a call with a session that `Session.expired` reports, such as one whose every access key expired, once no plugin sent the payment. Once no plugin sent the payment, a session without a live access key on the payment's chain throws {@link AccessKeyRequiredError}. Examples are a sign-in with `accessKey: false`, and an access key without its private key. On an instance without a `store`, the message of a call without a session names `session`.
     * Call it in a click handler, with `account` for a popup on another chain than the instance's,
     * since a popup opens only before any read. Throws the
     * errors of `Actions.account.pay`, {@link AccessKeyRequiredError} for a signed-in user without a
     * Tempo Account, and {@link SignedOutError} without a session and an account.
     *
     * With `challenge`, a sign-in message from the app's server, such as from `siwe.start`, the
     * payment needs no session: the page signs the user in if needed, pays from the account
     * selected for the app or the user's oldest without `account`, and Pay also has the account sign the message. The access key
     * never sends such a payment. The call resolves with `address` and `challengeSignature`
     * beside `transaction`, which the server verifies with `siwe.complete`. A function
     * `challenge` runs at the call, so its request runs while the dialog or the popup opens.
     *
     * With a guest session, a payment without `account` and `challenge` opens the payment page
     * for the guest account, as `Actions.account.pay_guest` describes. The page posts the transfer,
     * and the guest account's key pair signs it. With `guest: true`, a page's call without a
     * session and without a challenge opens the signed-out payment page, which offers "Continue as
     * guest". That selection starts the guest session, and the same page pays from the guest
     * account. A sign-in on the page pays from the user's account, as without `guest`. Outside a
     * page, a guest session pays through Tempo ID's routes, as `Actions.guest.pay` describes. An
     * outcome that Tempo ID does not confirm within the call rejects with
     * `Actions.guest.PendingError`, which names the checkout, as does an abort or a sign-out after a
     * send may have reached Tempo ID. The store keeps nothing of it, and a later call of the same
     * payment opens a new checkout, which can pay again. A call that ends without an error, such
     * as when its process exits during a send, has no recovery, so the app confirms the outcome of
     * an interrupted payment before it pays again.
     *
     * With the `siwe` plugin's `auth`, a payment without `account`, while the instance holds no
     * session, signs the user in to the app's routes in the same way, and the call
     * resolves with the verify route's result as `auth`, such as `{ token }`. A failed
     * verification resolves with `authError` in place of `auth`, since the transfer landed.
     *
     * With `session`, a fixed session such as the one that `session.get(request)` returns on a
     * backend, that session's access key sends the payment with the `viem` plugin, in place of the
     * instance's session. The access key on the payment's chain names the account, so the call reads
     * neither the store nor Tempo ID. Outside a page, a payment that the access key does not send,
     * such as one above its limits, throws `Actions.account.PageRequiredError` once the access key's
     * attempt ends. A payment above what is left of a limit, which only the node knows, throws it
     * with the node's refusal as its `cause`. So does a call outside the access key's scopes, with
     * a message that names the scopes. A payment above the account's balance throws Viem's
     * `TokenInsufficientBalanceError` with the balance. With an access key that has limits, so does a
     * payment that the chain reverts, such as one of the whole balance, whose fee leaves less. A
     * payment of a token that the access key's limits leave out throws
     * `Actions.account.PageRequiredError` without a viem transaction attempt. Without `session`, resolving the payer can
     * first read Tempo ID.
     * A payment of an access key that the chain holds revoked or expired, or does not hold, throws {@link AccessKeyRequiredError}. Its `cause` is
     * the node's refusal. Examples are a revocation on Tempo ID's connections page, and a device
     * whose clock is behind the chain's. On an instance without a plugin that sends a payment,
     * such as `viem`, it throws at once outside a page, with a message that names the missing plugin.
     * A session whose every access key expired throws {@link SignedOutError} before any request, as
     * its `viem` client and `mpp` payer do. A session without a live access key on the payment's
     * chain otherwise throws {@link AccessKeyRequiredError} before any request. Both apply also with
     * `account`. An `account` other than
     * that access key's account throws {@link RequestError} with the reason `invalid_field` and the
     * field `account`. Outside a page, a payment of a `token` that the chain does not list, which no
     * plugin sent, throws {@link RequestError} with the reason `invalid_field` and the field `token`.
     * With `challenge`, the call ignores `session`.
     *
     * If the signal already aborted, the call rejects with its reason before it reads the session
     * or starts a transfer.
     *
     * @example
     * ```ts
     * import { Accounts } from 'accounts'
     *
     * const accounts = Accounts.create()
     *
     * button.onclick = async () => {
     *   const { transaction } = await accounts.pay({
     *     amount: '50',
     *     memo: 'order-123',
     *     note: 'Pro plan, November',
     *     to: '0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326',
     *     token: 'ousd',
     *   })
     *
     *   const { message } = await (await fetch('/api/auth/siwe/challenge', { method: 'POST' })).json()
     *   const { address, challengeSignature } = await accounts.pay({
     *     amount: '1',
     *     challenge: message,
     *     to: '0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326',
     *     token: 'ousd',
     *   })
     * }
     *
     * // On a backend, the access key of the request's session pays.
     * const session = await accounts.session.get(request)
     * if (session?.method === 'tempo-id')
     *   await accounts.pay({
     *     amount: '1',
     *     session,
     *     to: '0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326',
     *     token: 'ousd',
     *   })
     * ```
     */
    pay: (<
      const parameters extends AccountActions.pay.Parameters &
        Pick<Payment.Payment, 'session'>,
    >(
      parameters: parameters,
    ) => Promise<
      AccountActions.pay.ReturnType<parameters> & PayAuth<plugins>
    >) & {
      /**
       * Loads the payment page of a later `pay` in a hidden dialog's frame, so `pay` shows the
       * payment at once, with its quote, and no skeleton. Call it once the app knows the payment,
       * such as when its payment form opens, and again when the payment changes. It takes the
       * parameters of `pay`, except `attempt`, `challenge`, `session`, and `signal`. It resolves
       * once the frame starts to load, with the preloaded payment, whose `pay` sends it. It never
       * rejects.
       *
       * The preloaded payment's `pay`, or the next `pay` of the same payment, takes the frame. Without `account`, the frame pays from
       * the session's account on the payment's chain, and without either it loads nothing. Before
       * the stored session loads, such as at the page's start, it waits for that read, unless a
       * plugin restores, such as the `redirect` plugin, whose restore only `session.get` runs. With `account` and no
       * `chainId` in a page, it waits for the stored chain selection to load. A
       * sign-out, a `pay`, or a later `preload` during that read makes the call load nothing. A
       * plugin's send, such as the `viem` plugin's, runs first, and the frame shows only if it sends
       * nothing. It loads nothing where `Actions.account.pay_preload` loads nothing. A sign-out
       * closes the frame.
       *
       * @example
       * ```ts
       * const payment = await accounts.pay.preload({
       *   amount: '5',
       *   to: '0x0000000000000000000000000000000000000001',
       *   token: 'ousd',
       * })
       * button.onclick = () => payment.pay()
       * ```
       */
      preload: <const parameters extends AccountActions.pay_preload.Options>(
        parameters: parameters,
      ) => Promise<{
        /**
         * Sends the preloaded payment, as `pay` with the parameters of `preload` sends it. It takes
         * the `signal` of `pay`. A call shows the preloaded frame, or loads its own if another
         * payment or a sign-out closed it.
         */
        pay: (
          options?: Pick<AccountActions.pay.Parameters, 'signal'>,
        ) => Promise<
          AccountActions.pay.ReturnType<parameters> & PayAuth<plugins>
        >
      }>
    }
    /** The session of the instance's user. */
    session: {
      /**
       * Returns a live access token of the session, such as for a request that `session.fetch`
       * does not send. If the access token expires within 30 seconds, the tokens refresh beside
       * the call, as `session.refresh` does, and the call returns the current access token. Only a
       * token that expires within 5 seconds waits for the refresh, and throws its errors.
       * Concurrent calls share one refresh. A call without a session during an authorization, such
       * as the renewal of an expired access key while the status is `reauthorizing`, waits for its
       * session. So does a call during a `session.get` that redeems the code of a redirect,
       * unless an asynchronous `restore` hook of a plugin before `redirect` runs first.
       *
       * A function `reauthorize` or a plugin's `restore` hook can await a call that started
       * before it ran. The call therefore waits for no authorization that awaits the callback.
       * If the callback starts `authorize` synchronously, the call waits for that authorization.
       * Otherwise, without a session, it throws {@link SignedOutError}.
       *
       * @throws {SignedOutError} Without a session, when the access token expires within 5 seconds
       *   and the session holds no refresh token, such as after a sign-in without `offline_access`,
       *   when Tempo ID refuses the refresh token of an expired access token, such as a revoked one,
       *   with its `RequestError` as `cause`, when the refresh finds another user's or another
       *   resource's session or none, and when the renewal signs in another user or for another
       *   resource.
       *
       * @example
       * ```ts
       * import { Accounts } from 'accounts'
       *
       * const accounts = Accounts.create()
       * const accessToken = await accounts.session.accessToken()
       * ```
       */
      accessToken: () => Promise<string>
      /**
       * The XState actor of the session, or `undefined` for an instance without a session, such as
       * a backend's. Its snapshot's `value` is the status, `pending`, `reauthorizing`, `signedIn`,
       * or `signedOut`, and its `context.session` is the session. Read it, and send it no event: the
       * instance's actions change the session. Its `subscribe` calls its observer at each change,
       * such as for `useSelector` from `@xstate/react`.
       *
       * ```mermaid
       * stateDiagram-v2
       *   [*] --> pending
       *   pending --> signedIn: saved session, or sign-in
       *   pending --> reauthorizing: saved session expired, authorization runs
       *   pending --> signedOut: no session
       *   reauthorizing --> signedIn: authorization returns a session
       *   reauthorizing --> signedOut: no Tempo ID session
       *   signedOut --> pending: authorization starts
       *   signedOut --> reauthorizing: authorization starts, held access key expired
       *   signedOut --> signedIn: sign-in
       *   signedIn --> signedOut: signOut, or the access key expires
       *   pending --> signedOut: signOut
       *   reauthorizing --> signedOut: signOut
       * ```
       *
       * @example
       * ```ts
       * import { Accounts } from 'accounts'
       *
       * const accounts = Accounts.create()
       * const subscription = accounts.session.actor!.subscribe((snapshot) => {
       *   if (snapshot.matches('signedOut')) showSignIn()
       * })
       * ```
       */
      actor: InternalSession.machines.session.Actor | undefined
      /**
       * Sends a request with the session's access token, as `Actions.fetch` does: with the `DPoP`
       * scheme and a new proof of the instance's `dpop` key for the request's method and URL, for a
       * DPoP token, and the Bearer scheme otherwise. If the access token expires within 30
       * seconds, the tokens refresh beside the request, and only an access token that expires
       * within 5 seconds waits for the refresh, and throws its errors. A call without a session
       * during an authorization, such as the renewal of an expired access key, waits for its
       * session. So does a call during a `session.get` that redeems the code of a redirect,
       * unless an asynchronous `restore` hook of a plugin before `redirect` runs first. An
       * abort of `init.signal` rejects at once, also during that wait, with the signal's `reason`,
       * or an `AbortError` without one, as with React Native's `AbortSignal`.
       * The access token step runs first, so a refresh or {@link SignedOutError} can come before
       * the `TypeError` of a relative `url` outside a page. A browser tab's sign-out that waits for
       * the refresh revokes its new tokens after the request.
       *
       * If the API requires a DPoP nonce, its `use_dpop_nonce` refusal sends the request once more
       * with a proof of the nonce, as `Actions.fetch` does. The instance keeps the last nonce of
       * each API origin, so later requests send it in their first proof.
       *
       * If a 401 challenge has `error="invalid_token"`, the call
       * refreshes the tokens once. If another refresh replaced the refused access token, such
       * as one that started beside the request, the call sends its tokens, and rotates the refresh
       * token no more. Tempo ID did not issue those tokens since the refusal, so if the API refuses
       * them too, the call refreshes once more, and sends the request again. Without a readable
       * challenge that holds an `error`, a JSON body whose `error` is `invalid_token` refreshes them
       * too. Examples are an access token that expired at the API first, or a Tempo ID session that
       * ended elsewhere. A JSON body can start with a UTF-8 byte order mark, also in React Native.
       * If the API refuses the new access token too, such as an API of another audience, later
       * calls to that URL's origin and path return the refusal with no refresh, until the API accepts
       * an access token of the session, or that access token expires. A refresh for another API or in
       * another tab does not end that time.
       *
       * A readable challenge still applies if the response body fails to decode.
       *
       * New tokens send the request again if its body reads twice. Examples include a string,
       * a `Blob`, and an `ArrayBuffer`. Both a `Blob` and an `ArrayBuffer` can come from an iframe.
       * A `File` of `expo-file-system` reads as a `Blob`.
       *
       * A stream body returns the first response after the refresh, so the next call sends the new
       * tokens.
       *
       * If the tokens refresh beside the request, the refusal waits for that refresh, and sends no
       * other. A session without a refresh token, a failed refresh, and a sign-in of another user or
       * for another resource return the first response. A refused refresh token ends the session.
       *
       * A cross-origin API that answers with no such body must list `WWW-Authenticate` in
       * `Access-Control-Expose-Headers`. Without it, the page cannot read the challenge, and the
       * call returns the first response.
       *
       * With the `backend` plugin, `fetch(request, parameters)` sends the request with the access
       * token of the session that the server request's session cookie names, after a refresh if
       * necessary. It returns `undefined` without that session, and for a SIWE session, which holds
       * no access token.
       *
       * @throws {SignedOutError} Without a session, when the access token expires within 5 seconds
       *   and the session holds no refresh token, and when Tempo ID refuses the refresh token of an
       *   expired access token, such as a revoked one, with Tempo ID's `RequestError` as `cause`. The call sends
       *   no request to the API. The refresh reads the store first, so it also throws when another
       *   context, such as another tab, signed out or signed in another user or for another
       *   resource before that read.
       * @throws {RequestError} With `invalid_dpop_proof` and status 400, when the access token is a
       *   DPoP token, and the instance holds no `dpop` key or another one than the one that bound
       *   it. The call sends no request.
       *
       * @example
       * ```ts
       * import { Accounts } from 'accounts'
       *
       * const accounts = Accounts.create()
       * const response = await accounts.session.fetch({ url: 'https://api.example/me' })
       * ```
       */
      fetch: SessionFetch<plugins>
      /**
       * Returns the session. The first call reads the saved session, and each call first runs the
       * plugins' `restore` hooks, such as the `redirect` plugin's, which completes a redirect's
       * callback. Returns `undefined`, empties the session, and revokes its refresh token at
       * `POST /oauth2/revoke`, when the saved access key expired. The revocation runs beside a
       * renewal, and a failed one rejects nothing. If that revocation receives no response, such
       * as offline, the store keeps the refresh token, or the instance when the store refuses it,
       * and the next `signOut` revokes it. Outside a page, a persistent store that sets `local` or
       * holds its `lock` also holds the token before the call returns. The next `signOut` then revokes the
       * token of a process that exited before the answer. A call that finds no session while an
       * authorization runs, such as `authorize` beside a sign-in, waits for it and returns its
       * session. So does a call that finds no session while another instance on the store
       * authorizes, such as another tab that renews the expired session both tabs read. That wait
       * keeps `session.status`, such as `signedOut`. Makes no other request unless a hook does. If a
       * hook throws, such as for a refused redirect callback, the call reads the saved session before
       * it rethrows, so `session.status` is `signedIn` or `signedOut`, not `pending`.
       *
       * With `reauthorize`, a call that finds no session, or an expired one, authorizes the
       * browser's Tempo ID session, as `authorize` does, unless a sign-out without `everywhere`
       * followed the last sign-in, since the Tempo ID session stays, or the logout of one with
       * `everywhere` runs. A `signedOut` status then stays `signedOut` through the call. An
       * authorization that runs already returns its session first, so the call sends no second one.
       * Overlapping calls with `reauthorize: true` share one call, so they send one authorization, and each returns its session.
       * The first render of `useSession` shares it too, with the default `reauthorizeOnMount`. A call with an
       * object or a function runs its own authorization. `true` uses the instance's `accessKey`.
       * An object passes the parameters of `authorize`, and a function runs as the authorization.
       * The instance's own authorization runs no passkey prompt: it passes `passkey: 'skip'` unless
       * the object names `passkey`. A passkey-owned account then restores without an access key,
       * and its passkey signs each later request. An instance with its own `accessKey` also restores
       * an expired session without an access key. Only an expired access key that the sign-in alone
       * named renews: the renewal needs the passkey, so the call sends no authorization, and the
       * status becomes `signedOut`.
       * If an authorization runs, it spans the restore, so `session.status` is `pending`
       * throughout, or `reauthorizing` with the expired session. If no authorization can run, as
       * the next paragraph describes, the status keeps its value, such as `signedOut`. The result
       * holds no `upgradeAvailable`. A function can call `authorize` itself to read it.
       *
       * With `true` or an object, a refusal that only an interactive sign-in resolves
       * (`sso_required`, `upgrade_required`, or `webauthn_required`) returns `undefined`, so the page shows its
       * sign-in. A third-party client ID, such as an origin, also returns `undefined`, with no
       * authorization request, since it signs in only on an approval page. So does an instance
       * outside a browser without `redirectUri`, such as a CLI's. Tempo ID accepts no redirect URI
       * for its headless authorization, so it signs in again with the device grant. So does an
       * instance outside a browser whose `redirectUri` has a custom scheme, such as
       * `myapp://callback`, since Tempo ID refuses a native app's headless authorization without a
       * client attestation. It signs in again with the `redirect` plugin's `open`. A
       * `webauthn_required`
       * from a passkey's ceremony that ran on the page and failed, such as a dismissed prompt with
       * `passkey: true`, throws with the ceremony's error as its `cause`. A function receives every
       * refusal itself, from its call of `authorize`.
       *
       * The renewal of an expired access key requests it again, as `authorize` describes. If Tempo
       * ID refuses that access key, the call returns `undefined`, and the status becomes
       * `signedOut`, so the page shows its sign-in. A refusal that the access key does not cause,
       * such as `rejected` for the app, throws, as for a call without a renewal. For an expired access
       * key that only passkeys signed, the call sends no authorization, so it returns `undefined` also
       * where Tempo ID would refuse the app. The next sign-in throws that refusal.
       *
       * With the `backend` plugin, `get(request)` returns the session of a server request: the
       * Tempo ID or SIWE session that its session cookie names, after a refresh if its access token
       * expires within 30 seconds. Without that session, and with the plugin's `accessToken`, it
       * returns the session of the access token in the `Authorization` header. Returns `undefined`
       * without either. A refresh of the cookie's session that Tempo ID refuses at each read, such
       * as with `invalid_dpop_proof`, also returns `undefined`, and a request timeout or a rate
       * limit throws.
       * `method` names how the user signed in.
       *
       * @throws {RequestError} On the callback's page of a redirect sign-in, when the callback
       *   carries no valid code, or the token endpoint refuses the code, with the codes that
       *   `redirect.signIn` lists.
       * @throws {Error} The store's error, when the first read of the saved session fails, such
       *   as a device's secure store while the device is locked, before any change sets a session.
       *   The status stays `pending`, and the next call reads the store again. A saved record that
       *   holds no valid session, or a stored entry without valid JSON, returns `undefined`.
       * @throws {Error} The import's error, when the page cannot load the module that rebuilds the
       *   saved session's account, such as while its connection drops. The status stays `pending`.
       *   A browser can keep the failure until the page loads again, which restores the session.
       *
       * @example
       * ```ts
       * import { Accounts } from 'accounts'
       *
       * const accounts = Accounts.create()
       * const session = await accounts.session.get({ reauthorize: true })
       * if (!session) showSignIn()
       * ```
       */
      get: SessionGet<plugins, guest>
      /**
       * Refreshes the session's tokens with its refresh token, saves them, and returns the session.
       * Returns `undefined` without a session or a refresh token. Overlapping calls on one store,
       * also in other tabs, send one request, and each returns the same session, unless its access
       * token expired while the call waited. A sign-out during the refresh, also in another tab,
       * makes it return `undefined` and revoke the new tokens, so the status stays `signedOut`.
       * If the session's access keys expire during the refresh, the session empties for renewal,
       * the new refresh token is revoked, and the call returns `undefined`.
       *
       * If the user leaves a page during a refresh, the browser drops the answer. A page that loads
       * within 20 seconds sends the refresh token again in the background. Tempo ID then returns the
       * same tokens, so the user stays signed in.
       *
       * @throws {RequestError} When the token endpoint refuses the request:
       *   - `invalid_grant`: The refresh token was revoked, expired, or used more than 30 seconds
       *     earlier. Sign in again. This code carries a `reason` only for a refusal of the session's
       *     organization: `organization_app_access_required`, `organization_membership_required`,
       *     or `sso_required`. In a browser, the lock
       *     serializes the refreshes of the store across every tab, so the first refusal throws.
       *     So does a lock in a process on a store of that process alone, such as `Store.memory`,
       *     also without Web Locks, as in React Native. So do the lock file of `Store.file` and
       *     the lease of `Store.postgres`. Each spans every process on the store, while the refresh
       *     still holds it. A rotation of the token without an answer, or a recent refresh of
       *     another process without the lock, keeps the retry. Elsewhere, such as on `Store.redis`, whose lease passes no check,
       *     another process on the store can rotate the same refresh token at once. Tempo ID then
       *     refuses the token until that rotation returns. After the first
       *     `invalid_grant`, the refresh reads the store again. If the store holds other tokens,
       *     the refresh returns that session. Otherwise it sends the same refresh token again
       *     after one second, and receives that rotation's tokens. A second refusal throws.
       *   - `invalid_dpop_proof`: The session's tokens are
       *     [DPoP tokens](https://github.com/tempoxyz/id/blob/main/docs/dpop.md), and the instance
       *     holds no DPoP key or another DPoP key than the one that bound them. The refresh sends
       *     no request, and throws with status 400, since no refresh with this instance succeeds.
       *     The session stays, since another tab can hold the DPoP key that bound it. Sign in
       *     again. Its `reason` is `invalid_dpop_proof`.
       *   - `rate_limited`: The request exceeded a rate limit. Retry later.
       *   - `unexpected`: An unexpected failure. Retry the request.
       * @throws {RequestError} With `server_error` and status 0, when no attempt receives a
       *   response, such as offline. The attempts wait for a response until 25 seconds after the
       *   first, and the refresh sends no attempt more than 20 seconds after the first. An offline
       *   browser skips a fresh attempt unless the app supplies `fetch`. An unanswered attempt
       *   can still rotate the token, so the refresh retries it. The session stays.
       *   Refresh again.
       * @throws {RequestError} With `server_error` and status 200, when the response holds no access
       *   token or no lifetime, such as a page of a proxy at `url`. The session stays.
       *
       * @example
       * ```ts
       * import { Accounts } from 'accounts'
       *
       * const accounts = Accounts.create()
       * const session = await accounts.session.refresh()
       * ```
       */
      refresh: () => Promise<Session.Of<plugins, guest> | undefined>
      /**
       * The status of the session, `pending`, `reauthorizing`, `signedIn`, or `signedOut`, with
       * the session to show: `get` returns it, and `subscribe` calls its listener with each new
       * status and the one before it, and returns the function that unsubscribes. `signedOut` for
       * an instance without a session, such as a backend's, which never calls the listener. `get`
       * returns the same object while the status is unchanged, so the pair fits
       * `useSyncExternalStore` as it is. `accounts.useSession()` reads it in React.
       *
       * The first `subscribe` before any read loads the saved session, after the code that
       * subscribes, so the status leaves `pending` with no other call. A `session.get` in that code
       * reads first. The load runs no restore hook, so an instance with a plugin that restores, such
       * as `redirect` without `open`, loads nothing at a subscription, and its status leaves `pending` at the
       * page's `session.get`. If the store rejects the read, the status stays `pending`. If the
       * saved session's access key expired, the status is `signedOut`, and the store keeps the
       * session for a `session.get` with `reauthorize` to renew.
       *
       * @example
       * ```ts
       * import { Accounts } from 'accounts'
       *
       * const accounts = Accounts.create()
       * const { session, status } = accounts.session.status.get()
       *
       * const unsubscribe = accounts.session.status.subscribe((status, previous) => {
       *   if (status.status === 'reauthorizing') showRenewing(status.session.user)
       *   if (previous.status === 'signedIn' && status.status === 'signedOut')
       *     showSignIn()
       * })
       * ```
       */
      status: InternalSession.Status<Session.Of<plugins, guest>>
      /**
       * Calls `listener` with each new session and the one before it, at each sign-in and
       * sign-out. Returns the function that unsubscribes. An instance without a session never
       * calls it. A saved session whose access key expired, which `get` empties, calls it for
       * neither.
       *
       * @example
       * ```ts
       * import { Accounts } from 'accounts'
       *
       * const accounts = Accounts.create()
       * const unsubscribe = accounts.session.subscribe((session) => render(session))
       * ```
       */
      subscribe: (
        listener: (
          session: Session.Of<plugins, guest> | undefined,
          previous: Session.Of<plugins, guest> | undefined,
        ) => void,
      ) => () => void
    }
    /**
     * Empties the session at once, also when the request fails, deletes the saved session, and
     * revokes its refresh token at `POST /oauth2/revoke`. On a page, the browser sends the
     * revocation also when the page unloads during it, such as at a redirect sign-in that follows
     * the sign-out. The user's Tempo ID session, and every
     * other app's session, stay signed in. The instance saves a signed-out mark, so `session.get`
     * with `reauthorize`, and the `react` plugin's first render, sign the user in again only
     * after the next sign-in, such as through `authorize`. Access tokens work until they expire,
     * at most 5 minutes, and the access key until its `expiry`, but the instance forgets both. A
     * sign-in over a session revoked the refresh token of the session that it replaced already.
     *
     * With `everywhere`, a first-party app also ends the user's Tempo ID session with
     * `POST /v1/auth/logout`, which signs the user out of every app that relies on it. Tempo ID
     * accepts that request only from an enabled first-party app's origin, or from its own. The
     * logout ends only the session whose cookie the instance's requests send, so a native app's
     * sign-out with the `redirect` plugin and `open` leaves the system browser's session. A
     * sign-in of the instance that commits before the logout starts, such as during the
     * revocation, holds the Tempo ID session, so the sign-out sends no logout. Another
     * user's sign-in in another context on the store, such as another tab, holds it too.
     * `passkey.signIn` and `email.signIn` wait for the logout before they send the assertion or the
     * code, so its response never ends their new Tempo ID session. The
     * store holds a signed-out mark of the logout until its answer, so a reload of the page during
     * the logout authorizes nothing. On a page or in a browser worker, a logout that ends the Tempo
     * ID session then clears the mark. Elsewhere, the mark stays until the next sign-in, since a
     * system browser keeps its Tempo ID session. A guest session starts no Tempo ID session, so it
     * keeps the mark. A sign-in of another context during the logout clears it too. If that sign-in
     * commits before the mark lands, only a store with `update` clears it, once the store holds the
     * sign-in's session at the logout's end. Otherwise, the mark stays until the next sign-in.
     * After a reload during the logout, the mark stays until the next sign-in, since the page
     * cannot know whether the logout ended the Tempo ID session. The instance's other tabs empty
     * their session at once, also a tab whose store is local, such as `Store.memory`, which then
     * empties its own copy, since the logout revoked its tokens too.
     *
     * With `everywhere` and `returnTo`, the logout also starts the session handoff of the next
     * sign-in, which returns to `returnTo`. The call resolves with its sign-in page as `signInUrl`.
     * A page passes it to `redirect.login`, which then loads the sign-in page with no redirect
     * through Tempo ID's origin. A call that joins a sign-out in progress, such as a second click of
     * a sign-out button, resolves with the same sign-in page. Only one call of the browser at a time
     * sends `returnTo`, since each start replaces the handoff cookie of a concurrent one.
     *
     * Outside a page, the sign-out rejects when Tempo ID does not answer the revocation. It also
     * rejects when a refresh in progress had an attempt that received no answer, since that
     * refresh may have rotated the token, so the sign-out does not revoke it. A refresh waits at most 25 seconds
     * for an answer, so a sign-out behind a stalled refresh settles. On a page, both
     * reject only when no logout runs. The session stays empty in both cases. The store keeps the
     * refresh token of a revocation without an answer, and the next `signOut` revokes it beside
     * its own. Outside a page, a store that sets `local` or holds its `lock` also holds the token
     * during the revocation. The next `signOut` then revokes the token of a process that ended
     * meanwhile, such as at Ctrl+C. If the revocation receives no answer again, a `signOut` without
     * a session, such as the retry, rejects too. A store that rejects its reads and writes, such as
     * a Redis that is down, still holds the session, so the sign-out revokes the instance's refresh
     * token, and rejects with the store's error.
     *
     * @throws {EverywhereNotAllowedError} For `everywhere` from an app that is not first-party.
     *   The call signs nothing out.
     * @throws {RequestError} With `unexpected`, which
     *   [Errors](https://github.com/tempoxyz/id/blob/main/docs/errors.md) describes, when Tempo ID
     *   fails. Retry the request.
     * @throws {RequestError} With `server_error` and status 0, when the revocation, or the logout
     *   of `everywhere`, receives no response, such as offline. A revocation still without a
     *   response after 10 seconds counts as answered, since it can have reached Tempo ID, and a
     *   second revocation counts as a reuse. A logout still without a response after 10 seconds
     *   throws, so the sign-out settles. The session stays empty, and the next `signOut` revokes
     *   the refresh token. Sign out again.
     *
     * @example
     * ```ts
     * import { Accounts } from 'accounts'
     *
     * const accounts = Accounts.create()
     *
     * // Signs out of this app only.
     * await accounts.signOut()
     *
     * // Signs out of every app on the user's Tempo ID session.
     * await accounts.signOut({ everywhere: true })
     *
     * // With the `redirect` plugin, signs out everywhere and loads the next sign-in at once.
     * const { signInUrl } = await accounts.signOut({
     *   everywhere: true,
     *   returnTo: window.location.href,
     * })
     * accounts.redirect.login({ signInUrl })
     * ```
     */
    signOut: <
      const parameters extends
        | {
            /** Whether the user's Tempo ID session ends too, for a first-party app. Defaults to `false`. */
            everywhere?: boolean | undefined
            /**
             * The page that the next sign-in returns to, on an enabled first-party app's origin. With
             * `everywhere`, the logout also starts that sign-in's session handoff, and the call
             * resolves with its sign-in page. Absent, the logout starts none.
             */
            returnTo?: string | undefined
          }
        | undefined = undefined,
    >(
      parameters?: parameters,
    ) => Promise<
      // Each member of a union of parameters decides its own result.
      parameters extends undefined
        ? void
        : 'returnTo' extends keyof parameters
          ?
              | {
                  /**
                   * The sign-in page that the logout started for `returnTo`, which
                   * `redirect.login` loads at once. A call that joins a sign-out in progress
                   * receives the page of that sign-out's logout. Absent for a Tempo ID without a
                   * site proxy, or for a logout that started no handoff.
                   */
                  signInUrl?: string | undefined
                }
              // A `returnTo` that the type leaves optional or `undefined` can resolve `undefined`.
              | (parameters extends { returnTo: string } ? never : undefined)
          : void
    >
    /**
     * Selects the instance's chain, which `config.chainId` then returns, and saves the selection to
     * `store`, so a later load starts on it. Every sign-in, client, and deposit then uses that
     * chain by default. The `viem` plugin's object-form options stay on the configured `chainId`.
     * Switches run one at a time, in call order, so the last call wins.
     *
     * An access key belongs to one chain. The session's access key on that chain becomes its
     * `accessKey`, and its other access keys move to `accessKeys`. A session without an access key
     * on the selected chain reads its account there before the selection, with the session's access
     * token, since an account's owners, and its address, can differ by chain. A third-party client ID,
     * such as an origin, sends no read, since Tempo ID returns the account only to a first-party app. A failed read rejects
     * with its error, and selects nothing. If Tempo ID refuses the session's live access token with
     * `invalid_token`, and the token targets Tempo ID alone, the call refreshes the tokens once and
     * reads again. If Tempo ID refuses the refresh token too, the session ends, and the status is
     * `signedOut`. A sign-in that a switch overtook keeps its access key in
     * `accessKeys`, and drops an account without one. A sign-in whose `accessKey` names another
     * chain on purpose keeps that access key as `accessKey`. If a stored selection no longer
     * restores, such as after `chains` narrows, the restored session uses its access key on the
     * configured chain when it holds one. Otherwise it stays on its access key's chain until the
     * next switch or sign-in. A new sign-in replaces the session, with its access keys on every
     * chain.
     *
     * On a chain without an access key, the account's owner signs messages and typed data. On a
     * page, the `viem` plugin's first transaction there opens the dialog, which requests an access
     * key on that chain, then sends the transaction. The request takes the instance's `accessKey`,
     * or else the limits, scopes, and lifetime of the session's access key on another chain.
     *
     * A stored selection outside `chains` never restores. The selection applies once `store` saves
     * it, so a failed save rejects with the store's error and selects nothing. If a sign-in
     * replaces the session during the save of the moved session, the selection stays, with that
     * sign-in.
     *
     * Each instance reads the stored selection once. If another tab switches, this instance stays
     * on its chain until the next load. A session that another tab saves with the same access keys
     * on the same chains, such as at a refresh, keeps this instance's choice of `accessKey` and its
     * account, with the saved tokens and access key authorizations. Any other session that the
     * instance reads from the store holds its access key on the instance's chain as `accessKey`
     * when it has one, and drops the account of the other chain.
     *
     * If `from` is set, the switch selects `chainId` only if the selected chain is still `from`
     * when the switch runs, after the earlier switches. Otherwise it resolves and selects nothing.
     *
     * @throws {ChainInvalidError} For a chain ID outside the instance's `chains`. The call selects
     *   nothing.
     * @throws {SignedOutError} When Tempo ID refuses the session's access token and its refresh
     *   token (with the refresh's `RequestError` as `cause`), when the session ends during the
     *   refresh (with the read's refusal as `cause`), when another call replaces the refused
     *   token with an expiring one and the session holds no refresh token (with `expired: true`),
     *   or when another user signs in during the refresh.
     * @throws {RequestError} When Tempo ID refuses the account read (including `invalid_token`
     *   when the session holds no refresh token, the token targets an external `resource`, or the
     *   renewed token does not replace it), or when the refresh after `invalid_token` fails
     *   without ending the session, with the refresh's error as `session.refresh` throws it.
     *
     * @example
     * ```ts
     * import { Accounts } from 'accounts'
     * import { viem } from 'accounts/plugins'
     * import { tempoModerato } from 'viem/tempo/chains'
     *
     * const accounts = Accounts.create({ plugins: [viem()] })
     * await accounts.switchChain({ chainId: tempoModerato.id })
     *
     * // Opens the dialog for an access key on Tempo testnet, then sends.
     * await accounts.token.transferSync({ amount, to, token })
     * ```
     */
    switchChain: (parameters: {
      /** The ID of the chain to select. */
      chainId: number
      /** The ID of the chain that the switch replaces. Absent for a switch from any chain. */
      from?: number | undefined
    }) => Promise<void>
  }

/**
 * Returns the configuration that every action of `Actions` takes, with its defaults, and no session
 * or plugin: `chainId`, `clientId`, `scope`, and `url` are filled in. `Accounts.create` builds its
 * own with it, and takes the same parameters. The scope always holds `openid` and `email`, since
 * every authorization reads the user from the ID token.
 *
 * @throws {ClientIdRequiredError} Outside a browser without `clientId`, where no page's origin can
 *   serve as one.
 * @throws {ChainNameInvalidError} For a `chain` that is neither `mainnet`, `testnet`, nor a chain
 *   ID.
 *
 * @example
 * ```ts
 * import { Accounts } from 'accounts'
 *
 * const config = Accounts.from({
 *   clientId: process.env.CLIENT_ID!,
 *   clientSecret: process.env.CLIENT_SECRET!,
 * })
 * const { scope, url } = config
 * ```
 */
export function from(options: from.Options = {}): Config {
  const { chain, scope = 'offline_access', url, ...rest } = options

  const clientId = (() => {
    if (rest.clientId) return rest.clientId
    // An app on an `https` page can use its origin as its client ID, with no registration. A runtime
    // with a `location` but no page, such as Deno with `--location`, has no such origin.
    if (typeof document !== 'undefined' && typeof location !== 'undefined')
      return location.origin
    throw new ClientIdRequiredError()
  })()

  // Every authorization reads the user from the ID token, which needs `openid` and `email`.
  const scopes = scope.split(' ').filter(Boolean)
  // A `chain` from an untyped source, such as an environment variable, can name no chain, and an
  // instance without a chain ID fails only at its first request.
  const chainId = (() => {
    if (typeof chain === 'number' && Number.isSafeInteger(chain) && chain > 0)
      return chain
    if (chain === undefined || chain === null) return Chains.ids.mainnet
    if (Object.hasOwn(Chains.ids, chain as string))
      return Chains.ids[chain as keyof typeof Chains.ids]
    throw new ChainNameInvalidError({ chain })
  })()
  const config: Config = {
    ...rest,
    chainId,
    clientId,
    scope: [...new Set(['openid', 'email', ...scopes])].join(' '),
    url: url ?? defaultUrl,
  }

  // A server can log a configuration, or an instance that holds it. `JSON.stringify` and
  // `util.inspect` of it show `clientSecret` redacted, and `dpop.jwk` with only its public members,
  // since a JWK can hold the private scalar `d`. Each hook reads its receiver, so a descriptor copy
  // of the configuration, or a `clientSecret` set later, redacts its own values. The hooks are not
  // enumerable, so a spread of the configuration copies neither of them, and a plugin can replace
  // them.
  Object.defineProperties(config, {
    [Symbol.for('nodejs.util.inspect.custom')]: {
      configurable: true,
      value: redactThis,
      writable: true,
    },
    toJSON: { configurable: true, value: redactThis, writable: true },
  })
  return config
}

/**
 * Returns the receiver configuration for a log or JSON, or a copy with `clientSecret` redacted and
 * only the public members of `dpop.jwk` if it holds either. `JSON.stringify` and `util.inspect`
 * call it with the configuration as `this`. The copy replaces each reference to the receiver with
 * itself, so their cycle checks still detect a configuration that reaches itself.
 */
function redactThis(this: Config) {
  if (this.clientSecret === undefined && this.dpop === undefined) return this

  // Each member is an own data property, so a key such as `__proto__` sets no prototype.
  const copy: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(this)) {
    const projected = (() => {
      if ((value as unknown) === this) return copy
      if (key === 'clientSecret' && value !== undefined) return '[redacted]'
      if (key !== 'dpop' || !value) return value
      const dpop = value as Dpop
      const { crv, kty, x, y } = dpop.jwk
      return { jwk: { crv, kty, x, y }, privateKey: dpop.privateKey }
    })()
    Object.defineProperty(copy, key, {
      configurable: true,
      enumerable: true,
      value: projected,
      writable: true,
    })
  }
  return copy
}

export declare namespace from {
  type Options = Omit<Partial<Config>, 'chainId' | 'scope' | 'url'> & {
    /**
     * The chain that the app's access keys act on, unless a sign-in's `accessKey.chainId` names
     * another: Tempo mainnet, `4217`, or Tempo testnet, `42431`, by its name, or any other chain by
     * its ID. Defaults to `mainnet`. The returned configuration holds its ID as `chainId`.
     */
    chain?: 'mainnet' | 'testnet' | number | undefined
    /**
     * Never an option, since `chain` selects the chain. The type refuses a spread of a resolved
     * configuration, whose `chainId` the returned configuration would not hold.
     */
    chainId?: never
    /**
     * The space-separated scopes of the app's tokens beyond `openid` and `email`. Defaults to
     * `offline_access`, for a refresh token.
     */
    scope?: string | undefined
    /** Defaults to `https://id.tempo.xyz`. */
    url?: string | undefined
  }
}

/**
 * Creates an instance: its configuration, the session of its user, and one namespace for each
 * plugin in `plugins`. Each plugin adds a sign-in method or another set of actions, such as `email`
 * or `viem`, under its own name, such as `accounts.email`. `create` takes the options of
 * `Accounts.from` but `par`, which each plugin of a redirect or a dialog sets. `accounts/lite`
 * exports it as `Accounts.create`, which adds no plugin, so an app bundles only the plugins that it
 * names. The root entry's `Accounts.create` adds the `dialog`, `funding`, and `mpp` plugins that
 * `plugins` lacks. An instance without a sign-in plugin signs in only through `authorize`.
 *
 * In a browser, the instance holds the session of its user and saves it to `store`, which
 * defaults to IndexedDB. Elsewhere, an instance with a `cli:` client ID saves it to the file of
 * `Store.file()`, which every CLI of the user shares, in a runtime with Node's file system
 * modules. Any other instance holds a session only with a `store`, such as `Store.file()` in a CLI
 * with a registered client ID. Without one, it holds none, since a backend's instance serves many
 * users. A service that signs in many users with a `cli:` client ID passes `store: false`, and
 * holds none either. An instance without a session runs its plugins' actions, and returns their
 * results, but keeps nothing. A backend keeps each user's session with the `backend` plugin
 * instead.
 *
 * Without `accessKey`, each sign-in without a challenge requests an access key that may transfer up
 * to 5 OUSD, and expires a day after the sign-in. A backend's sign-in without a page, such as with an
 * emailed code, requests none. `accessKey: false` requests none. `account: false` signs users in
 * without a Tempo Account and without an access key.
 *
 * @throws {TypeError} For `accessKey` beside `account: false`.
 * @throws {TypeError} For a DPoP key that lasts as long as the process, such as the `dpop` plugin's
 *   without a store outside a browser, beside a store that keeps the session across runs, such as
 *   `Store.file` or `Store.postgres`. The next run could not refresh the session.
 *
 * @throws {ClientIdRequiredError} Outside a browser without `clientId`, where no page's origin can
 *   serve as one.
 * @throws {ChainNameInvalidError} For a `chain` that is neither `mainnet`, `testnet`, nor a chain
 *   ID.
 * @throws {Error} For a plugin whose `id` is a member of every instance: `account`, `authorize`,
 *   `chain`, `config`, `connection`, `connections`, `handler`, `session`, `signOut`, or
 *   `switchChain`.
 * @throws {Error} For a `handler.basePath` that does not start with `/`, or changes when a URL
 *   parses it.
 * @throws {Error} With `connections.metadata`, for `clientAssertion`, `clientId`, or
 *   `clientSecret`, for a `connections.resource` with a query or a fragment, and for a `basePath`
 *   that sits inside `/.well-known/oauth-protected-resource`.
 * @throws {Error} For `handler.relay` without the `relay` plugin in `plugins`.
 *
 * @example
 * ```ts
 * import { Accounts } from 'accounts/lite'
 * import { dialog, viem } from 'accounts/plugins'
 *
 * const accounts = Accounts.create({ plugins: [dialog(), viem()] })
 *
 * await accounts.dialog.signIn()
 * ```
 */
export function create<
  const plugins extends readonly Plugin.Option[] = [],
  const guest extends Config['guest'] = undefined,
>(
  options: create.Options<plugins> & { guest?: guest } = {},
): Accounts<Plugin.Flatten<plugins>, guest> {
  const {
    accessKey: accessKey_option,
    chains,
    connections: connectionsOptions,
    handler: handlerOptions = {},
    hint,
    plugins: entries = [],
    store: store_option,
    ...rest
  } = options
  // The instance resolves a plain object again at each sign-in, so a duration expiry counts from
  // that sign-in. An access key without `expiry` expires a day after the sign-in.
  const accessKey = () => {
    const value = (() => {
      if (accessKey_option === false) return undefined
      if (typeof accessKey_option === 'function') return accessKey_option()
      return accessKey_option
    })()
    if (!value || value.expiry !== undefined) return value
    return { ...value, expiry: AccessKey_internal.defaultExpiry }
  }
  const named = Plugin.flatten(entries)
  // The plugins' options apply first, in order, and the options that `create` receives win.
  const given = Object.fromEntries(
    Object.entries(rest).filter(([, value]) => value !== undefined),
  )
  const merged = Object.assign(
    {},
    ...named.map((plugin) => plugin.config?.()),
    given,
  ) as from.Options
  // An access key acts for a Tempo Account, which an instance with `account: false` holds none of.
  if (merged.account === false && accessKey_option !== undefined)
    throw new TypeError(
      'Conflicting options: `accessKey` describes an access key for a Tempo Account, which `account: false` creates none of. Remove `accessKey`, or remove `account`.',
    )
  // A `cli:` client ID names a program of one user, so its instance without a store keeps its
  // session in the file that the user's CLIs share. Every reader of `config.store` then reads it.
  // `false` refuses the file, and a plugin's store with it, for an instance of many users.
  if (store_option === false) delete merged.store
  else if (store_option) merged.store = store_option
  else merged.store ??= CliStore.get(merged.clientId)
  // Where the browser denies the page storage, the session lasts until the page unloads. Every
  // reader of `config.store` then reads a store that sets `local`, as with `Store.memory`.
  merged.store ??= SiteStorage.create()
  // A store that outlives the process keeps the session across runs, and the tokens refresh only with
  // the DPoP key that bound them. A DPoP key of the process, such as the `dpop` plugin's without a
  // store outside a browser, would leave the next run a session that it cannot refresh. A shared
  // store, such as `Store.postgres`, keeps no DPoP key, so only a key that each run loads fits it.
  if (
    merged.dpop?.lifetime === 'process' &&
    merged.store?.json &&
    !merged.store.local &&
    !merged.store.private
  )
    throw new TypeError(
      'Conflicting options: the DPoP key lasts as long as the process, but the instance keeps its session in a shared store, such as a database, which keeps no private key, so the next run could not refresh the session. Set `dpop` to a DPoP key that each run loads, such as with `Dpop.fromJwk` from a secret.',
    )
  if (
    merged.dpop?.lifetime === 'process' &&
    (merged.store?.private || merged.store?.durable)
  )
    throw new TypeError(
      "Conflicting options: the `dpop` plugin holds a DPoP key that lasts as long as the process, but the instance keeps its session in a store across runs, such as the file of a `cli:` client ID, so the next run could not refresh the session. Pass the instance's store to the plugin, such as `dpop({ store: Store.file() })` for a `cli:` client ID.",
    )
  // The router compares each request's parsed `pathname` with paths that join `basePath` as text.
  // A `basePath` without a leading `/` would join the host. A `basePath` that parsing changes,
  // such as one with a `..` segment, would match no request.
  const base = (handlerOptions.basePath ?? Handler.basePath).replace(/\/+$/, '')
  if (base && !base.startsWith('/'))
    throw new Error(
      `Invalid \`handler.basePath\`: ${base} does not start with /. Use a \`basePath\` that starts with /, such as /api.`,
    )
  if (new URL(`http://localhost${base}/`).pathname !== `${base}/`)
    throw new Error(
      `Invalid \`handler.basePath\`: ${base} changes when a URL parses it, as with a . or .. segment, an encoded dot, or a backslash. Use a \`basePath\` without them, such as /api.`,
    )
  // An API that Tempo ID discovers authenticates as the app of the document that the handler
  // serves, with the document's key. The signer loads at its first call, so a page's bundle holds
  // no signing code.
  // The document advertises `private_key_jwt` with the metadata's key at a path of the handler, so
  // other credentials, or another client ID, would contradict it.
  const metadata = connectionsOptions?.metadata
  if (metadata) {
    if (merged.clientAssertion || merged.clientId || merged.clientSecret)
      throw new Error(
        'Conflicting credentials: `connections.metadata` names the app and signs its client assertions with its `privateKey`. Remove `clientAssertion`, `clientId`, and `clientSecret`.',
      )
    // Tempo ID discovers no identifier with a query or a fragment, even an empty one.
    if (/[?#]/.test(connectionsOptions.resource))
      throw new Error(
        `Invalid \`connections.resource\`: ${connectionsOptions.resource} holds a query or a fragment, which Tempo ID discovers no resource with. Remove them.`,
      )
    const resource = new URL(connectionsOptions.resource)
    // A `basePath` inside the metadata's path would share a path with the metadata.
    if (`${base}/`.startsWith('/.well-known/oauth-protected-resource/'))
      throw new Error(
        `Invalid \`handler.basePath\`: ${base} sits inside /.well-known/oauth-protected-resource, where the handler serves the resource's metadata. Use another \`basePath\`, such as /api.`,
      )
    merged.clientId = `${resource.origin}${base}/client.json`
    // Tempo ID accepts only its issuer as the audience, so an instance that reaches it at another
    // address signs for `connections.issuer`.
    const issuer = connectionsOptions.issuer ?? merged.issuer
    if (issuer) merged.issuer = issuer
    merged.clientAssertion = async (context) =>
      (await import('./internal/ClientAssertion.js')).sign({
        ...context,
        ...(issuer ? { audience: issuer.replace(/\/+$/, '') } : {}),
        privateKey: metadata.privateKey,
      })
  }
  const config = from(merged)
  const plugins: readonly Plugin.Plugin[] = named
  // Whether a plugin restores at a read, such as the `redirect` plugin's callback, which a status
  // subscription's load leaves to the page's `session.get`.
  const restores = plugins.some((plugin) => plugin.hooks?.restore !== undefined)
  // A store of one user's, a CLI's shared file, or a browser's IndexedDB holds the session. A
  // backend's instance passes no store, since it serves many users.
  const enabled = !DefaultStore.none(merged.store)

  const ids = new Set<string>()
  for (const plugin of plugins) {
    if (reserved.has(plugin.id))
      throw new Error(
        `Invalid plugin ID: ${plugin.id} is a member of every instance. Give the plugin another \`id\`.`,
      )
    // Each namespace has one plugin, so a preset and its caller never both run one plugin's hooks.
    if (ids.has(plugin.id))
      throw new Error(
        `Invalid plugin ID: ${plugin.id} names two plugins. Pass the plugin once, such as by leaving it out of the preset's list.`,
      )
    ids.add(plugin.id)
  }

  // Without the `relay` plugin, the handler has no relay route, so it would answer each fill of a
  // page's `viem({ relay })` with 404.
  if (handlerOptions.relay && !plugins.some((plugin) => plugin.id === 'relay'))
    throw new Error(
      'Invalid `handler.relay`: `plugins` holds no `relay` plugin, so the handler answers each relay request with 404. Add `relay()` to `plugins`, or remove `handler.relay`.',
    )

  // A session belongs to one deployment, app, configured chain, and configured resource set, so
  // another instance never restores it. The JSON tuple keeps the key unique, since an origin, a
  // client ID, and a resource can each hold a colon. Its `[` keeps the name apart from the
  // `backend` plugin's sessions in a shared store, whose keys follow the same prefix with a session
  // ID, which holds no bracket.
  const resources = (() => {
    const { resource } = config
    if (resource === undefined) return []
    const list = typeof resource === 'string' ? [resource] : resource
    return [...new Set(list)].sort()
  })()
  const name = `tempo-id:session:${JSON.stringify([
    new URL(config.url).origin,
    config.clientId,
    config.chainId,
    ...(resources.length > 0 ? [resources] : []),
  ])}`
  const store = DefaultStore.get(config.store)
  const chain = InstanceChain.create({
    chainId: config.chainId,
    chains,
    name,
    store: enabled ? store : undefined,
  })
  // `config.chainId` reads the instance's chain at each use, so every action and plugin follows
  // `switchChain`.
  Object.defineProperty(config, 'chainId', { enumerable: true, get: chain.get })
  Object.defineProperty(config, InstanceChain.configured, {
    value: chain.configured,
  })
  // A page reads the selection with the instance, so its first sign-in uses the selected chain.
  if (enabled && typeof document !== 'undefined')
    chain.load().catch(() => undefined)
  // The calls of `switchChain`, one at a time, so the last call's chain wins.
  const switches = { last: Promise.resolve() }
  // The errors of sign-out revocations without an answer, so `connection.disconnect` tells them
  // from a failed erasure of the stored session, which can reject with the same class.
  const unanswered = new WeakSet<object>()
  // The calls of `session.get` that rejected in the instance's own authorization, so a caller tells
  // them from those that a `restore` hook or the store's first read rejected. The call identifies the
  // failure, since an authorization can reject without an error object.
  const unauthorizedCalls = new WeakSet<Promise<unknown>>()

  let core: Promise<typeof import('./internal/Core.js')> | undefined
  /** Loads `Core` on demand, so startup keeps authorize, refresh, and account flows out of the initial chunk. */
  const loadCore = () =>
    (core ??= import('./internal/Core.js').catch((error: unknown) => {
      core = undefined
      throw error
    }))

  /**
   * Starts the check of the browser's Tempo ID session for an authorization that sends one, beside
   * the load of `Core`, so the check waits for no chunk. Returns `undefined` where the authorization
   * sends none, or can refuse before any request.
   */
  function checkBeside(
    parameters: Pick<Core.authorize.Parameters, 'check' | 'hint'>,
    held: Session.Any | undefined,
  ) {
    // An authorization with a held session sends no check by default, and returns that session
    // where it is for a resource. A renewal can refuse for its access key.
    if (held ?? context.session.renewing()) return undefined
    if (parameters.check === false) return undefined
    // Tempo ID refuses the headless authorization of a third-party app, and `Core` refuses the one
    // of an instance with a resource, also with an empty entry, so it counts each entry.
    const { resource = [], store } = config
    if (ClientId.thirdParty(config.clientId)) return undefined
    if (typeof resource === 'string' || resource.length > 0) return undefined
    // A page's store with `json` holds no generated access key, so `Core` can refuse the call.
    if (store?.json && typeof indexedDB !== 'undefined') return undefined
    const auth = Api.grantConfig(config)
    // The hint cookies replace the check, unless the call names `check`.
    const presence =
      parameters.check === undefined
        ? Presence.read(auth, { hint: parameters.hint })
        : undefined
    // A page with handoff states sends the authorization alone.
    if (presence || Object.keys(Login.header(auth.url)).length > 0)
      return undefined
    const signedIn = Presence.check(auth)
    // The authorization reads the result once `Core` loads. A failed load reads none, so the
    // rejection is handled here too.
    void signedIn.catch(() => undefined)
    return { signedIn, url: auth.url }
  }

  let accountActions: Promise<typeof import('./actions/account.js')> | undefined
  let loadedAccountActions: typeof import('./actions/account.js') | undefined
  /** Loads `actions/account` on demand. */
  const loadAccountActions = () =>
    (accountActions ??= import('./actions/account.js')
      .then((module) => (loadedAccountActions = module))
      .catch((error: unknown) => {
        accountActions = undefined
        throw error
      }))

  // The latest `pay.preload` call, which a sign-out, a `pay`, or a later `pay.preload` replaces, so
  // a call that waits meanwhile loads no frame.
  let payPreloadGeneration = 0
  /** Discards any preloaded payment frame without loading `actions/account` when none was loaded. */
  const discardPay = () => {
    payPreloadGeneration += 1
    if (loadedAccountActions) return loadedAccountActions.pay_discard(config)
    void accountActions?.then(
      (module) => module.pay_discard(config),
      () => undefined,
    )
  }
  // A plugin adds one for a wait of its own, also where another plugin builds its actions and runs
  // none of its hooks.
  const signOutListeners = new Set<() => void>()
  /**
   * Runs the listeners of the instance's sign-outs, once one emptied the session. The error of one
   * is dropped, so the other listeners and the rest of the sign-out still run.
   */
  const runSignOutListeners = () => {
    for (const listener of signOutListeners)
      try {
        listener()
      } catch {}
  }
  const session = InternalSession.create({
    chainId: chain.get,
    enabled,
    // A plugin's actions can replace `getFn`, so a restored session's account reads it late.
    get getFn() {
      return config.getFn
    },
    guest: config.guest === true,
    loadChain: chain.load,
    name,
    onEmptied: runSignOutListeners,
    onMoved: readMoved,
    async onSignIn(session) {
      for (const plugin of plugins)
        await plugin.hooks?.afterSignIn?.(context, session)
    },
    async onSignOut() {
      // The preloaded payment frame shows the payment of the session that loaded it.
      discardPay()
      runSignOutListeners()
      for (const plugin of plugins) await plugin.hooks?.afterSignOut?.(context)
    },
    onUnanswered(error) {
      if (typeof error === 'object' && error) unanswered.add(error)
    },
    // The revocation ends the app's session, and keeps the user's Tempo ID session unless `logout`.
    // It runs before the logout, since a revocation of a token that the logout already revoked
    // counts as a reuse, which revokes the app's tokens of the user's other sessions. A refused
    // revocation, such as of an expired token, leaves the sign-out complete. Without a logout, the
    // revocation is the only end of the session, so one that received no answer throws, after any
    // logout. A JSON body keeps the logout out of the CSRF check for form posts.
    signOut: async (ended, options = {}) => {
      const {
        logout = true,
        onLoggedOut,
        onLogoutUnknown,
        onRevoked,
        onSignInUrl,
        pending = [],
        restored,
        returnTo,
        unrevoked,
      } = options
      /** Revokes `refreshToken`, and returns the error when Tempo ID sent no answer. */
      const revoke = (
        refreshToken: string,
        onAnswer: (() => Promise<void>) | undefined,
        keepalive: boolean,
      ) =>
        Api.revoke(config, { keepalive, refreshToken }).then(
          async () => {
            await onAnswer?.()
            return undefined
          },
          async (error: unknown) => {
            // A rate limit, like no answer, leaves the token live, so a later sign-out sends it again.
            const unanswered =
              !(error instanceof RequestError) ||
              error.status === 0 ||
              error.status === 429 ||
              error.status >= 500
            if (unanswered) return { error }
            await onAnswer?.()
            return undefined
          },
        )
      // A sign-out that revokes nothing, or whose revocation received no answer, rejects with that
      // error after the logout, outside a page. On a page, a logout ends the Tempo ID session. The
      // revocations of earlier sign-outs run beside it, before the logout, and reject nothing.
      const [failure] = await Promise.all([
        (async () => {
          if (unrevoked) return unrevoked
          if (!ended?.refreshToken) return undefined
          // The logout of a first-party app's Tempo ID session revokes the tokens that it issued, and
          // a revocation of a revoked token counts as a reuse, which revokes the app's tokens on the
          // user's other devices.
          if (restored && !ClientId.thirdParty(config.clientId))
            return undefined
          return revoke(
            ended.refreshToken,
            onRevoked,
            options.keepalive === true,
          )
        })(),
        ...pending.map(async (entry) => {
          // The store's entry keeps a pending token for a resend, and a page's unload skips the entry's
          // update after the answer, so a revocation that outlived the unload would be sent again.
          const result = await revoke(
            entry.refreshToken,
            entry.onRevoked,
            false,
          )
          if (result) {
            // A disconnection ignores it, as it does the sign-out's own.
            if (typeof result.error === 'object' && result.error)
              unanswered.add(result.error)
            entry.onUnanswered?.(result.error)
          }
          return undefined
        }),
      ])
      // A third-party app has no CORS grant for the logout, and the Tempo ID session is the user's,
      // which such an app does not end. Its client ID shows it: an origin, a metadata document's
      // URL, a registrar's `app_` ID, or a CLI's `cli:` name. The session decides after the
      // revocations, since a sign-in during them owns the Tempo ID session.
      const loggedOut =
        (typeof logout === 'function' ? await logout() : logout) &&
        !ClientId.thirdParty(config.clientId)
      if (loggedOut) {
        // A logout without a response, such as offline, throws as a revocation without one does. A
        // timer ends a stalled logout, also in its body, so the sign-out settles, and a redirect
        // that waits for it leaves the page. React Native's `AbortSignal` has no `timeout`. A
        // logout that the timer aborts throws too, since it may not have ended the Tempo ID session
        // or its tokens, so the next sign-out revokes them.
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), Api.logoutTimeout)
        const unanswered = (error: unknown) =>
          new RequestError({
            cause: error,
            code: 'server_error',
            message:
              'The logout received no response. Check the connection, and sign out again.',
            status: 0,
          })
        try {
          const response = await Api.post(config, '/v1/auth/logout', {
            json: returnTo ? { return_to: returnTo } : {},
            signal: controller.signal,
          }).catch((error: unknown) => {
            throw unanswered(error)
          })
          const body = await Api.json(response).catch((error: unknown) => {
            if (controller.signal.aborted) throw unanswered(error)
            throw error
          })
          // A Tempo ID without a site proxy, or one that refuses the start as a loop, names no page.
          const signInUrl =
            body && typeof body === 'object' && 'sign_in_url' in body
              ? body.sign_in_url
              : undefined
          if (typeof signInUrl === 'string') onSignInUrl?.(signInUrl)
        } catch (error) {
          // Only a refusal, which Tempo ID sends before it ends the session, or a refused redirect,
          // leaves the session and its tokens. A logout without an answer, or with a server error,
          // can have ended them.
          const refused =
            error instanceof RequestError &&
            (Api.redirectRefused(error) ||
              (error.status >= 400 && error.status < 500))
          if (!refused) onLogoutUnknown?.()
          throw error
        } finally {
          clearTimeout(timer)
        }
        // The logout succeeded, also when the revocation's failure throws below.
        onLoggedOut?.()
      }
      // A page's logout ends the tokens that its Tempo ID session issued, so a later revocation of a
      // pending token counts as a reuse.
      if (loggedOut && typeof document !== 'undefined')
        await Promise.all(pending.map((entry) => entry.onRevoked()))
      // Only the logout of a page ends the token that the failure left, so without one the sign-out
      // rejects there too.
      if (failure && (typeof document === 'undefined' || !loggedOut)) {
        if (typeof failure.error === 'object' && failure.error)
          unanswered.add(failure.error)
        throw failure.error
      }
    },
    store,
  })

  // A page reads the stored session with the instance, beside the stored chain, so the first
  // `session.get` or status subscription, such as at a mount, waits for no read of its own. The read
  // sets no status, which the first load does. A failed read answers no load, so the first load reads
  // again. `preload` never rejects.
  if (enabled && typeof document !== 'undefined')
    void session.preload({ retry: true })

  // A page reads the hint at startup, before the instance reads IndexedDB, which has no synchronous
  // read. A restore without a session, such as after an expired access key, removes it. An access
  // key that expires in an open page leaves its session in the instance and the store, so the hint
  // stays for a next load that renews it, such as with `reauthorize`. An instance that keeps no session
  // has no hint.
  const sessionHint =
    hint && enabled && typeof document !== 'undefined'
      ? SessionHint.create({
          cookie: hint.cookie === true ? undefined : hint.cookie,
          page: {
            document,
            load: String(performance.timeOrigin),
            storage: () => sessionStorage,
          },
        })
      : undefined
  if (sessionHint) {
    session.status.subscribe((status) => {
      if (status.status === 'signedIn') sessionHint.set()
      // A restore that finds the access key expired removes it too, as a read that empties the
      // session does, though the store keeps the session for a renewal.
      if (status.status === 'signedOut' && (!session.get() || session.lapsed()))
        sessionHint.remove()
    })
    // A sign-out or a read after that expiry empties the held session, and the status stays
    // `signedOut`, so no status change reports it.
    session.subscribe((current) => {
      if (!current && session.status.get().status === 'signedOut')
        sessionHint.remove()
    })
  }

  // The refresh in progress for an access token that expires, which every caller in the meantime
  // awaits, so concurrent requests rotate the refresh token once.
  let refreshing: Promise<Session.Any | undefined> | undefined
  // The access token that `refreshing` replaces.
  let refreshingFor: string | undefined
  // The `session.refresh` call in progress, which every overlapping call awaits, so they send one
  // request, also before the instance first reads the store, or while that refresh saves its tokens.
  let exchanging: Promise<Session.Any | undefined> | undefined

  const signOuts = SignOut.create()

  const context: Plugin.Context = {
    accessKey,
    defaultAccessKey: () =>
      accessKey_option === undefined && merged.account !== false
        ? AccessKey_internal.defaultAccessKey()
        : undefined,
    chain: {
      configured: chain.configured,
      get: chain.get,
      load: chain.load,
      stored: chain.stored,
      subscribe: chain.subscribe,
    },
    challenge() {
      for (const plugin of plugins) {
        const value = plugin.hooks?.challenge?.(context)
        if (value) return value
      }
      return undefined
    },
    config,
    session: {
      adoption: () => adoption,
      authorize: session.authorize,
      change: session.change,
      delegating: session.delegating,
      discard: session.discard,
      emptied: session.emptied,
      ended: session.ended,
      exclusive: session.exclusive,
      get: session.get,
      hint: sessionHint?.leave,
      // The stored chain loads beside the stored session, so a restored session reads its chain.
      load: async (options) => {
        const [loaded] = await Promise.all([
          session.load(options),
          chain.load().catch(() => undefined),
        ])
        return loaded
      },
      loggedOut: session.loggedOut,
      name,
      onSignOut(listener) {
        signOutListeners.add(listener)
        return () => {
          signOutListeners.delete(listener)
        }
      },
      // A failed read answers no load, so the next load reads again.
      preload: () => session.preload({ retry: true }),
      reads: session.reads,
      recover: (options) => recover(options),
      // A refresh after a refusal joins a refresh in progress, and `session.accessToken` joins it,
      // so the tokens rotate once. If the joined refresh resolves with the refused refresh token,
      // such as a margin refresh that returned stored tokens or a refresh that committed them
      // before finishing its hooks, the call starts a fresh refresh for that token.
      refresh: async (options) => {
        const starting = session.get()
        const settled = (result: Session.Any | undefined) => {
          if (
            (starting && result?.accessToken !== starting.accessToken) ||
            result?.refreshToken !== options.refreshToken
          )
            return { session: result }
          const current = session.get()
          if (current?.refreshToken !== options.refreshToken)
            return { session: current }
          return undefined
        }
        let joined: Promise<Session.Any | undefined> | undefined
        for (;;) {
          if (refreshing) {
            const pending = refreshing
            if (pending === joined) return await pending
            joined = pending
            const done = settled(await pending)
            if (done) return done.session
            continue
          }
          const pending = exchanging
          const run: Promise<Session.Any | undefined> = (async () => {
            if (pending) {
              const done = settled(await pending)
              if (done) return done.session
            }
            return await Refresh.refresh(context, options)
          })().finally(() => {
            if (refreshing === run) refreshing = undefined
          })
          refreshing = run
          return await run
        }
      },
      reload: session.reload,
      renewing: session.renewing,
      rotations: session.rotations,
      settled: session.settled,
      signedOut: session.signedOut,
      signOutVersion: signOuts.version,
      status: session.status,
      stored: session.stored,
      successor: session.successor,
      unauthorized: (call) => unauthorizedCalls.has(call),
      unmark: session.unmark,
      unread: session.unread,
    },
  }

  // The browser drops the answer of a refresh when the user leaves its page. The next page thus
  // sends the refresh token again, while Tempo ID still returns the same tokens. It runs beside the
  // page's first load of the session. A failure surfaces at the next call that refreshes.
  if (enabled && typeof document !== 'undefined') {
    const unsubscribe = session.status.subscribe((status) => {
      if (status.status === 'pending') return
      unsubscribe()
      if (status.status === 'signedIn')
        void Refresh.resume(context).catch(() => undefined)
    })
  }

  // The result of a refresh after a refusal: the session, and whether Tempo ID issued tokens to a
  // refresh after the refusal. Tokens that it adopted instead, which another context received, carry
  // no answer of Tempo ID since the refusal.
  type Recovery = { received: boolean; session: Session.Any | undefined }
  // The refreshes in progress after a refusal, by the refused access token, in the order of when
  // their requests read that access token. Each refusal of that access token awaits the first one
  // whose request read it no earlier, so a refresh that fails is sent once, not once for each
  // refusal.
  const recovering = new Map<
    string,
    { promise: Promise<Recovery>; requestedAt: number }[]
  >()
  // The exchange after a refusal of adopted tokens in progress, by the refused access token.
  const exchanging_last = new Map<string, Promise<Recovery>>()
  // The access token that the latest refresh after a refusal adopted. A later refusal of the
  // replaced access token reads it, so a refusal of the adopted tokens refreshes once more there too.
  let adoption: string | undefined
  // The refresh of the `session.refresh` call in progress, with the access token that the instance
  // held when it started, so a refusal of that access token shares the tokens that it received.
  let exchanging_recovery:
    | { accessToken: string | undefined; promise: Promise<Recovery> }
    | undefined
  // The DPoP nonce of each API that `session.fetch` calls, by origin, so a later request sends it
  // in its first proof.
  const nonces = new Map<string, string>()
  // The access token that each API refused after the refresh of its own refusal, by origin and
  // path, so `session.fetch` refreshes no more at that API until that token expires. Another API's
  // first refusal still refreshes, and the API's success with the session's token clears it.
  const refused = Api.refusals()
  // The `session.get` call with `reauthorize: true` in progress, which every overlapping call
  // with `reauthorize: true` awaits, so a page that restores from two places sends one authorization.
  let restoring: Promise<Session.Any | undefined> | undefined
  /**
   * Returns the access token that authenticates a read of the user's own data, such as
   * `account.get`, in place of the session cookie. Tempo ID's own pages send its session cookie, with
   * no preflight. Any other page or worker sends the access token, as a CLI does, since only the
   * browser knows whether the `Lax` cookie reaches Tempo ID from it. A cross-origin page then sends one
   * CORS preflight. A DPoP token that the instance's key does not bind, such as in a worker that
   * shares the page's session without its DPoP key, leaves the read to the cookie, as does a page whose
   * session holds no live access token. Returns `undefined` then, on a page without a session, and
   * for the session of a third-party client ID, whose read sends no request.
   * Outside a page, an instance without a session throws `SignedOutError` after one load of the
   * session, and sends no account read. The load revokes an expired session's refresh token.
   */
  async function ownAccessToken() {
    const page = Api.page()
    if (page !== undefined && Api.sameHost(config, { page })) return undefined
    await context.session.load()
    const current = context.session.get()
    // Outside a page, no session cookie reaches Tempo ID, so a read without a session's token can
    // only be refused, and the call throws without an account read. It waits for no authorization in
    // progress, which can itself wait for the read, such as from the instance's `fetch`, and the
    // one load above is its only read of the store.
    if (!current && page === undefined) throw new SignedOutError()
    if (!current) return undefined
    // Tempo ID holds no account of a local or guest session, so a read without its token never
    // reaches it.
    if (Session.guest(current)) throw new GuestSessionError()
    if (Session.local(current)) throw new LocalSessionError()
    // Tempo ID refuses the read of a third-party app with any token, so the call refreshes none.
    if (ClientId.thirdParty(config.clientId)) return undefined
    if (
      page !== undefined &&
      Api.unbound(config, { accessToken: current.accessToken })
    )
      return undefined
    if (page === undefined) return accessToken()
    // A page without a live access token, such as after a refused, failed, or unanswered refresh,
    // still reads with any session cookie that reaches Tempo ID. The session reports the refresh's
    // failure itself.
    return accessToken().catch(() => undefined)
  }

  /**
   * Returns whether two sessions belong to the same user and, when both are Tempo ID sessions,
   * carry access tokens for the same audience.
   */
  function sameSession(
    session: Session.Any,
    options: { other: Session.Any },
  ): boolean {
    if (Session.subject(session) !== Session.subject(options.other))
      return false
    if (!Session.tempoId(session) || !Session.tempoId(options.other))
      return true
    return Api.sameAudience(session.accessToken, {
      other: options.other.accessToken,
    })
  }

  /**
   * Returns whether `error`, a failure of a refresh, ended the session: Tempo ID refused the refresh
   * token, and the session is empty. Any other failure, such as a store that refuses the empty
   * session, keeps the session.
   */
  function endedBy(error: unknown) {
    return (
      error instanceof RequestError &&
      error.code === 'invalid_grant' &&
      !context.session.get()
    )
  }

  /**
   * Returns a live access token of the instance's session. A token that expires within 30 seconds
   * serves while a refresh runs beside it, and one that expires within 5 seconds waits for it.
   * Throws `SignedOutError` when the refresh reads a store that another context emptied, or that
   * holds another user's session, and for an expired access token without a refresh token.
   */
  async function accessToken() {
    return accessTokenFor()
  }

  async function accessTokenFor(captured?: Session.Any) {
    return (await accessTokenSessionFor(captured)).token
  }

  /**
   * Returns a live access token of `captured`, or else of the instance's session, with its session,
   * as {@link accessToken} does. `options.beside` receives the refresh that runs beside a token that
   * expires within 30 seconds, so a refusal of that token waits for it.
   */
  async function accessTokenSessionFor(
    captured?: Session.Any,
    options: {
      beside?: ((refresh: Promise<Session.Any | undefined>) => void) | undefined
    } = {},
  ) {
    await context.session.load()
    const renewing = captured ?? context.session.renewing()
    // An authorization in progress, such as the renewal of an expired access key, sets the session,
    // so a read without a session waits for it, as `session.get` does. A call from a callback
    // inside the authorization, such as a function `reauthorize`, waits for no authorization that
    // waits for it.
    if (!context.session.get() && (await session.idle()))
      await context.session.load()
    const current = context.session.get()
    if (!current) throw new SignedOutError()
    // A renewal that signs in another user, or for another resource, sends none of that session's
    // tokens to a call that started for the renewed session.
    if (renewing && !sameSession(current, { other: renewing }))
      throw new SignedOutError()
    if (Session.guest(current)) throw new GuestSessionError()
    if (Session.local(current)) throw new LocalSessionError()
    const resolved = await (async () => {
      if (current.expiresAt - 30_000 > Date.now())
        return { session: current, token: current.accessToken }
      const pending =
        refreshing ??
        (() => {
          refreshingFor = current.accessToken
          const run = Refresh.refresh(context, { margin: 30_000 }).finally(
            () => {
              if (refreshing !== run) return
              refreshing = undefined
              refreshingFor = undefined
            },
          )
          refreshing = run
          return run
        })()
      // A token that stays valid for the request serves it while the refresh runs beside it, so no
      // call waits for the refresh's round trip. Its failure surfaces at the next call that waits.
      if (current.expiresAt - 5_000 > Date.now()) {
        pending.catch(() => undefined)
        // A refresh of an earlier token, which saved this token and has not settled yet, replaces
        // none of it, so the call reports only a refresh of its own token.
        if (refreshingFor === current.accessToken) options.beside?.(pending)
        return { session: current, token: current.accessToken }
      }
      // The refresh reloads the store, so without new tokens the instance holds the session that
      // another context saved there, or none after its sign-out.
      const latest =
        (await pending.catch((error: unknown) => {
          // A refused refresh token, such as a revoked one, empties the session, so the call throws
          // as it throws without a session, also before the next call reads the empty session.
          // Any other failure, such as a store that refuses the empty session, keeps its own error.
          if (endedBy(error)) throw new SignedOutError({ cause: error })
          throw error
        })) ?? context.session.get()
      if (!latest) throw new SignedOutError()
      // A call that started for one user and audience never sends the token of another user or
      // another resource that another context signed in.
      if (Session.subject(latest) !== Session.subject(current))
        throw new SignedOutError()
      if (Session.guest(latest)) throw new GuestSessionError()
      if (Session.local(latest)) throw new LocalSessionError()
      if (!Api.sameAudience(current.accessToken, { other: latest.accessToken }))
        throw new SignedOutError()
      // A session without a refresh token keeps its access token until its expiry. A token that
      // expires within 5 seconds can expire before the request arrives, so the call sends none.
      // A refreshed session keeps the token that Tempo ID issued, whatever its lifetime.
      const margin = latest.refreshToken ? 0 : 5_000
      if (latest.expiresAt - margin <= Date.now())
        throw new SignedOutError({ expired: !latest.refreshToken })
      return { session: latest, token: latest.accessToken }
    })()

    // Every API refuses a token that another DPoP key binds, so the call sends no request. A session
    // without a refresh token returns its own token near expiry, so the check covers it too.
    Api.checkBound(config, { accessToken: resolved.token })
    return resolved
  }

  // The connections load at their first call, so a page's bundle holds no token verifier.
  let attached: Promise<Connections.attach.ReturnType> | undefined
  function connections() {
    if (!connectionsOptions)
      return Promise.reject(new ConnectionsRequiredError())
    attached ??= import('./internal/Connections.js').then((module) =>
      module.attach(config, connectionsOptions),
    )
    return attached
  }

  // The router loads at the first request, so a page's bundle holds none of it.
  let server: Promise<ServerHandler.create.ReturnType> | undefined

  /** Returns the instance's server routes, which it loads at the first request. */
  function serve() {
    server ??= import('./internal/handlers/Server.js').then((module) =>
      module.create({
        accessKeys: connectionsOptions
          ? async () => (await connections()).accessKeyEndpoint
          : undefined,
        // The `backend` plugin's actions sit on the instance under its `id`.
        backend: (instance as { backend?: BackendHandler.create.Actions })
          .backend,
        basePath: handlerOptions.basePath,
        metadata: metadata && {
          ...metadata,
          authorizationServer: Api.issuer(config),
          chainId: config.chainId,
          clientId: config.clientId,
          resource: connectionsOptions.resource,
        },
        redirectUri: config.redirectUri,
        // The relay spends the fee payer's balance, so it is served only on request. The `relay` plugin's
        // `extend` adds its route to the instance after this object.
        relay: handlerOptions.relay
          ? () => (instance as { relay: Handler.Handler }).relay
          : undefined,
        // The `siwe` plugin's `extend` adds its actions to the instance after this object.
        siwe: (instance as { siwe?: BackendHandler.create.Siwe }).siwe,
      }),
    )
    return server
  }

  /**
   * Refreshes the session's tokens. Overlapping calls share one request. A call during a refresh
   * after a refusal of the session's access token keeps the tokens that Tempo ID issued to it.
   */
  const refresh = () => {
    // The instance holds the refused access token until that refresh saves its tokens, which the
    // refresh under the lock judges older than the call, so it would rotate the refresh token again.
    // After a refresh that failed, or that adopted tokens of another context, the call sends its
    // own request.
    const accessToken = exchanging
      ? undefined
      : context.session.get()?.accessToken
    // The exchange after a refusal of adopted tokens holds Tempo ID's newest tokens, so it comes
    // first.
    const pending =
      accessToken === undefined
        ? undefined
        : (exchanging_last.get(accessToken) ??
          recovering.get(accessToken)?.at(-1)?.promise)
    // A sign-in of another user, or for another resource, during the joined refresh keeps its
    // session, so the call never rotates its grant.
    const held = context.session.get()
    // A refresh after the joined one starts later than the call, so it judges tokens by the start
    // of the call, and keeps those of a sign-in during the wait.
    const started = { at: Date.now(), session: held }
    const own = async (): Promise<Recovery> => {
      let issued: string | undefined
      const session = await Refresh.refresh(context, {
        received(accessToken) {
          issued = accessToken
        },
        started,
      })
      return {
        received: issued !== undefined && session?.accessToken === issued,
        session,
      }
    }
    const next = (): Promise<Recovery> | Recovery => {
      const current = context.session.get()
      if (held && current && !sameSession(current, { other: held }))
        return { received: false, session: current }
      // The joined refresh can save other tokens, such as tokens that it adopted. A refusal of those
      // shares the exchange that starts here.
      if (exchanging_recovery)
        exchanging_recovery.accessToken = current?.accessToken
      return own()
    }
    const exchange = (): Promise<Recovery> =>
      pending
        ? pending.then(
            (result) => (result.received && result.session ? result : next()),
            // A refused refresh token ended the session, so the call throws that refusal too.
            (error: unknown) => {
              if (endedBy(error)) throw error
              return next()
            },
          )
        : own()
    if (exchanging) return exchanging
    const promise = exchange()
    exchanging_recovery = {
      accessToken: context.session.get()?.accessToken,
      promise,
    }
    exchanging = promise
      .then(({ session }) => session)
      .finally(() => {
        exchanging = undefined
        exchanging_recovery = undefined
      })
    return exchanging
  }

  /**
   * Refreshes the session's tokens after an API refused `refusedToken`, which its request read at
   * `requestedAt`. The refresh sends no request if another refresh saved tokens received after
   * `requestedAt`, such as one that started beside the refused request. Overlapping calls with one
   * refused access token share one failure. Resolves with the session, and with `received` when
   * Tempo ID issued its tokens to a refresh after the refusal. With `last`, the refresh adopts no
   * tokens that another context received before it, so Tempo ID checks the grant of the session.
   */
  const recover = (options: {
    last?: boolean | undefined
    refusedToken: string
    requestedAt: number
  }): Promise<Recovery> => {
    const { last, refusedToken, requestedAt } = options
    // A refresh after a refusal decides at the lock from its own refused access token, so it joins
    // no plain refresh: that refresh can return the very access token that it refused.
    const exchange = async (): Promise<Recovery> => {
      let issued: string | undefined
      const session = await Refresh.refresh(context, {
        received(accessToken) {
          issued = accessToken
        },
        refusedToken,
        requestedAt: last ? undefined : requestedAt,
      })
      // A sign-in that superseded the save returns its own tokens, which Tempo ID did not issue to
      // this refresh.
      return {
        received: issued !== undefined && session?.accessToken === issued,
        session,
      }
    }
    // A refusal of tokens that a refresh adopted exchanges the refresh token, so a second adoption
    // never spares the check of a Tempo ID session that ended. Overlapping refusals of the adopted
    // access token share the exchange and its failure.
    if (last) {
      const shared = exchanging_last.get(refusedToken)
      if (shared) return shared
      // A `session.refresh` that started with the refused access token, or a refresh after a
      // first refusal of it, holds the tokens that Tempo ID issued to it, which need no other check.
      // Its adoption or failure exchanges once more.
      const pending =
        (exchanging_recovery?.accessToken === refusedToken
          ? exchanging_recovery.promise
          : undefined) ?? recovering.get(refusedToken)?.at(-1)?.promise
      // The instance holds the refused access token here. A sign-in of another user, or for another
      // resource, during the joined refresh ends the call, so the exchange never rotates its grant.
      const held = context.session.get()
      const force = (): Promise<Recovery> | Recovery => {
        const current = context.session.get()
        if (held && current && !sameSession(current, { other: held }))
          return { received: false, session: current }
        const followed = exchange()
        // The joined refresh can adopt other tokens. A refusal of those shares this exchange, so
        // its tokens refresh once.
        const accessToken = current?.accessToken
        if (
          accessToken === undefined ||
          accessToken === refusedToken ||
          exchanging_last.has(accessToken)
        )
          return followed
        exchanging_last.set(accessToken, followed)
        const remove = () => {
          if (exchanging_last.get(accessToken) === followed)
            exchanging_last.delete(accessToken)
        }
        followed.then(remove, remove)
        return followed
      }
      const promise = (
        pending
          ? pending.then(
              (result) =>
                result.received && result.session ? result : force(),
              () => force(),
            )
          : exchange()
      ).finally(() => {
        exchanging_last.delete(refusedToken)
      })
      exchanging_last.set(refusedToken, promise)
      return promise
    }
    // A refresh whose request read the access token no earlier adopts only tokens that this
    // request's refresh would adopt too, so the refusal joins it. Each entry reads later than the
    // entries before it, so a binary search finds the first one, and a burst of refusals costs
    // no scan of every entry.
    const entries = recovering.get(refusedToken) ?? []
    let low = 0
    let high = entries.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if (entries[middle]!.requestedAt < requestedAt) low = middle + 1
      else high = middle
    }
    const joined = entries[low]
    if (joined) return joined.promise
    // The pending refresh can adopt tokens that another context received before this request read
    // its access token. After it, this refresh keeps the tokens that Tempo ID issued after the
    // refusal, and checks others against its own read time, as the refresh under the lock does.
    // A failure is shared. The exchange after a refusal of adopted tokens holds Tempo ID's newest
    // tokens, so it comes first, and then a `session.refresh` that started with the refused access
    // token.
    const pending =
      exchanging_last.get(refusedToken) ??
      (exchanging_recovery?.accessToken === refusedToken
        ? exchanging_recovery.promise
        : undefined) ??
      entries.at(-1)?.promise
    // The instance holds the refused access token here. A sign-in of another user, or for another
    // resource, that the pending refresh returns ends the call, so the exchange never rotates its
    // grant, also if Tempo ID issued its tokens before this request read its access token.
    const held = context.session.get()
    const promise: Promise<Recovery> = (
      pending
        ? pending.then((result) => {
            const { received, session } = result
            if (!session || received) return result
            if (held && !sameSession(session, { other: held }))
              return { received: false, session }
            const replaced =
              Session.tempoId(session) &&
              InternalSession.machines.replaced({
                current: session,
                lifetime: Api.lifetime(session.accessToken),
                now: Date.now(),
                refusedToken,
                requestedAt,
              })
            if (replaced) return result
            // A refusal of the adopted access token shares this exchange, so its tokens refresh once.
            const followed = exchange()
            const { accessToken } = session
            if (accessToken === undefined) return followed
            const entry = { promise: followed, requestedAt: Date.now() }
            const remove = () => {
              const rest = recovering.get(accessToken) ?? []
              const index = rest.indexOf(entry)
              if (index !== -1) rest.splice(index, 1)
              if (rest.length === 0) recovering.delete(accessToken)
            }
            const list = recovering.get(accessToken) ?? []
            list.push(entry)
            recovering.set(accessToken, list)
            followed.then(remove, remove)
            return followed
          })
        : exchange()
    )
      .then((result) => {
        if (!result.received && result.session)
          adoption = result.session.accessToken
        return result
      })
      .finally(() => {
        // An entry that awaits the entry before it settles after it, so the search ends at the first
        // entry.
        const rest = recovering.get(refusedToken) ?? []
        const index = rest.findIndex((entry) => entry.promise === promise)
        if (index !== -1) rest.splice(index, 1)
        if (rest.length === 0) recovering.delete(refusedToken)
      })
    entries.push({ promise, requestedAt })
    recovering.set(refusedToken, entries)
    return promise
  }

  // The plugins start after every member of `context` holds its value, so an `actions` or a
  // `setup` callback that calls one, such as `session.recover`, reads no member before it.
  const namespaces: Record<string, unknown> = {}
  for (const plugin of plugins) {
    // An own property, so an ID such as `__proto__` names a namespace and sets no prototype.
    if (plugin.actions)
      Object.defineProperty(namespaces, plugin.id, {
        configurable: true,
        enumerable: true,
        value: plugin.actions(context),
        writable: true,
      })
    plugin.setup?.(context)
  }

  /**
   * Runs `fn` with `initial`'s live access token. If Tempo ID refuses a Tempo ID-audience access
   * token with `invalid_token`, refreshes once and retries for the same user and audience, or
   * throws `SignedOutError` when Tempo ID refuses the refresh token too.
   */
  async function withFreshToken<value>(
    initial: { session: Session.Any; token: string },
    fn: (token: string, session: Session.Any) => Promise<value>,
  ): Promise<value> {
    // Re-check the live session before dispatching so a sign-out or user switch while the lazy
    // account actions chunk loaded never sends a superseded session's access token.
    const active = context.session.get()
    if (
      !active ||
      !Session.tempoId(active) ||
      !sameSession(active, { other: initial.session })
    )
      throw new SignedOutError()
    const refreshed =
      active.accessToken !== initial.token &&
      active.expiresAt - 5_000 > Date.now()
    const started = refreshed ? active : initial.session
    const token = refreshed ? active.accessToken : initial.token
    if (refreshed) Api.checkBound(config, { accessToken: token })
    const subject = Session.subject(started)
    return await fn(token, started).catch(async (error: unknown) => {
      // Tempo ID refuses a live access token when the device clock lags or the user's Tempo ID
      // session ended elsewhere. One refresh separates the two cases, as `account.get` does.
      // Tokens issued for an external resource are always refused on Tempo ID's own routes, and
      // a refreshed token keeps the same audience, so skip refreshing them.
      if (
        !(error instanceof RequestError) ||
        error.reason !== 'invalid_token' ||
        Api.grant(config, token).resource
      )
        throw error
      const current = context.session.get()
      if (!current) throw new SignedOutError({ cause: error })
      if (Session.subject(current) !== subject) throw new SignedOutError()
      const replaced = current.accessToken !== token
      if (
        !replaced ||
        (current.expiresAt !== undefined &&
          current.expiresAt - 5_000 <= Date.now())
      ) {
        if (!current.refreshToken)
          throw replaced ? new SignedOutError({ expired: true }) : error
        if (session.refreshBlocked()) throw error
        const refusal = await refresh().then(
          () => undefined,
          (refusal: unknown) => refusal,
        )
        if (refusal === undefined) {
          if (!context.session.get()) throw new SignedOutError({ cause: error })
        } else if (endedBy(refusal)) {
          throw new SignedOutError({ cause: refusal })
        } else {
          throw refusal
        }
      }
      const latest = context.session.get()
      if (!latest || Session.subject(latest) !== subject)
        throw new SignedOutError()
      const renewed = latest.accessToken
      if (
        !renewed ||
        renewed === token ||
        !Api.sameAudience(token, { other: renewed })
      )
        throw error
      return await fn(renewed, latest)
    })
  }

  /** Returns the user's Tempo Account, and saves one that the session's access token read. */
  const getAccount = async (parameters: Core.getAccount.Parameters = {}) => {
    const read = async (accessToken: string | undefined) => {
      // The default resolves after the token, whose read loads the stored chain.
      const chainId = parameters.chainId ?? chain.get()
      const account = await (
        await loadCore().catch((error: unknown) =>
          Api.unloaded(error, { noun: 'account read' }),
        )
      ).getAccount(context, {
        ...parameters,
        accessToken,
        chainId,
      })
      if (account && accessToken) keepAccount(account, { accessToken, chainId })
      return account
    }
    if (parameters.accessToken) return await read(parameters.accessToken)
    const accessToken = await ownAccessToken()
    // After the token selection, as in `session.fetch`.
    const requestedAt = Date.now()
    if (!accessToken) return await read(undefined)
    // The call started for the user of this token, so its retry never returns another user's account.
    const started = context.session.get()
    const subject = started && Session.subject(started)
    /**
     * Refreshes after Tempo ID refused `options.accessToken`, which the call read at
     * `options.requestedAt`, and reads again with the new token. Tokens that the refresh adopted,
     * which Tempo ID did not issue since the refusal, can belong to a Tempo ID session that ended
     * since. Unless `options.last`, a refusal of them refreshes once more, so a refused refresh
     * token ends the session, as the refresh that the adoption spared would have.
     */
    const retry = async (
      error: unknown,
      options: {
        accessToken: string
        last?: boolean | undefined
        requestedAt: number
      },
    ): ReturnType<typeof read> => {
      // Tempo ID refuses a live access token of the session when the user's Tempo ID session ended
      // elsewhere, such as at a logout in another app. One refresh tells that from a stale token:
      // new tokens read again, and a refused refresh token ends the session.
      if (!(error instanceof RequestError) || error.reason !== 'invalid_token')
        throw error
      const current = context.session.get()
      // Whether the refresh returned tokens that Tempo ID did not issue since the refusal.
      let adopted = false
      const ended = await (async () => {
        // An overlapping call's refused refresh can have ended the session already.
        if (!current) return { cause: error }
        if (Session.subject(current) !== subject) throw new SignedOutError()
        // Tokens issued for an external resource are always refused on Tempo ID's own routes,
        // and a refreshed token keeps the same audience. Reload the store first so a Tempo ID
        // session that another context saved for the same user can still replace it.
        if (
          current.accessToken &&
          Api.grant(config, current.accessToken).resource
        ) {
          const latest = await context.session
            .reload({ hooks: true })
            .catch(() => current)
          if (!latest) return { cause: error }
          if (Session.subject(latest) !== subject) throw new SignedOutError()
          if (!latest.accessToken || latest.accessToken === options.accessToken)
            throw error
          if (Api.grant(config, latest.accessToken).resource) throw error
          return undefined
        }
        // Another call can have replaced the refused token already, and then the read sends its token.
        // Tokens that its refresh adopted refresh once more at a refusal, as after this call's own.
        if (current.accessToken !== options.accessToken) {
          adopted = current.accessToken === adoption
          return undefined
        }
        if (!current.refreshToken) throw error
        const result = await recover({
          last: options.last,
          refusedToken: options.accessToken,
          requestedAt: options.requestedAt,
        }).then(
          (recovery) => ({ recovery }),
          (refusal: unknown) => ({ refusal }),
        )
        if ('refusal' in result) {
          if (!endedBy(result.refusal)) throw result.refusal
          return { cause: result.refusal }
        }
        adopted = !result.recovery.received
        // A refresh that finds no session, such as after a sign-out in another context, ends the
        // call as a refused one does.
        return context.session.get() ? undefined : { cause: error }
      })()
      // A page still reads with any session cookie that reaches Tempo ID, as without a live access
      // token.
      if (ended && Api.page() === undefined) throw new SignedOutError(ended)
      // A sign-in of another user during the refresh ends the call, as `session.accessToken` does.
      const latest = context.session.get()
      if (latest && Session.subject(latest) !== subject)
        throw new SignedOutError()
      const renewed = await ownAccessToken()
      // After the token selection, as for the first read.
      const renewedAt = Date.now()
      if (
        options.last ||
        !adopted ||
        !renewed ||
        renewed === options.accessToken
      )
        return await read(renewed)
      return await read(renewed).catch((error: unknown) =>
        retry(error, {
          accessToken: renewed,
          last: true,
          requestedAt: renewedAt,
        }),
      )
    }
    return await read(accessToken).catch((error: unknown) =>
      retry(error, { accessToken, requestedAt }),
    )
  }

  const instance: Record<string, unknown> = {
    ...namespaces,
    account: {
      get: getAccount,
      upgrade: async (parameters?: Core.upgradeAccount.Parameters) => {
        const current = await context.session.load()
        const chainId = context.chain.get()
        const Core = await loadCore().catch((error: unknown) =>
          Api.unloaded(error, { noun: 'account upgrade' }),
        )
        return await Core.upgradeAccount(context, parameters, {
          chainId,
          current,
        })
      },
    },
    authorize: (parameters?: Core.authorize.Parameters) =>
      session.read(() =>
        // Enter the authorization synchronously before loading `Core`, so `session.settled()` and
        // `session.status` observe it at once.
        session.authorize(
          async (run) => {
            const held = await context.session.load()
            // A sign-out since the call, such as during the wait for another tab's authorization,
            // precedes the change below, which would not yield to it.
            if (run.overtaken()) throw new SupersededError()
            const change = context.session.change({ restore: true })
            const checked = checkBeside(parameters ?? {}, held)
            const Core = await loadCore().catch((error: unknown) =>
              Api.unloaded(error, { noun: 'authorization' }),
            )
            const result = await Core.runAuthorize(context, {
              ...parameters,
              change,
              checked,
              renew: accessKey_option === undefined && merged.account !== false,
            })
            if (result instanceof RequestError) throw result
            return result
          },
          {
            // Tempo ID refuses the headless authorization of a third-party app, so the call rejects
            // before the status of the authorization, and `session.status` shows no `pending`. The
            // load settles a status that no read settled yet. An instance or a session for a
            // resource sends no authorization, and `Core.runAuthorize` returns its held session.
            // The load keeps an expired session, also one that expired after an earlier load, so
            // the authorization renews it, and refuses the renewal of an access key without a
            // signer with `missing_key`. A read that found the session expired keeps it as the
            // renewing session, which renews the same way. A session or a renewing session in
            // memory needs no load, so the authorization's load is the only read of the store. An
            // authorization in progress, such as another tab's, can commit a session for a
            // resource, so the call then waits for it as on any other client ID.
            before:
              ClientId.thirdParty(config.clientId) &&
              [config.resource ?? []].flat().length === 0
                ? async ({ contended }) => {
                    if (contended) return
                    // A page's startup read sets the stored session without settling the status,
                    // so only a renewing session or a loaded one skips the load.
                    const loaded =
                      session.actor?.getSnapshot().context.loaded === true
                    if (!session.renewing() && !(loaded && session.get()))
                      await session.load({ expired: 'keep' })
                    const current = session.get() ?? session.renewing()
                    const renews =
                      current !== undefined && Session.expired(current)
                    const scoped =
                      current?.accessToken !== undefined &&
                      Api.grant(config, current.accessToken).resource !==
                        undefined
                    if (!renews && !scoped)
                      throw new RequestError({
                        code: 'invalid_request',
                        message: ClientId.refusal(config.clientId),
                        reason: 'rejected',
                        status: 400,
                      })
                  }
                : undefined,
          },
        ),
      ),
    chain: { get: chain.get, subscribe: chain.subscribe },
    config,
    connection: {
      async disconnect() {
        // Capture the active or renewing session before loading account actions so a concurrent
        // session change during the chunk load cannot disconnect another session.
        const captured = context.session.renewing() ?? context.session.get()
        if (!captured && context.session.status.get().status === 'signedOut')
          throw new SignedOutError()
        const [AccountActions, initial] = await Promise.all([
          loadAccountActions().catch((error: unknown) =>
            Api.unloaded(error, { noun: 'disconnection' }),
          ),
          accessTokenSessionFor(captured),
        ])
        let started: Session.Any | undefined
        let revoked: string | undefined
        const result = await withFreshToken(initial, (token, current) => {
          started = current
          // Only the session that holds the sent access token lost its tokens at the disconnection.
          // Another user's sign-in that commits before the read keeps its refresh token live.
          revoked =
            current.accessToken === token ? current.refreshToken : undefined
          return AccountActions.disconnect(config, { accessToken: token })
        })
        // Tempo ID revoked every token of the app for the user, so a session of the user ends here
        // too. A session of another user, which a sign-in committed during the request, stays. A
        // session that a refused refresh emptied during the request signs out too, so the
        // signed-out mark stops a later `reauthorize`. Tempo ID revoked the app's tokens already,
        // so a revocation without an answer keeps `remaining`. A failed erasure of the stored
        // session rejects, since the store still holds its access key. The disconnection revoked
        // the refresh token that it read, so the sign-out sends no revocation of it.
        const current = context.session.get()
        if (!current || Session.same(started, current))
          await signOut({ revoked }).catch((error: unknown) => {
            if (typeof error === 'object' && error && unanswered.has(error))
              return
            throw error
          })
        return result
      },
      get: async () => {
        // Capture the active or renewing session before loading account actions so a concurrent
        // session change during the chunk load cannot supply another session's access token.
        const captured = context.session.renewing() ?? context.session.get()
        if (!captured && context.session.status.get().status === 'signedOut')
          throw new SignedOutError()
        const [AccountActions, initial] = await Promise.all([
          loadAccountActions().catch((error: unknown) =>
            Api.unloaded(error, { noun: 'connection read' }),
          ),
          accessTokenSessionFor(captured),
        ])
        return await withFreshToken(initial, (token) =>
          AccountActions.connection(config, { accessToken: token }),
        )
      },
    },
    connections: {
      connect: async (parameters: Connections.attach.connect.Parameters) =>
        (await connections()).connect(parameters),
      get: async (parameters: Connections.create.get.Options) =>
        (await connections()).get(parameters),
    },
    handler: {
      async authenticate(
        request: Request,
        options: BackendHandler.authenticate.Options = {},
      ) {
        const { authenticate } = await serve()
        // Only the `backend` plugin's sessions and callback route serve it.
        if (!authenticate)
          throw new Error(
            'Missing plugin: `handler.authenticate` needs the `backend` plugin. Add `backend()` to `plugins`.',
          )
        return authenticate(request, options)
      },
      async fetch(request: Request) {
        return (await serve()).fetch(request)
      },
    },
    guest: {
      disconnect: async () => {
        // The key pair goes first, so no guest session that starts during the sign-out finds it.
        await (await import('./actions/guest.js')).disconnect(config)
        const current = context.session.get() ?? (await context.session.load())
        if (current && Session.guest(current)) await signOut()
      },
      get: async () => (await import('./actions/guest.js')).get(config),
    },
    pay: async (
      options: AccountActions.pay.Parameters & Pick<Payment.Payment, 'session'>,
    ) => {
      if (options.signal?.aborted) throw aborted(options.signal)

      const { session: fixed, ...parameters } = options
      // The payment shows the preloaded frame, or loads its own, so a preload that waits loads none.
      payPreloadGeneration += 1
      // A load of the stored session also loads the stored chain, so the default chain resolves
      // again after it.
      const chainOf = () => parameters.chainId ?? chain.get()
      // An invalid amount, recipient, or memo rejects before a read of the account, before a popup
      // opens, and before a plugin sends.
      PaymentFields.amount(parameters.amount)
      PaymentFields.to(parameters.to)
      const memo =
        parameters.memo === undefined
          ? undefined
          : PaymentFields.memo(parameters.memo)
      const loadActions = () =>
        PopupWindow.until(
          loadAccountActions().catch((error: unknown) =>
            Api.unloaded(error, { noun: 'payment' }),
          ),
          typeof document !== 'undefined' ? parameters.signal : undefined,
        )
      // A plugin's challenge, such as the `siwe` plugin's, signs the user in with the payment, which
      // a guest account cannot, so the payment offers no guest session. The offer's change starts
      // before the first await, so a sign-out during the load or the read of the stored session
      // overtakes the whole payment, also a later selection of Continue as guest.
      const offered =
        parameters.challenge === undefined &&
        config.guest &&
        !fixed &&
        parameters.account === undefined &&
        context.challenge() === undefined
          ? context.session.change()
          : undefined
      // Only the account's owner signs a challenge, on the page, so no plugin sends the payment. The
      // page picks the account, with no read, so a popup still opens within the gesture.
      if (parameters.challenge !== undefined) {
        const chainId = chainOf()
        const reserved = PopupWindow.reserve(config, parameters)
        let handed = false
        try {
          const AccountActions = await loadActions()
          handed = true
          return await AccountActions.pay(
            config,
            PopupWindow.attach(
              {
                ...parameters,
                chainId,
                memo,
              },
              reserved,
            ),
          )
        } finally {
          if (!handed) reserved?.popup?.close()
        }
      }
      /**
       * Reads the stored session again outside a page, if no other instance on the store sends a
       * message of its sign-in. A failed read keeps the instance's session.
       */
      const adopt = async () => {
        if (typeof document !== 'undefined') return
        if (DefaultStore.messaged(config.store)) return
        if (parameters.signal?.aborted) throw aborted(parameters.signal)
        await Signal.abortable(
          context.session.reload({ hooks: true }).catch(() => undefined),
          { signal: parameters.signal },
        )
      }
      let restored: Promise<Session.Any | undefined> | undefined
      /**
       * Loads the stored session once for the payment. The reload takes the result of an unfinished
       * first read, so only an instance that read the store earlier reads it again. The load then
       * empties an expired session, and rejects with the error of a failed read.
       */
      const restore = () =>
        (restored ??= (async () => {
          if (!context.session.get()) await adopt()
          return await context.session.load()
        })())
      // A guest session's account pays on the page, which posts the transfer for its key pair to
      // sign. The reads are local, so the dialog or the popup opens with no request.
      if (config.guest && !fixed && parameters.account === undefined) {
        const cached = context.session.get()
        const held = cached ?? (await restore())
        if (offered?.overtaken()) throw new SupersededError()
        if (held && Session.guest(held)) {
          const { attempt: _attempt, ...rest } = parameters
          // Outside a page, the payment calls the routes of Tempo ID's payment page itself. The
          // `device` plugin shows the funding code of a shortfall without a faucet.
          if (typeof document === 'undefined') {
            const chainId = chainOf()
            const device = (
              instance as {
                device?: { fundGuest?: GuestActions.pay.Options['fund'] }
              }
            ).device
            const Guest = await PopupWindow.until(
              import('./actions/guest.js').catch((error: unknown) =>
                Api.unloaded(error, { noun: 'payment' }),
              ),
              parameters.signal,
            )
            // The `viem` plugin's settings, if installed, name the chain and its RPC; otherwise
            // Tempo's default RPC reads the receipt without loading the `viem` plugin.
            const namespace = (instance as { viem?: viem.Namespace }).viem
            const settings = namespace?.[
              ViemSettings.settings as never
            ] as unknown as viem.Settings | undefined
            return await Guest.pay(config, {
              amount: parameters.amount,
              chainId,
              current: () => context.session.get(),
              fund: device?.fundGuest,
              getClient: (options) => {
                if (!settings) return Guest.defaultClient(options.chainId)
                const chain = settings.chain(options.chainId)
                if (!chain) return undefined
                return Guest.client({
                  chain,
                  transport: settings.rpc(options.chainId),
                })
              },
              memo,
              reload: () => context.session.reload(),
              session: held,
              signal: parameters.signal,
              to: parameters.to,
              token: parameters.token,
            })
          }
          const chainId = chainOf()
          const reserved = PopupWindow.reserve(config, parameters)
          let handed = false
          try {
            const AccountActions = await loadActions()
            handed = true
            return await AccountActions.pay_guest(
              config,
              PopupWindow.attach(
                {
                  ...rest,
                  chainId,
                  current: () => context.session.get(),
                  memo,
                  session: held,
                },
                reserved,
              ),
            )
          } finally {
            if (!handed) reserved?.popup?.close()
          }
        }
        // With `guest`, a page without a session opens the signed-out payment page, which offers
        // Continue as guest. The selection starts the guest session, whose change starts now, so a
        // sign-out during the payment overtakes it.
        if (offered && !held && typeof document !== 'undefined') {
          const { attempt: _attempt, ...rest } = parameters
          const chainId = chainOf()
          const reserved = PopupWindow.reserve(config, parameters)
          let handed = false
          try {
            const AccountActions = await loadActions()
            handed = true
            return await AccountActions.pay_guest(
              config,
              PopupWindow.attach(
                {
                  ...rest,
                  chainId,
                  current: () => context.session.get(),
                  memo,
                  // A close of the page aborts the start, so no guest session commits after the payment.
                  session: (options) =>
                    SignIn.guest(context, {
                      change: offered,
                      signal: parameters.signal
                        ? AbortSignal.any([parameters.signal, options.signal])
                        : options.signal,
                    }),
                },
                reserved,
              ),
            )
          } finally {
            if (!handed) reserved?.popup?.close()
          }
        }
      }
      // A fixed session's access key names the account, so the call reads neither the store nor
      // Tempo ID, whose read would send the instance's own token.
      const named = () => {
        if (!fixed) return undefined
        const chainId = chainOf()
        // An expired access key sends nothing, and outside a page no page takes the payment instead.
        const key = [fixed.accessKey, ...(fixed.accessKeys ?? [])].find(
          (entry) =>
            entry &&
            Number(entry.chainId) === chainId &&
            !AccessKey_internal.expired(entry),
        )
        if (!key) {
          // As a client of the fixed session refuses it, a session whose every access key expired
          // can no longer act, and a session with a live access key on another chain needs one here.
          const held = [fixed.accessKey, ...(fixed.accessKeys ?? [])].filter(
            (entry) => entry !== undefined,
          )
          if (
            held.length > 0 &&
            held.every((entry) => AccessKey_internal.expired(entry))
          )
            throw new SignedOutError()
          throw new AccessKeyRequiredError()
        }
        // Only the session's access key sends, so another account could only reach the payment page.
        if (
          parameters.account !== undefined &&
          parameters.account.toLowerCase() !== key.account.toLowerCase()
        )
          throw new RequestError({
            code: 'invalid_request',
            field: 'account',
            message:
              'Invalid `account`: the access key of `session` acts for another account. Pass the account of that access key, or no `account`.',
            reason: 'invalid_field',
            status: 0,
          })
        return key.account
      }
      // The session's account and access key belong to the instance's chain. A held account opens
      // the page with no read, so a popup still opens within the gesture.
      const own = () => {
        const held = context.session.get()
        const chainId = chainOf()
        if (chainId !== chain.get()) return undefined
        // A parked access key of another chain can act for another account, so only the access
        // key of the payment's chain names one.
        return (
          held?.account?.address ??
          [held?.accessKey, ...(held?.accessKeys ?? [])].find(
            (entry) => entry && Number(entry.chainId) === chainId,
          )?.account
        )
      }
      // A plugin's challenge, such as the `siwe` plugin's, signs the user in to the app with a
      // payment that names no account, while the instance holds no session and the call names none,
      // so a user that signed in signs no second message. The reads are synchronous, so a popup
      // still opens within the gesture.
      const source =
        parameters.account === undefined &&
        !fixed &&
        !own() &&
        !context.session.get()
          ? context.challenge()
          : undefined
      if (source) {
        const reserved = PopupWindow.reserve(config, parameters)
        let handed = false
        let message: string | undefined
        const paid = await (async () => {
          try {
            const AccountActions = await loadActions()
            handed = true
            return await AccountActions.pay(
              config,
              PopupWindow.attach(
                {
                  ...parameters,
                  challenge: async (signal) =>
                    (message = await source.message({
                      chainId: chainOf(),
                      signal,
                    })),
                  chainId: chainOf(),
                  memo,
                },
                reserved,
              ),
            )
          } finally {
            if (!handed) reserved?.popup?.close()
          }
        })()
        // The transfer landed, so a failed sign-in resolves with the transaction and `authError`.
        try {
          if (!paid.challengeSignature)
            throw new RequestError({
              code: 'invalid_request',
              field: 'challenge_signature',
              message:
                'Missing `challenge_signature` in the return URL: the payment landed, but Tempo ID returned no signature of the message. Sign the user in with `dialog.signIn`.',
              status: 0,
            })
          const auth = await source.settle({
            address: paid.address,
            message: message!,
            signature: paid.challengeSignature,
          })
          return { ...paid, auth }
        } catch (error) {
          return { ...paid, authError: error }
        }
      }
      // A named account skips the read below, and outside a page only the stored session holds the
      // access key that sends its payment. A failed read leaves the payment to the plugins, which can
      // send it without the session.
      if (
        typeof document === 'undefined' &&
        !fixed &&
        parameters.account !== undefined &&
        !context.session.get()
      ) {
        await restore().catch(() => undefined)
        if (parameters.signal?.aborted) throw aborted(parameters.signal)
      }
      const held = named() ?? parameters.account ?? own()
      const resolved = held
        ? { account: held, chainId: chainOf() }
        : await (async () => {
            // A stored session, such as on a server after a restart, holds the account, so the
            // store read comes before a read of Tempo ID. Another process on the store signs in
            // without a message to this one, so an instance that read an empty store earlier reads it
            // again.
            await restore()
            const chainId = chainOf()
            const loaded = own()
            if (loaded) return { account: loaded, chainId }
            // Outside a page, only the session's access token reads the account, so without a
            // session the read sends no request. An instance without a store, such as a backend's,
            // never holds one, so the error names the `session` parameter.
            if (!context.session.get() && Api.page() === undefined)
              throw new SignedOutError({
                stateless: DefaultStore.none(config.store),
              })
            // Tempo ID returns the account only to a first-party app, and the page of a
            // third-party app has no CORS grant for the read, so the payment page picks it. A
            // session that signed in without a Tempo Account reads none either, since a page's read
            // would create one, so the payment page picks it too.
            const current = context.session.get()
            if (
              ClientId.thirdParty(config.clientId) ||
              (current && !withAccount(current))
            )
              return undefined
            return {
              account: (await getAccount({ chainId }))?.address,
              chainId,
            }
          })()
      if (!resolved) {
        const chainId = chainOf()
        const reserved = PopupWindow.reserve(config, parameters)
        let handed = false
        try {
          const AccountActions = await loadActions()
          handed = true
          return await AccountActions.pay(
            config,
            PopupWindow.attach(
              {
                ...parameters,
                chainId,
                memo,
              },
              reserved,
            ),
          )
        } finally {
          if (!handed) reserved?.popup?.close()
        }
      }
      const { account, chainId } = resolved
      if (!account) {
        // A signed-in user can hold no Tempo Account, which a sign-in with an access key creates.
        if (context.session.get()) throw new AccessKeyRequiredError()
        throw new SignedOutError()
      }

      const payment = { ...parameters, account, chainId, memo, session: fixed }
      /**
       * Starts the sends of the plugins from `index`, in order, such as `viem` with the session's
       * access key, and resolves with the first payment that one sent. Returns `undefined` at once
       * if no plugin takes the payment, so a popup still opens within the gesture.
       */
      const send = (index: number): AccountActions.pay.Options['attempt'] => {
        for (let next = index; next < plugins.length; next++) {
          const attempt = plugins[next]?.hooks?.pay?.(context, payment)
          if (attempt)
            return attempt.then((sent) =>
              sent ? { ...sent, address: account } : send(next + 1),
            )
        }
        return undefined
      }
      // Outside a page, only a plugin sends the payment, so an instance without one names that fix
      // rather than a sign-in, which would send nothing either.
      const senders =
        typeof document === 'undefined'
          ? plugins.filter((plugin) => plugin.hooks?.pay)
          : undefined
      if (senders?.length === 0) {
        const AccountActions = await loadActions()
        throw new AccountActions.PageRequiredError({
          payment: true,
          sender: false,
        })
      }
      // An app hook can reject after submission or switch the access key before Viem runs.
      // Only the original Viem hook, also one that the `relay` or `wagmi` plugin forwards to, can
      // retry a refusal without a second submission. Its `retry` option turns that off, and is read only
      // after a refusal, since reading it runs the app's chain resolver.
      const resends = (
        (instance as { viem?: viem.Namespace }).viem?.[
          ViemSettings.settings as never
        ] as unknown as viem.Settings | undefined
      )?.retry.resends
      const retries =
        !fixed &&
        senders?.every(
          (sender) =>
            ViemSettings.pay in sender &&
            sender[ViemSettings.pay] === sender.hooks?.pay,
        )
      const generation = signOuts.version()
      const before = session.actor?.getSnapshot().context
      const started = context.session.get()
      const attempt = send(0)
      // Reserve the popup before awaiting the lazy chunk only when no plugin send is in flight.
      const reserved =
        attempt === undefined
          ? PopupWindow.reserve(config, parameters)
          : undefined
      /** Returns the access key of the session on the payment's chain. */
      const keyOf = (
        session: Pick<Session.Any, 'accessKey' | 'accessKeys'> | undefined,
      ) =>
        [session?.accessKey, ...(session?.accessKeys ?? [])].find(
          (entry) => entry && Number(entry.chainId) === chainId,
        )
      // Outside a page, no page takes a payment that no plugin sent. A session that `Session.expired`
      // reports, such as one whose every access key expired, is signed out, as its status shows. An
      // app's plugin can send any token, so only a payment that no plugin sent names `token`: an
      // access key sends only a token that the chain lists, and no sign-in changes that. A session
      // without a live access key on the payment's chain needs one, as its viem client and mpp payer
      // report. An access key without its private key, such as after a revocation, signs nothing,
      // so it is not live.
      const settle = async (attempt: AccountActions.pay.Options['attempt']) => {
        const sent = await attempt
        if (sent) return sent
        const current = context.session.get()
        if (!fixed && current && Session.expired(current))
          throw new SignedOutError()
        const Payment = await import('./internal/Payment.js').catch(
          (error: unknown) => Api.unloaded(error, { noun: 'payment' }),
        )
        Payment.token(parameters.token, { chainId })
        const session = fixed ?? current
        if (!session) return sent
        const key = keyOf(session)
        if (
          !key ||
          !AccessKey_internal.held(key) ||
          AccessKey_internal.expired(key) ||
          key.account.toLowerCase() !== account.toLowerCase()
        )
          throw new AccessKeyRequiredError()
        if (Payment.limited(key, { chainId, token: parameters.token }))
          return sent
        const AccountActions = await loadActions()
        throw new AccountActions.PageRequiredError({
          payment: true,
          token: false,
        })
      }
      /**
       * Settles the payment, and sends it once more with the access key that another process on the
       * store signed in for. Only a payment that the revoked or expired access key could not send runs
       * again, and only for the same user and account, without an observed sign-out meanwhile.
       */
      const resettle = async () => {
        try {
          return await settle(attempt)
        } catch (error) {
          if (
            !retries ||
            resends?.(chainId) === false ||
            generation === undefined ||
            generation !== signOuts.version() ||
            !before ||
            !started ||
            !(
              error instanceof AccessKeyRequiredError ||
              error instanceof SignedOutError
            )
          )
            throw error
          await adopt()
          const current = context.session.get()
          const key = keyOf(current)
          const after = session.actor?.getSnapshot().context
          if (generation !== signOuts.version() || !after) throw error
          if (
            InternalSession.machines.ended({ current: after, started: before })
          )
            throw error
          if (
            !key ||
            !Session.same(current, started) ||
            key.account.toLowerCase() !== account.toLowerCase() ||
            key.keyAuthorization.keyId.toLowerCase() ===
              keyOf(started)?.keyAuthorization.keyId.toLowerCase()
          )
            throw error
          if (parameters.signal?.aborted) throw aborted(parameters.signal)
          return settle(send(0))
        }
      }
      const settled = typeof document === 'undefined' ? resettle() : attempt
      // Attach a rejection handler synchronously before awaiting the lazy chunk so a fast plugin
      // rejection never triggers an unhandled rejection while `loadActions()` is in flight.
      settled?.catch(() => undefined)
      let handed = false
      try {
        let AccountActions: typeof import('./actions/account.js')
        try {
          if (settled) {
            // Return a plugin transfer as soon as it completes or rejects without waiting on the
            // fallback UI chunk.
            const result = await new Promise<
              | {
                  kind: 'actions'
                  actions: typeof import('./actions/account.js')
                }
              | {
                  kind: 'sent'
                  value: NonNullable<Awaited<typeof settled>>
                }
            >((resolve, reject) => {
              settled.then((sent) => {
                if (sent) resolve({ kind: 'sent', value: sent })
              }, reject)
              loadActions().then(
                (actions) => resolve({ kind: 'actions', actions }),
                reject,
              )
            })
            if (result.kind === 'sent') return result.value
            AccountActions = result.actions
          } else {
            AccountActions = await loadActions()
          }
        } catch (error) {
          // A plugin transfer can still complete or reject while the action chunk is loading,
          // so propagate its outcome before falling back to the load or abort error.
          if (settled) {
            const sent = await settled
            if (sent) return sent
          }
          throw error
        }
        handed = true
        // The payment page loads in a hidden dialog while a plugin sends, and shows only if none sent.
        return await AccountActions.pay(
          config,
          PopupWindow.attach({ ...payment, attempt: settled }, reserved),
        )
      } finally {
        if (!handed) reserved?.popup?.close()
      }
    },
    session: {
      accessToken,
      actor: session.actor,
      async fetch(
        parameters: Actions.fetch.Parameters | Request,
        options?: Actions.fetch.Parameters,
      ) {
        if (parameters instanceof Request)
          return backendOf().fetch(parameters, options!)
        // An aborted request rejects at once, also while the call waits for an authorization or a
        // refresh, as `fetch` rejects at the abort.
        const signal = parameters.init?.signal ?? undefined
        if (signal?.aborted) throw aborted(signal)
        // Rejects at the abort, and leaves `promise` running, since other calls can share it.
        const until = <value>(promise: Promise<value>) => {
          if (!signal) return promise
          if (signal.aborted) {
            promise.catch(() => undefined)
            return Promise.reject(aborted(signal))
          }
          return new Promise<value>((resolve, reject) => {
            const abort = () => reject(aborted(signal))
            signal.addEventListener('abort', abort, { once: true })
            promise
              .then(resolve, reject)
              .finally(() => signal.removeEventListener('abort', abort))
          })
        }
        // Capture the active or renewing session at the call, so a renewal or sign-in that commits
        // during the read of the store cannot supply another user's or audience's token to this
        // request.
        const captured = context.session.renewing() ?? context.session.get()
        // The refresh beside the request, for an access token that expires within 30 seconds.
        let beside: Promise<Session.Any | undefined> | undefined
        const initial = await until(
          accessTokenSessionFor(captured, {
            beside(refresh) {
              beside = refresh
            },
          }),
        )
        const token = initial.token
        // After the token selection, so tokens saved while the instance loads the store never count
        // as the refused token's successors.
        const requestedAt = Date.now()
        // The call started for the user and audience of this token, so its retry never sends
        // another user's or another resource's token.
        const subject = Session.subject(initial.session)
        // A relative URL resolves against the page once, so the request, its resend and the key of
        // its API name one URL, also when the page changes its path during the call. The copy keeps
        // `onSend`, which the `viem` plugin passes.
        const request = { ...parameters, url: pinned(parameters.url) }
        const key = apiOf(request.url)
        /**
         * Refreshes after the API refused `options.token`, which the request read at
         * `options.requestedAt`, and sends the request again with the new token. Returns `response`
         * where the call sends nothing again. Tokens that the refresh adopted, which Tempo ID did
         * not issue since the refusal, can belong to a Tempo ID session that ended since. Unless
         * `options.last`, a refusal of them refreshes once more, so a refused refresh token ends the
         * session, as the refresh that the adoption spared would have.
         */
        const resend = async (
          response: Response,
          options: {
            last?: boolean | undefined
            requestedAt: number
            token: typeof token
          },
        ): Promise<Response> => {
          // The API refused a live access token. A slow device clock or a Tempo ID session that
          // ended elsewhere causes this. One refresh separates the two cases, as `account.get`
          // does. If another call replaced the refused token already, the request sends its token.
          const current = context.session.get()
          if (!current?.refreshToken) return response
          // Whether the refresh returned tokens that Tempo ID did not issue since the refusal.
          let adopted = false
          // Whether this call's refresh supplied the resend's token. A token that a refresh beside
          // the call supplied, or that the refresh adopted, never records a refusal, so a later
          // refusal of it still refreshes, and a session that ended in between signs out.
          let refreshed = false
          if (current.accessToken === options.token) {
            // An API that refused the token of a refresh refuses each token of the session, such as
            // an API of another audience, so the call refreshes no more for that API until the
            // refused token expires, also after another API's refusal or another tab replaced it. A
            // response that followed a redirect came from another API, so it refreshes.
            if (reached(response, key) && refused.refuses(key, options.token))
              return response
            // At the first refusal, the refresh beside the request replaces the refused token too,
            // so the call waits for it, and a failed one sends no second refresh. A refresh beside
            // it that replaced no token, such as one whose locked read found the token outside its
            // margin, leaves the call to refresh.
            if (beside && !options.last && options.token === token) {
              const failed = await until(
                beside.then(
                  () => false,
                  () => true,
                ),
              )
              if (
                failed &&
                context.session.get()?.accessToken === options.token
              ) {
                // Another context can save new tokens while the refresh fails, so the call reads
                // the store before it gives up on the refused token. An adopted session of another
                // user runs the plugins' sign-in hooks, as a restore does. A stored token that
                // another DPoP key binds cannot authenticate the resend, so the call returns the
                // response.
                const stored = await until(
                  context.session
                    .reload({ hooks: true })
                    .catch(() => undefined),
                )
                if (
                  !stored?.accessToken ||
                  stored.accessToken === options.token ||
                  Api.unbound(config, { accessToken: stored.accessToken })
                )
                  return response
                // Tempo ID did not issue the stored tokens since the refusal.
                adopted = true
              }
            }
            if (context.session.get()?.accessToken === options.token) {
              // A refused refresh token ends the session, and the call returns the response. A
              // refresh that started beside the request can hold new tokens before the instance
              // does. The refresh under the lock then reads them, and rotates the refresh token no
              // more.
              const recovery = await until(
                recover({
                  last: options.last,
                  refusedToken: options.token,
                  requestedAt: options.requestedAt,
                }).catch(() => undefined),
              )
              if (!recovery) return response
              adopted = !recovery.received
              refreshed = recovery.received
            }
          }
          // Another call replaced the refused token already. Tokens that its refresh adopted refresh
          // once more at a refusal, as after this call's own.
          else adopted = current.accessToken === adoption
          // A stream body reads once, so the call returns the response. The refresh still ran, so
          // the next call sends the new token, and a refused refresh token ends the session.
          if (!Api.resendable(request.init?.body)) return response
          // The resend takes the token of the session that the subject and audience checks read, so
          // a sign-in of another user or for another resource during the call never authenticates
          // the request.
          const latest = context.session.get()
          if (!latest || Session.subject(latest) !== subject) return response
          const renewed = latest.accessToken
          if (
            !renewed ||
            renewed === options.token ||
            !Api.sameAudience(token, { other: renewed })
          )
            return response
          // When the resend read its token, for the refresh after a refusal of it.
          const renewedAt = Date.now()
          void response.body?.cancel().catch(() => undefined)
          // The check of this call's own refresh starts before the resend, so a success of the API
          // with the token while the resend waits ends it unrecorded. A token that another call
          // replaced starts no check, so it never replaces the record of the newer token.
          const finish =
            refreshed && context.session.get()?.accessToken === renewed
              ? refused.check(key, {
                  expiresAt: latest.expiresAt,
                  token: renewed,
                })
              : undefined
          const resent = await Fetch.fetch(config, {
            ...request,
            accessToken: renewed,
            nonces,
          }).catch((error) => {
            finish?.(false)
            throw error
          })
          // A success of the resend is the API's acceptance of the token, as for the first
          // response.
          if (resent.ok && reached(resent, key))
            refused.accepted(key, {
              current: context.session.get()?.accessToken === renewed,
              token: renewed,
            })
          if (adopted && !options.last) {
            finish?.(false)
            if (!(await until(Api.refusesToken(resent)))) return resent
            return await resend(resent, {
              last: true,
              requestedAt: renewedAt,
              token: renewed,
            })
          }
          // A resend that followed a redirect names the refusal of another API, so only the API of
          // the URL records it, and a resend whose token another call replaced records nothing, so
          // it never replaces the record of the new token. The check clones the body before the
          // call returns and reads the clone after, so a slow body never delays the response. A
          // late check records nothing once another call replaced its token, or the API accepted
          // it.
          if (
            !finish ||
            resent.status !== 401 ||
            !reached(resent, key) ||
            context.session.get()?.accessToken !== renewed
          ) {
            finish?.(false)
            return resent
          }
          void Api.refusesToken(resent).then(
            (refuses) =>
              finish(refuses && context.session.get()?.accessToken === renewed),
            () => finish(false),
          )
          return resent
        }

        const response = await Fetch.fetch(config, {
          ...request,
          accessToken: token,
          nonces,
        })
        // An abort during the read of a slow body rejects at once, as the waits above do.
        if (!(await until(Api.refusesToken(response)))) {
          // An API that accepts the token now refreshes again at its next refusal of it, and a check
          // of an earlier refusal that ends after this success records nothing. Only a success
          // counts as acceptance, since an outage such as a 503 says nothing of the token.
          if (response.ok && reached(response, key))
            refused.accepted(key, {
              current: context.session.get()?.accessToken === token,
              token,
            })
          return response
        }
        return await resend(response, { requestedAt, token })
      },
      get: (parameters: Core.getSession.Parameters | Request = {}) => {
        if (parameters instanceof Request)
          return backendOf().get(parameters, {
            // Only the `siwe` plugin's token mode hands a session's ID to a page as a bearer token.
            token:
              (
                (instance as { siwe?: Record<symbol, unknown> }).siwe?.[
                  BackendOperations.siwe
                ] as { token?: boolean } | undefined
              )?.token === true,
          })
        const read = (
          reauthorize: Core.getSession.Parameters['reauthorize'],
        ): Promise<Session.Any | undefined> => {
          const call = session.read(async () => {
            const runRestore = async (end: () => void) => {
              // A restore, such as a redirect's callback, completes on the selected chain, so the
              // stored selection loads first. A failed read runs no hook, so a later read restores.
              // The stored session reads beside it, so a restore waits for one round trip of the
              // store. A hook's change keeps its session over the read's.
              const [loaded] = await Promise.all([
                chain.load().then(
                  () => true,
                  () => false,
                ),
                session.preload(),
              ])
              if (!loaded) return
              for (const plugin of plugins) {
                const restored = plugin.hooks?.restore?.(context)
                if (!restored) continue
                // A hook that restores nothing settles at once. Any other one can await an access
                // token read, so the reads then wait only for an authorization that it started.
                const settled = await Promise.race([
                  restored.then(() => true),
                  Promise.resolve().then(() => false),
                ])
                if (settled) continue
                end()
                await restored
              }
            }
            // A hook that throws, such as for a refused redirect callback, leaves the saved session
            // in the store, so the read still settles the status. The read takes the restore's own
            // read of the store, and a failed read keeps the hook's error.
            const restore = async (run = runRestore) => {
              // An access token read without a session waits for the reads before the hooks, and
              // then for the authorization that a hook, or this call after the hooks, runs.
              const end = session.preflight()
              try {
                await run(end)
              } catch (error) {
                await context.session.load().catch(() => undefined)
                throw error
              } finally {
                end()
              }
            }
            // A third-party app signs in only on an approval page, so the visitor stays signed out,
            // and the page shows its sign-in. Outside a browser without `redirectUri`, such as a CLI
            // or a server, no page origin can serve as the redirect URI, so Tempo ID would refuse the
            // authorization. The program signs in again, such as with the device grant. `Api.page`
            // counts a `location` getter that throws, as in Deno without `--location`, as no page. A
            // redirect URI without a web origin, such as `myapp://callback`, names a native app,
            // whose headless authorization Tempo ID refuses without a client attestation, which the
            // instance never sends. The app signs in again in an authentication sheet. The read then
            // runs no authorization, so the status shows no `pending` that no request follows.
            const unauthorized =
              typeof reauthorize !== 'function' &&
              !Api.reauthorizes(context.config)
            // An authorization that runs now, such as `accounts.authorize` beside a sign-in, sets
            // the session that the read returns, so a read without a session waits for it, in place
            // of a second authorization.
            if (!reauthorize || unauthorized) {
              await restore()
              const loaded = await context.session.load()
              if (loaded) return loaded
              if (await context.session.settled())
                return await context.session.load()
              // If another instance on the store authorizes, such as another tab that renews the
              // expired session both tabs restore, the read waits for its session in the
              // authorization's Web Lock, as a read that authorizes does. The check follows the read
              // of the store, as the lock's request does there. A signed-out instance waits for no
              // other authorization, so its status stays `signedOut`.
              if (
                (session.actor !== undefined &&
                  InternalSession.machines.declined(
                    session.actor.getSnapshot(),
                  )) ||
                !(await session.contended())
              )
                return undefined
              if (unauthorized)
                return await context.session.authorize(() =>
                  context.session.load(),
                )
              // A first-party read is no authorization, so its wait keeps the status, such as
              // `signedOut` for a visitor who never signed in, and a React decline holds.
              await session.waitAuthorization()
              return await context.session.load()
            }

            // The instance's own authorization, with the parameters of `reauthorize`. With `keep`, a
            // refusal for a missing Tempo ID session keeps the held session.
            const authorizeWith = (keep: boolean) => {
              const authorizeParameters =
                typeof reauthorize === 'object' ? reauthorize : {}
              return async () => {
                const change = context.session.change({ restore: true })
                const checked = checkBeside(
                  authorizeParameters,
                  context.session.get(),
                )
                const Core = await loadCore().catch((error: unknown) =>
                  Api.unloaded(error, { noun: 'authorization' }),
                )
                // A sign-out or sign-in while `Core` loaded overtakes the restore before the
                // authorization's request, without erasing the sign-out mark.
                if (change.overtaken()) {
                  if (await session.signedOut()) return undefined
                  await change.check()
                }
                const authorized = await Core.runAuthorize(context, {
                  // A restore runs no passkey prompt, so a passkey-owned account restores without
                  // an access key, and its passkey signs each later request. Only the renewal of an
                  // access key that the sign-in alone named runs no skip, so the authorization
                  // refuses it before a request, and the visitor signs in again.
                  passkey: 'skip',
                  ...authorizeParameters,
                  change,
                  checked,
                  keep,
                  restore: true,
                  renew:
                    accessKey_option === undefined && merged.account !== false,
                }).catch((error: unknown) => {
                  // A refusal that only an interactive sign-in resolves leaves the visitor signed
                  // out, so the page shows its sign-in.
                  if (interactiveRefusal(error)) return undefined
                  throw error
                })
                // A renewal whose access key Tempo ID refuses leaves the visitor signed out too.
                if (!authorized || authorized instanceof RequestError)
                  return undefined
                const { upgradeAvailable: _, ...next } = authorized
                return next
              }
            }
            const fn =
              typeof reauthorize === 'function'
                ? () => session.delegate(reauthorize)
                : () =>
                    authorizeWith(false)().catch((error: unknown) => {
                      unauthorizedCalls.add(call)
                      throw error
                    })

            // A sign-out without `everywhere`, or one with it until its logout ends, stops the
            // authorization, in this instance or in another tab. A signed-out instance then holds no
            // authorization, and its status stays `signedOut`.
            const declined = await session.declined()
            if (declined) {
              await restore()
              // A logout can finish during a restore hook. Recheck before skipping the callback.
              if (
                typeof reauthorize !== 'function' ||
                (await session.declined())
              )
                return await context.session.load()
            }

            // A session that an authorization in flight sets needs no second authorization.
            await context.session.settled()
            // One authorization spans the restore, so the status shows no sign-out between the two.
            // The callbacks run inside the authorization, so a session read in them waits for none.
            return await session.authorize(async (run) => {
              if (!declined) {
                // An expired saved session leads to the authorization, so its module loads beside
                // the one that rebuilds the session's account. The authorization reports a failed
                // load.
                void session
                  .expiring()
                  .then((expired) => (expired ? loadCore() : undefined))
                  .catch(() => undefined)
                await restore((end) => session.delegate(() => runRestore(end)))
              }
              // A page that returns from Tempo ID's sign-in holds the state of its handoff, and only
              // the authorization takes that sign-in's session. So it runs over a saved session and
              // the sign-out mark, or each load of the page would start the sign-in again.
              // Only a Tempo ID with a site receives the states, as `Core.runAuthorize` reads them.
              const handoff =
                Object.keys(Login.header(context.config.url)).length > 0
              const loaded = await context.session.load()
              if (loaded) {
                if (!handoff) return loaded
                // The instance's own authorization takes the handoff's session, also for a function
                // `reauthorize`, whose refusal could not keep the saved session. A stale state, whose
                // sign-in Tempo ID no longer holds, keeps the saved session. A sign-out or another
                // sign-in that overtakes the authorization still wins, so the fallback reads the
                // current session, not the one loaded before.
                const next = await authorizeWith(true)().catch(
                  (error: unknown) => {
                    if (error instanceof SupersededError) throw error
                    return undefined
                  },
                )
                return next ?? (await context.session.load())
              }
              // The mark is read after the restore, so a sign-out during a slow hook still applies.
              if (!handoff && (await session.signedOut())) return undefined
              // A sign-out with `everywhere` leaves no mark once its logout ends.
              if (run.overtaken()) return undefined
              return await fn()
            })
          })
          return call
        }
        // Only calls with `reauthorize: true` share, since another call's own parameters or
        // function decide its authorization. An instance without a session, such as a backend's,
        // serves many users, so each of its calls authorizes on its own.
        if (parameters.reauthorize !== true || !session.actor)
          return read(parameters.reauthorize)
        // A sign-in or a sign-out can complete while the shared call runs, so its result can be
        // stale. A joining call then reads the current session, without a second authorization.
        if (restoring) {
          const shared = restoring
          const joined: typeof shared = shared.then(
            () => read(undefined),
            (error: unknown) => {
              if (error instanceof SupersededError) return read(undefined)
              if (unauthorizedCalls.has(shared)) unauthorizedCalls.add(joined)
              throw error
            },
          )
          return joined
        }
        const call = read(true)
        const shared: typeof call = call
          .catch((error: unknown) => {
            if (unauthorizedCalls.has(call)) unauthorizedCalls.add(shared)
            throw error
          })
          .finally(() => {
            restoring = undefined
          })
        restoring = shared
        return shared
      },
      refresh,
      status: {
        get: session.status.get,
        subscribe(listener: Parameters<typeof session.status.subscribe>[0]) {
          const unsubscribe = session.status.subscribe(listener)
          // A subscriber that reads no session, such as a router guard, still sees the status leave
          // `pending`, since the first subscription loads the saved session after the code that
          // subscribes, where a page's own `session.get` reads first. The load runs no restore hook,
          // such as a redirect's callback, which only `session.get` completes and reports, so an
          // instance with one loads nothing here. A failed read keeps `pending`, as `session.get`
          // does. An expired access key keeps its session in the store, and the status shows
          // `signedOut`, as at an expiry in an open page. A `session.get` with `reauthorize` then
          // renews it, and the status moves to `reauthorizing` with no `pending` between.
          if (!restores)
            queueMicrotask(() => {
              session.hydrate()
            })
          return unsubscribe
        },
      },
      subscribe: session.subscribe,
    },
    // The type returns `void` without `returnTo`, so the result is a superset of each case.
    signOut: ((parameters?: {
      everywhere?: boolean | undefined
      returnTo?: string | undefined
    }) =>
      signOut({
        everywhere: parameters?.everywhere,
        returnTo: parameters?.returnTo,
      })) as Accounts['signOut'],
    switchChain,
  }

  /** Returns the `backend` plugin's reads of a server request's session. */
  function backendOf() {
    // The `backend` plugin's actions sit on the instance under its `id`.
    const held = (instance as { backend?: Record<symbol, unknown> }).backend
    if (!held)
      throw new Error(
        'Invalid call: `session.get(request)` and `session.fetch(request, parameters)` read the sessions of the backend plugin, which `plugins` lacks. Add `backend({ store })` or `backend({ sessions })`.',
      )
    return held[BackendOperations.key] as backend.Operations
  }

  /**
   * Saves `account`, which `account.get` read on `options.chainId`, in a session that holds none,
   * such as after a sign-in through a redirect, a dialog, or a device, so a later load restores the
   * account with no request. The session's own access token authenticated the read, so the account
   * is the session user's, never the account of another user's Tempo ID cookie. The account belongs
   * to the session's access key, or without one to the instance's chain. Another context, such as a
   * tab, can have selected another chain in the store, which a later load selects, so the save
   * needs the stored selection to name the chain of the read. A failed save keeps the account in
   * the instance, and the session's next save, such as a refresh, stores it.
   */
  function keepAccount(
    account: TempoAccount.TempoAccount,
    options: { accessToken: string; chainId: number },
  ) {
    const { accessToken, chainId } = options
    const keeps = (held: Session.Any | undefined) =>
      InternalSession.machines.keepsAccount({
        accessToken,
        account,
        chainId,
        selected: chain.get(),
        session: held,
      })
    if (!keeps(session.get())) return
    void session
      .exclusive(async (hold) => {
        const [, stored] = await Promise.all([session.reload(), chain.stored()])
        // A sign-out can end the session after the reload, while the stored chain reads, so the
        // checks read the session that the instance holds now, with no await before the change.
        const latest = session.get()
        // A guest session holds its own account, which no read replaces.
        if (!latest || Session.guest(latest) || !keeps(latest)) return
        if (stored !== chainId) return
        await session
          .change({ hold, locked: true, update: true })
          .commit({ ...latest, account })
      })
      .catch(() => undefined)
  }

  /**
   * Returns whether `held` signed in with a Tempo Account: always on an instance without
   * `account: false`, else for a session that holds an account or an access key.
   */
  function withAccount(held: Session.Any) {
    return (
      config.account !== false ||
      !!held.account ||
      !!held.accessKey ||
      !!held.accessKeys?.length
    )
  }

  /**
   * Reads the account of a session that a switch left without an access key or an account on the
   * instance's chain, and sets it there, beside the sign-in. A failed read leaves the first
   * signature to read it.
   */
  function readMoved(moved: Session.Any) {
    // A third-party app reads no account, as `switchChain` describes. A session that signed in
    // without a Tempo Account reads none either, so a page's read creates none.
    if (ClientId.thirdParty(config.clientId) || !withAccount(moved)) return
    const chainId = chain.get()
    void (async () => {
      const account = await (
        await loadCore().catch((error: unknown) =>
          Api.unloaded(error, { noun: 'account read' }),
        )
      ).getAccount(context, {
        accessToken: moved.accessToken,
        chainId,
      })
      if (!account) return
      await session.exclusive(async (hold) => {
        const latest = await session.reload()
        if (
          !latest ||
          Session.guest(latest) ||
          Session.subject(latest) !== Session.subject(moved) ||
          latest.account ||
          latest.accessKey ||
          chain.get() !== chainId
        )
          return
        await session
          .change({ hold, locked: true, update: true })
          .commit({ ...latest, account })
      })
    })().catch(() => undefined)
  }

  /** Selects `parameters.chainId`, as `accounts.switchChain` does. */
  function switchChain(parameters: {
    chainId: number
    from?: number | undefined
  }) {
    const { chainId, from } = parameters
    if (!chain.serves(chainId))
      return Promise.reject(new ChainInvalidError({ chainId }))
    const run = switches.last
      .catch(() => undefined)
      .then(async () => {
        await chain.load().catch(() => undefined)
        const previous = chain.get()
        // A conditional switch runs after the earlier switches, so it never replaces their chains.
        if (from !== undefined && previous !== from) return
        // A session without an access key on the selected chain reads its account there before the
        // selection, since an account's address can differ by chain. The read sends the session's
        // access token, so it returns the session user's account, never the account of another
        // user's Tempo ID cookie. A failed read rejects, and selects nothing.
        const held = previous === chainId ? undefined : await session.load()
        // Tempo ID returns the account only for a first-party app's access token, and the page of a
        // third-party app has no CORS grant for the read, so the switch sends no read.
        const account =
          held &&
          // A local or guest session's account is the owner key's on every chain, so Tempo ID reads
          // none.
          Session.tempoId(held) &&
          !InternalSession.toChain(held, { chainId }).accessKey &&
          !ClientId.thirdParty(config.clientId) &&
          // A session that signed in without a Tempo Account holds none to read.
          withAccount(held)
            ? await (async () => {
                const token = await accessTokenFor(held)
                const Core = await loadCore().catch((error: unknown) =>
                  Api.unloaded(error, { noun: 'account read' }),
                )
                const subject = Session.subject(held)
                const read = (accessToken: string) =>
                  Core.getAccount(context, {
                    accessToken,
                    chainId,
                  })
                return await read(token).catch(async (error: unknown) => {
                  // Tempo ID refuses a live access token when the device clock lags or the user's
                  // Tempo ID session ended elsewhere. One refresh separates the two cases, as
                  // `account.get` does.
                  if (
                    !(error instanceof RequestError) ||
                    error.reason !== 'invalid_token'
                  )
                    throw error
                  const current = context.session.get()
                  const ended = await (async () => {
                    if (!current) return { cause: error }
                    if (Session.subject(current) !== subject)
                      throw new SignedOutError()
                    // A token issued for an external resource is always refused on Tempo ID's own
                    // routes, and a refreshed token keeps the same audience. Reload the store first
                    // so a Tempo ID session that another context saved for the same user can still
                    // replace it.
                    if (
                      current.accessToken &&
                      Api.grant(config, current.accessToken).resource
                    ) {
                      const latest = await context.session
                        .reload({ hooks: true })
                        .catch(() => current)
                      if (!latest) return { cause: error }
                      if (Session.subject(latest) !== subject)
                        throw new SignedOutError()
                      if (!latest.accessToken || latest.accessToken === token)
                        throw error
                      if (Api.grant(config, latest.accessToken).resource)
                        throw error
                      if (
                        latest.expiresAt === undefined ||
                        latest.expiresAt - 5_000 > Date.now()
                      )
                        return undefined
                      if (!latest.refreshToken)
                        throw new SignedOutError({ expired: true })
                    } else if (current.accessToken !== token) {
                      if (current.expiresAt === undefined) return undefined
                      if (current.expiresAt - 5_000 > Date.now())
                        return undefined
                      if (!current.refreshToken)
                        throw new SignedOutError({ expired: true })
                    } else if (!current.refreshToken) {
                      throw error
                    }
                    const refusal = await refresh().then(
                      () => undefined,
                      (refusal: unknown) => refusal,
                    )
                    if (refusal === undefined)
                      return context.session.get()
                        ? undefined
                        : { cause: error }
                    if (!endedBy(refusal)) throw refusal
                    return { cause: refusal }
                  })()
                  if (ended) throw new SignedOutError(ended)
                  const latest = context.session.get()
                  if (!latest || Session.subject(latest) !== subject)
                    throw new SignedOutError()
                  const renewed = latest.accessToken
                  if (
                    !renewed ||
                    renewed === token ||
                    Api.grant(config, renewed).resource
                  )
                    throw error
                  return await read(renewed)
                })
              })()
            : undefined
        await chain.set(chainId)
        if (previous === chainId) return
        // The kept session whose access key expired moves too, so a renewal requests its access key
        // on the selected chain.
        session.move(chainId)
        // The session moves under the lock that a refresh holds, from the latest stored copy. A
        // sign-in that commits later moves its own access key at its commit. A failed save of the
        // moved session restores the earlier selection, so the store never pairs the selected chain
        // with the earlier chain's session.
        await session
          .exclusive(async (hold) => {
            const latest = await session.reload()
            // A guest session's account is the same on every chain.
            if (!latest || Session.guest(latest)) return
            const moved = InternalSession.toChain(latest, { chainId })
            if (Session.guest(moved)) return
            // A session without access keys holds no account of another chain, also when the read
            // found none.
            const next = (() => {
              if (moved.accessKey) return moved
              if (account && Session.same(held, latest))
                return { ...moved, account }
              if (moved.account && !moved.accessKeys?.length) {
                const { account: _, ...rest } = moved
                return rest
              }
              return moved
            })()
            if (next === latest) return
            await session
              .change({ hold, locked: true, update: true })
              .commit(next)
              .catch(async (error: unknown) => {
                // A session that replaced the moved one during the save, such as a sign-in, holds
                // the selected chain, so the selection stays with it. An expired-update commit
                // moves the session to `renewing` before its failed empty write, which still rolls
                // back the selection.
                const current = session.get()
                if (!current) {
                  const renewing = session.renewing()
                  if (
                    renewing &&
                    renewing.accessToken === next.accessToken &&
                    renewing.accessKey?.keyAuthorization.keyId ===
                      next.accessKey?.keyAuthorization.keyId
                  )
                    throw error
                  return
                }
                if (
                  current.accessToken !== next.accessToken ||
                  current.accessKey?.keyAuthorization.keyId !==
                    next.accessKey?.keyAuthorization.keyId
                )
                  return
                // The commit sets the moved session before its save, so the instance takes the
                // earlier session back, beside the earlier selection.
                await session
                  .change({ hold, locked: true, update: true })
                  .commit(latest)
                  .catch(() => undefined)
                throw error
              })
            // A sign-in that committed during the switch held no account that the switch read.
            if (
              !next.accessKey &&
              !('account' in next && next.account) &&
              latest.account
            )
              readMoved(next)
          })
          .catch(async (error: unknown) => {
            await chain.set(previous).catch(() => undefined)
            // The kept expired session follows the selection that holds after the rollback, which
            // stays on the switch's chain when the rollback fails.
            session.move(chain.get())
            throw error
          })
      })
    switches.last = run
    return run
  }

  /**
   * Signs out, as `signOut` does. `options.revoked` names a refresh token that Tempo ID revoked
   * already, which the sign-out sends no revocation of.
   */
  async function signOut(
    options: {
      everywhere?: boolean | undefined
      returnTo?: string | undefined
      revoked?: string | undefined
    } = {},
  ): Promise<{ signInUrl?: string | undefined } | undefined> {
    // Tempo ID refuses the logout from any other app's origin. The check runs first, so a refused
    // call ends no session.
    if (options.everywhere && ClientId.thirdParty(config.clientId))
      throw new EverywhereNotAllowedError()
    discardPay()
    // A handoff state from before the sign-out belongs to no later sign-in, so no restore
    // authorizes it over the signed-out mark.
    // `Login.read` returns no cookie where the context has no cookie access, such as a sandboxed frame.
    for (const { name } of BackendCookie.logins(Login.read()))
      document.cookie = `${name}=; Path=/; Max-Age=0; Secure; SameSite=Lax`
    // The hooks start before the session's sign-out, which starts at once, so a sign-in that starts
    // after this call meets both. The sign-out's own rejection wins over a hook's.
    signOuts.start()
    try {
      const before = (async () => {
        for (const plugin of plugins) plugin.hooks?.signOutStart?.(context)
        for (const plugin of plugins)
          await plugin.hooks?.beforeSignOut?.(context)
      })()
      before.catch(() => undefined)
      // The hooks settle before `signOut` settles, also when the session's sign-out rejects. A call
      // that joins a sign-out in progress receives the sign-in page of its logout.
      // The function catches a synchronous throw too, so the hooks settle before it rejects.
      const signInUrl = await (async () => session.signOut(options))().catch(
        async (error: unknown) => {
          await before.catch(() => undefined)
          throw error
        },
      )
      await before
      for (const plugin of plugins) await plugin.hooks?.afterSignOut?.(context)
      // Without `returnTo`, the call resolves `undefined`, as its type states. An empty one names no
      // page, and resolves an object without `signInUrl`.
      if (options.returnTo === undefined) return undefined
      return signInUrl ? { signInUrl } : {}
    } finally {
      signOuts.finish()
    }
  }

  // `pay.preload` loads the frame that the next `pay` of the payment takes.
  Object.assign(instance.pay as object, {
    async preload(parameters: AccountActions.pay_preload.Options) {
      const preloaded = {
        pay: (options: Pick<AccountActions.pay.Parameters, 'signal'> = {}) =>
          (
            instance.pay as (
              parameters: AccountActions.pay.Parameters,
            ) => Promise<unknown>
          )({
            ...parameters,
            ...options,
          }),
      }
      payPreloadGeneration += 1
      const generation = payPreloadGeneration
      // A page reads the stored session with the instance, so a preload at the page's start waits
      // for that read, and sends no request. The read loads the stored chain too. A session whose
      // access key expired stays for the restore's renewal. The read runs no restore hook, such as a
      // redirect's callback, which only `session.get` completes and reports, so an instance with one
      // reads nothing here and keeps the status `pending`, as `session.status.subscribe` does.
      if (
        parameters.account === undefined &&
        !restores &&
        !context.session.get()
      )
        await session.load({ expired: 'keep' }).catch(() => undefined)
      else if (
        typeof document !== 'undefined' &&
        parameters.account !== undefined &&
        parameters.chainId === undefined
      )
        await chain.load().catch(() => undefined)
      // A sign-out, a `pay`, or a later preload during the read ended this call's payment, or
      // loaded the frame of its own.
      if (payPreloadGeneration !== generation) return preloaded
      // The session's account, or its access key on the payment's chain, names the account without a
      // read, as `pay` names it.
      const chainId = parameters.chainId ?? chain.get()
      const held = context.session.get()
      const account =
        parameters.account ??
        (chainId === chain.get()
          ? (held?.account?.address ??
            [held?.accessKey, ...(held?.accessKeys ?? [])].find(
              (entry) => entry && Number(entry.chainId) === chainId,
            )?.account)
          : undefined)
      if (!account) return preloaded
      const AccountActions = await loadAccountActions().catch(() => undefined)
      if (!AccountActions || payPreloadGeneration !== generation)
        return preloaded
      await AccountActions.pay_preload(config, {
        ...parameters,
        account,
        chainId,
      })
      return preloaded
    },
  })

  for (const plugin of plugins) {
    if (!plugin.extend) continue
    const members = plugin.extend(instance as Accounts, context) as Record<
      string,
      unknown
    >
    // Every own member is copied below, a non-enumerable or symbol one too, so each is checked.
    for (const name of Reflect.ownKeys(members))
      if (name in instance)
        throw new Error(
          `Invalid plugin member: ${String(name)} is a member of the instance already. Give the member of the ${plugin.id} plugin another name.`,
        )
    // A member can be a getter that reads the instance at each use, such as `viem`'s actions.
    Object.defineProperties(instance, Object.getOwnPropertyDescriptors(members))
  }

  return instance as Accounts<Plugin.Flatten<plugins>, guest>
}

export declare namespace create {
  type Options<
    plugins extends readonly Plugin.Option[] = readonly Plugin.Option[],
  > = Omit<from.Options, 'account' | 'par' | 'store'> &
    Account & {
      /**
       * The IDs of the chains that `switchChain` may select, and that a stored selection may restore.
       * Defaults to Tempo's built-in chains: mainnet, testnet, devnet, and a local node. The
       * configured `chain` is always one of them. The wagmi connector passes its config's chains.
       */
      chains?: readonly number[] | undefined
      /**
       * The connections of a registered resource's API, for `connections.connect`: its `resource`,
       * the apps whose tokens it accepts, and the `store` that holds each connection's API access
       * key, or the `adapter` that reaches it. Only the API's server sets it, with `clientSecret` or
       * `clientAssertion` of the OAuth app that the resource's access key policy names. With
       * `metadata`, Tempo ID discovers the API from the metadata that `handler` serves, the client ID
       * is the handler's `/client.json` on the resource's origin, and the instance signs its
       * client assertions with `metadata.privateKey`. `create` then throws for `clientAssertion`,
       * `clientId`, `clientSecret`, or a resource with a query or a fragment. The instance
       * loads the connections' code at the first call, so a page's bundle holds none of it. Defaults
       * to none. Absent, `accounts.connections` throws `Accounts.ConnectionsRequiredError`.
       */
      connections?: Connections.Options | undefined
      /** The options of `accounts.handler`, the instance's server routes. Defaults to `{}`. */
      handler?:
        | {
            /**
             * The path that the routes sit under, such as `/accounts`, for an app that mounts the
             * handler under another prefix. Defaults to `/api`. `''` serves the routes at the root.
             * With `connections.metadata`, the default client ID sits under it, so a new path makes a
             * new app, which holds none of the earlier app's connections.
             */
            basePath?: string | undefined
            /**
             * Whether the handler serves the `relay` plugin's route at `/relay`. The relay accepts each
             * signed-in user of the app, and spends the fee payer's balance, so it is off unless set.
             * Requires the `relay` plugin in `plugins`. Defaults to `false`.
             */
            relay?: boolean | undefined
          }
        | undefined
      /**
       * The session hint, a cookie that a page reads synchronously at startup, so it loads the
       * instance only for a returning visitor. `Hint.has` of `accounts/hint` reads it. A session in
       * IndexedDB has no synchronous read. In a browser, the instance sets the cookie for 30 days at
       * each sign-in or restore, and removes it at each sign-out, and when it reads no saved session.
       * `redirect.signIn` without `open`, and `redirect.login` on a page, set a second cookie as they
       * leave, whose name adds `_pending.` and an ID of the tab, and which `Hint.has` reads too. The page that Tempo ID
       * returns to then loads the instance, and its `session.get` completes `redirect.signIn`. A return
       * from `redirect.login` holds no code, so only `session.get({ reauthorize: true })` completes it.
       * The return removes that cookie, and it lasts an hour at most.
       * An access key that expires in an open page keeps it, since the store keeps the session for a
       * next load that renews it, such as `session.get` with `reauthorize` or `useSession`. A next
       * load without a renewal empties the session and removes the cookie. The cookie holds only `1`, on the path `/`, and no token.
       * `cookie: true` names it `tempo_session`. Defaults to no hint.
       */
      hint?:
        | {
            /** The cookie's name, or `true` for `tempo_session`. */
            cookie: string | true
          }
        | undefined
      /**
       * The plugins, each of which adds a namespace with its `id`. An entry can be a list, such as a
       * preset that combines plugins, or a falsy value, which adds nothing. Defaults to none. The
       * root entry's `Accounts.create` adds the `dialog`, `funding`, and `mpp` plugins that it lacks.
       * The built-in plugins come from `accounts/plugins`, and `Plugin.from` defines another. Each
       * plugin's `setup` runs once, in the order of `plugins`.
       *
       * - `backend`, as `accounts.backend`: a backend's sessions, one for each user.
       * - `device`, as `accounts.device`: the device grant, such as in a CLI.
       * - `dialog`, as `accounts.dialog`: Tempo ID's sign-in in a dialog or popup.
       * - `email`, as `accounts.email`: an emailed code in the app's own UI.
       * - `funding`, as `accounts.funding`: Tempo ID's deposit page.
       * - `mpp`, from `accounts/mpp`, as `accounts.fetch` and `accounts.mpp`: the payments of MPP
       *   endpoints.
       * - `passkey`, as `accounts.passkey`: a passkey in the app's own UI.
       * - `redirect`, as `accounts.redirect`: a redirect to Tempo ID's pages.
       * - `viem`, as `accounts.viem`: a Viem client with the session's access key.
       */
      plugins?: plugins | undefined
      /**
       * The store of `Accounts.from`, with its defaults: IndexedDB in a browser, and the file of
       * `Store.file()` for a `cli:` client ID elsewhere. `false` refuses that file, so the instance
       * holds no session and writes nothing, as a backend's. Pass it in a service that signs in many
       * users with a `cli:` client ID, such as a bot, so that each sign-in only returns its session.
       * In a browser, `false` keeps IndexedDB, which a page's sign-in needs.
       */
      store?: Store | false | undefined
    }

  /**
   * What each sign-in returns beside the user: a Tempo Account, and an access key for it. An
   * instance with `account: false` takes no `accessKey`, else the type refuses it and `create`
   * throws a `TypeError`.
   */
  type Account =
    | {
        /**
         * The access key of each sign-in that names none: what it may do, a function that the
         * instance calls at each sign-in to return it, or `false` for no access key. A duration
         * expiry, such as `'7d'`, counts from the sign-in. Without an expiry, the access key
         * expires a day after the sign-in, as one of a sign-in's own `accessKey` does. Defaults to
         * an access key that may transfer up to 5 OUSD, and expires a day after the sign-in. The
         * default applies to no sign-in with a challenge, whose signature stays an EIP-191
         * signature, and to no page whose `store` has `json`, which cannot keep the access key. It
         * also applies to no sign-in of a backend without a page: `email.signIn` with client
         * authentication, and `backend.exchange`. Only a page signs an access key.
         */
        accessKey?:
          | Permissions
          | false
          | (() => Permissions | undefined)
          | undefined
        /** Absent, each sign-in returns the user's Tempo Account. See `Config.account`. */
        account?: undefined
      }
    | {
        /** Never an option, since the instance's sign-ins hold no Tempo Account. */
        accessKey?: undefined
        /** Signs users in without a Tempo Account and without an access key. See `Config.account`. */
        account: false
      }
}

/**
 * The namespaces of an instance's plugins, whose sign-ins return a guest session only with
 * `guest`. Without it, `device.signIn` and `redirect.signIn` return no guest session. With it,
 * `dialog.signIn` takes an overload that returns one, before its own.
 */
export type GuestNamespaces<namespaces, guest extends Config['guest']> = {
  [id in keyof namespaces]: id extends 'device' | 'redirect'
    ? true extends guest
      ? namespaces[id]
      : {
          [name in keyof namespaces[id]]: name extends 'signIn'
            ? WithoutGuest<namespaces[id][name]>
            : namespaces[id][name]
        }
    : id extends 'dialog'
      ? true extends guest
        ? {
            [name in keyof namespaces[id]]: name extends 'signIn'
              ? WithGuest<namespaces[id][name]> & namespaces[id][name]
              : namespaces[id][name]
          }
        : namespaces[id]
      : namespaces[id]
}

/** `fn`, whose result holds no guest session. */
type WithoutGuest<fn> = fn extends (
  ...parameters: infer parameters
) => Promise<infer result>
  ? (
      ...parameters: parameters
    ) => Promise<Exclude<result, Session.GuestSession>>
  : fn

/**
 * The overload of a page's sign-in `fn` that also returns a guest session, with the members that
 * `fn`'s session adds, such as `auth`. A sign-in through a backend returns none, so it takes no
 * such overload.
 */
type WithGuest<fn> = fn extends (
  ...parameters: infer parameters
) => Promise<infer result>
  ? result extends Session.Session
    ? (
        ...parameters: parameters
      ) => Promise<
        result | (Session.GuestSession & Omit<result, keyof Session.Session>)
      >
    : unknown
  : unknown

/**
 * The members that `plugins` add to the instance, with `useSession` of the `react` plugin typed by
 * the instance's session: `Session.Any` with the `local` plugin, else `Session.Session`, and
 * `Session.GuestSession` with `guest`.
 */
export type Members<
  plugins extends readonly Plugin.Plugin[],
  guest extends Config['guest'] = undefined,
> =
  Plugin.Members<plugins> extends { useSession(): unknown }
    ? Omit<Plugin.Members<plugins>, 'useSession'> & {
        useSession(): React.useSession.ReturnType<Session.Of<plugins, guest>>
      }
    : Plugin.Members<plugins>

/**
 * The sign-in to the app that `pay` of an instance of `plugins` returns with the `siwe` plugin on a
 * page: the verify route's result as `auth`, or the reason that the sign-in failed after the transfer
 * as `authError`. Both are absent for a payment that signed no one in.
 */
export type PayAuth<plugins extends readonly Plugin.Plugin[]> =
  'siwe' extends plugins[number]['id']
    ? {
        /** The verify route's JSON object, such as `{ token }`. */
        auth?: Plugin.Challenge.Result | undefined
        /**
         * Why the sign-in failed after the transfer landed, such as the verify route's refusal as
         * `Accounts.RequestError`. Sign the user in again, such as with `dialog.signIn`.
         */
        authError?: unknown
      }
    : unknown

/**
 * `session.fetch` of an instance of `plugins`: the page's, and, with the `backend` plugin, the send
 * with the session of a server request.
 */
export type SessionFetch<plugins extends readonly Plugin.Plugin[]> =
  ('backend' extends plugins[number]['id']
    ? (
        request: Request,
        parameters: Actions.fetch.Parameters,
      ) => Promise<Response | undefined>
    : unknown) &
    ((parameters: Actions.fetch.Parameters) => Promise<Response>)

/** `handler` of an instance: its server routes, and `authenticate` of the `backend` plugin. */
export type AccountsHandler = Handler.Handler & {
  /**
   * Returns the session of a server request's cookie, or else signs the browser in through
   * Tempo ID, before the page renders. Call it on each page request, as middleware does.
   *
   * With `mode: 'required'`, the default, a navigation without a session receives a 302 to
   * Tempo ID's authorization endpoint. Its only I/O is the store write of the pending sign-in, with
   * no pushed request.
   * A browser that holds a Tempo ID session of a first-party app returns at once with a
   * code, through `GET /auth/callback`, and shows no Tempo ID page. Any other browser signs
   * in on Tempo ID's page. Any other request without a session receives a 401
   * `login_required`, never a redirect. A page that a refused sign-in returned to, with
   * `error`, receives a 401 page with a link to sign in again, for 5 minutes, so the browser
   * never loops and the page never renders without a session. An `error` that no refused
   * sign-in set, such as one in a typed URL, still receives the redirect, unless the browser
   * sends no cookie and so cannot finish a sign-in. A request
   * with an `Authorization` header, and a request to the handler's own routes, return
   * `signedOut`, so the route itself reads the session.
   *
   * With `mode: 'silent'`, a navigation without a session goes to Tempo ID with
   * `prompt=none` only if a hint cookie of Tempo ID shows a likely session. A browser without
   * a Tempo ID session returns to the page signed out, with no `error`, and is checked again
   * after an hour. Any other request returns `signedOut`.
   *
   * With `sessionGrant: true`, before either redirect, a navigation that carries Tempo ID's session grant
   * (`__Secure-tempo-id-grant`) signs in on the same request. Tempo ID sets it on its parent
   * domain, such as `tempo.xyz`, so only a first-party app's server there with backend sign-in
   * receives it. The result is `session`, with `headers` that set the app's session cookie. The
   * page renders signed in, with no redirect. A refused exchange falls back to the redirect.
   *
   * After `POST /auth/logout`, the browser keeps its Tempo ID session. Until the next
   * sign-in, `required` sends `prompt=login`, and `silent` returns `signedOut`.
   *
   * The sign-in requests no access key by default, since an access key opens the approval
   * page. Without an access key, the redirect is not pushed, which saves a round. With one,
   * it follows the instance's `par`. An app that requires pushed requests passes `par: true`.
   *
   * @throws {Error} Without the `backend` plugin.
   *
   * @example
   * ```ts
   * app.use('*', async (c, next) => {
   *   const result = await accounts.handler.authenticate(c.req.raw, {
   *     sessionGrant: true,
   *   })
   *   if (result.type === 'response') return result.response
   *   if (result.type === 'session') c.set('session', result.session)
   *   await next()
   *   // A session that the session grant signed in sets the app's cookie.
   *   if (result.type === 'session' && result.headers)
   *     for (const [name, value] of result.headers)
   *       c.res.headers.append(name, value)
   * })
   * ```
   */
  authenticate: (
    request: Request,
    options?: BackendHandler.authenticate.Options,
  ) => Promise<BackendHandler.authenticate.ReturnType>
}

/**
 * `session.get` of an instance of `plugins`: the page's, and, with the `backend` plugin, the read
 * of a server request's session.
 */
export type SessionGet<
  plugins extends readonly Plugin.Plugin[],
  guest extends Config['guest'] = undefined,
> = ('backend' extends plugins[number]['id']
  ? (request: Request) => Promise<backend.Session | undefined>
  : unknown) &
  ((
    parameters?: Core.getSession.Parameters,
  ) => Promise<Session.Of<plugins, guest> | undefined>)

/** Where Tempo ID runs unless `create` receives a `url`. */
const defaultUrl = 'https://id.tempo.xyz'

/** The members of every instance, which no plugin's `id` may take. */
const reserved = new Set([
  'account',
  'authorize',
  'chain',
  'config',
  'connection',
  'connections',
  'guest',
  'handler',
  'pay',
  'session',
  'signOut',
  'switchChain',
])

/**
 * The origin and path of a `session.fetch` URL, which key the access tokens that each API refused.
 * A relative or malformed URL resolves against the page. Outside a page, such a URL keys as empty, as
 * its request throws before it reaches an API.
 */
function apiOf(url: string | URL): string {
  // One origin can serve APIs of several audiences on its paths, so the path keys them apart.
  const key = (parsed: URL) => `${parsed.origin}${parsed.pathname}`
  // As the fetch action reads it, a URL with a scheme parses alone, so a URL such as
  // `https:api.example.com` names its own host, not the page's. As the URL parser does, the check
  // drops every tab and newline, and skips leading C0 controls and spaces.
  const text = String(url).replace(/[\t\n\r]/g, '')
  let index = 0
  while (text.charCodeAt(index) <= 0x20) index++
  try {
    if (/^[a-z][a-z\d+.-]*:/i.test(text.slice(index))) return key(new URL(url))
  } catch {
    // A malformed URL with a scheme resolves against the page, as the fetch action resolves it.
  }
  try {
    return key(new URL(url, Fetch.baseUrl()))
  } catch {
    return ''
  }
}

/**
 * Returns whether `response` came from the API of `key`, and not from a redirect to another URL.
 * React Native's fetch never sets `redirected`, so the URL of the response, when it has one, names
 * the API too.
 */
function reached(response: Response, key: string): boolean {
  if (response.redirected) return false
  return !response.url || apiOf(response.url) === key
}

/**
 * Returns `url` resolved as the fetch action resolves it: a URL with a scheme alone, and a relative
 * URL against the document's base URL. Outside a page, or when it does not resolve, returns `url`
 * for the fetch action to read.
 */
function pinned(url: string | URL): string | URL {
  const text = String(url).replace(/[\t\n\r]/g, '')
  let index = 0
  while (text.charCodeAt(index) <= 0x20) index++
  try {
    if (/^[a-z][a-z\d+.-]*:/i.test(text.slice(index))) return new URL(url).href
  } catch {
    // A malformed URL with a scheme resolves against the page, as the fetch action resolves it.
  }
  try {
    const base = Fetch.baseUrl()
    return base === undefined ? url : new URL(url, base).href
  } catch {
    return url
  }
}

/**
 * Returns the error of an aborted `signal`: its `reason`, or an `AbortError`. React Native's
 * `AbortSignal` holds no `reason`, and its `fetch` rejects an abort with an `AbortError` too.
 */
function aborted(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason
  const error = new Error('The operation was aborted.')
  error.name = 'AbortError'
  return error
}

/**
 * Returns whether `error` is a refusal that only an interactive sign-in resolves, such as a
 * passkey's. A `webauthn_required` with a cause is a ceremony that ran on the page and failed, such
 * as a dismissed prompt, so it is not one. Tempo ID's own `webauthn_required`, sent before any
 * ceremony, has no cause.
 */
function interactiveRefusal(error: unknown) {
  // A session or an instance with `resource` authorizes only on a page, so its refusal leaves the
  // visitor signed out too.
  if (
    error instanceof RequestError &&
    error.code === 'interaction_required' &&
    error.field === 'resource'
  )
    return true
  return (
    error instanceof RequestError &&
    interactive.has(error.reason!) &&
    !(error.reason === 'webauthn_required' && error.cause !== undefined)
  )
}

/** The reasons of a refusal that only an interactive sign-in resolves, which `session.get` returns as no session. */
const interactive = new Set<RequestError.Reason>([
  // `rejected` also covers an app's registration or scope, which no sign-in resolves, so it throws.
  // A renewal refused for an organization that the user left leaves them signed out, so the page
  // shows its sign-in.
  'organization_membership_required',
  'sso_required',
  'upgrade_required',
  'webauthn_required',
])
