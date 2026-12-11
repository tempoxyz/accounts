/**
 * Tempo ID's actions outside a sign-in flow, each of which takes an instance from `Accounts.create`:
 * `authorize`, `fetch`, `refresh`, and `signOut`. `accounts/internal` exports them under `Actions`,
 * beside the actions of each flow.
 * @module
 */
import type { Authentication } from 'ox/webauthn'
import { type Config, RequestError } from '../Accounts.js'
import type { Authorization } from './Authorization.js'
import * as AccessKey from './AccessKey.js'
import * as Api from './Api.js'
import * as ApiAccount from './ApiAccount.js'
import * as ClientId from './ClientId.js'
import * as Headless from './Headless.js'
import * as Login from './Login.js'
import * as Presence from './Presence.js'
import { permissions, request } from './Request.js'
import type { ChainId, HasAccessKey, WithAccount } from '../Permissions.js'
import type * as TempoAccount from './TempoAccount.js'
import type { Tokens } from './Tokens.js'
import * as User from './User.js'

/**
 * Authorizes a first-party app for a user already signed in to Tempo ID, from a page on a redirect
 * URI's origin. Returns `undefined` without a session. The access key must fit the headless ceiling.
 * An access key with empty limits or scopes, a passed expiry, a negative limit, or a malformed
 * `publicKey` throws before any request, also without a session.
 *
 * With an access key, a user without a Tempo Account in the app's realms receives a first one in the app's
 * first realm. Another app, or a user whose first realm creates no account, receives `rejected`. A
 * third-party client ID, such as an origin, receives `rejected` before any authorization request.
 * With `passkey`, a passkey that owns the account signs the access key on the page, so call it from a
 * click. Without it, or when the passkey's relying party does not cover the page, the account
 * throws `webauthn_required`, so authorize through `Actions.redirect.start`. With `passkey`, a
 * wallet.tempo passkey's account that waits for its upgrade signs the access key as the passkey's own
 * account, and `upgradeAvailable` is `true`. `Actions.account.upgrade` with the access key then upgrades
 * it. Without `passkey`, such an account throws `upgrade_required`.
 *
 * @example
 * ```ts
 * const result = await Actions.authorize(auth)
 * if (!result) showSignIn()
 * ```
 */
export async function authorize<
  const accessKey extends WithAccount | undefined = undefined,
  const passkey extends authorize.Passkey | undefined = undefined,
>(
  auth: Config,
  options: authorize.Options<accessKey, passkey> = {},
): Promise<
  authorize.ReturnType<
    ChainId<accessKey>,
    passkey extends 'skip' ? boolean : HasAccessKey<accessKey>
  >
> {
  const { accessKey } = options
  // Tempo ID refuses a headless authorization of a third-party app, whose page also has no CORS
  // grant for the browser's session, so the request could only fail.
  if (ClientId.thirdParty(auth.clientId))
    throw new RequestError({
      code: 'invalid_request',
      message: ClientId.refusal(auth.clientId),
      reason: 'rejected',
      status: 400,
    })
  // An access key that Tempo ID would refuse throws before the session check, so a visitor without
  // a session receives the refusal too, and no request goes out. Only the generation of a new access
  // key waits for the check.
  if (accessKey) {
    permissions(auth, { accessKey })
    AccessKey.own(accessKey)
  }
  // A page under Tempo ID's account hint domain reads in Tempo ID's hint cookies whether the browser
  // holds a session. Without one, the call sends no request. With one, the authorization is the only
  // request. Elsewhere, the call checks the session first.
  const presence =
    options.check === undefined
      ? Presence.read(auth, { hint: options.hint })
      : undefined
  if (presence === 'absent') return undefined
  const check = options.check ?? presence !== 'present'
  // A request without a response, such as offline, throws `server_error` with status 0, so the
  // app tells it from a refusal and retries.
  const answered = Api.answered(auth, {
    message:
      'The authorization received no response. Check the connection, then authorize again.',
  })
  // Checking the session first avoids a failed request for a visitor without one. The access key
  // generates during the check, so a signed-in user waits for no generation after it. Without the
  // check, the authorization's own `session_required` refusal returns no session.
  const [session, generated] = await Promise.all([
    (async () => {
      // A page with handoff states sends the authorization alone, which takes a pending session and
      // names its wallet step. A check would take the session and lose the step.
      if (!check || Object.keys(Login.header(auth.url)).length > 0)
        return { user: true }
      // React Native's `AbortSignal` has no `timeout`, so a timer aborts the controller. The timer
      // covers the response's body too. A check that it aborts throws as one without a response.
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), Api.sessionTimeout)
      try {
        return await Api.json<{ user: unknown }>(
          await answered.fetch!(new URL('/v1/auth/session', auth.url), {
            credentials: 'include',
            // A redirect would send the session cookie's request to another origin.
            redirect: 'manual',
            signal: controller.signal,
          }),
        )
      } finally {
        clearTimeout(timer)
      }
    })(),
    accessKey
      ? AccessKey.resolve(accessKey).then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        )
      : undefined,
  ])
  // A visitor without a session needs no access key, so after the check a failed generation fails
  // only a sign-in. Without the check, a failed generation throws before any request.
  if (!session.user) return undefined
  if (generated && 'error' in generated) throw generated.error
  const resolved = generated?.value
  const json = request(auth, {
    accessKey: resolved &&
      accessKey && { ...accessKey, account: resolved.signer },
    account: options.account,
    challenge: options.challenge,
    organization: options.organization,
  })
  // The access key's lifetime counts from the request, so a renewal after a slow response requests
  // the same lifetime again.
  const lifetime = Headless.lifetime(json)
  const skipping =
    !!resolved && options.passkey === 'skip' && options.challenge === undefined
  // The chain of the request's access key, read before the request, since the app can switch chains
  // during it.
  const chainId = accessKey?.chainId ?? auth.chainId
  // With `passkey`, a passkey that owns the account signs the access key on the page. Tempo ID
  // issues the tokens during the request that returns them, so their lifetime counts from its start.
  // The states that the authorization sends, read at the same moment as its header.
  const sent = typeof document === 'undefined' ? [] : Login.states(Login.read())
  const { response, sentAt } = await Headless.post(answered, {
    getFn: options.getFn,
    json: {
      ...json,
      // Without an access key, the chain names where the response lists the user's accounts. An
      // instance with `account: false` reads none, so the request asks for none.
      ...(resolved || auth.account === false ? {} : { chain_id: auth.chainId }),
      // Tempo ID drops an access key that only a passkey signs, and answers without it, so the
      // page sends no second request.
      ...(skipping ? { skip_passkey: true as const } : {}),
    },
    passkey: options.passkey === true,
  })
  // The browser holds a live session now, so the page's handoff states go.
  if (response.ok && typeof document !== 'undefined')
    Login.forget(response.url || auth.url, { sent })
  // A session that the authorization took from a handoff's finish can continue on Tempo ID first,
  // such as at a new user's wallet step. The page leaves, so the call never settles.
  // Only a page of Tempo ID's own origin continues it.
  const next = (() => {
    const value = response.headers.get(Login.continueHeader)
    if (!value || typeof location === 'undefined') return undefined
    try {
      // The issuer that answered, since the app can change `auth.url` during the request.
      const issuer = new URL(response.url || auth.url)
      const url = new URL(value, issuer)
      return url.protocol === 'https:' && url.origin === issuer.origin
        ? url.href
        : undefined
    } catch {
      return undefined
    }
  })()
  if (next) {
    location.replace(next)
    return await new Promise<never>(() => {})
  }
  // Without the check, `session_required` means no session. With it, the session can end between
  // the two requests. Any other 401 throws its reason.
  if (response.status === 401) {
    const refused = (await response
      .clone()
      .json()
      .catch(() => ({}))) as Partial<Api.ErrorBody>
    if (refused.reason === 'session_required') return undefined
  }
  const body = await Api.json<Api.Headless>(response)
  const [first] = body.tempo ?? []
  // Only a response to `skip_passkey` can hold no key authorization. Any other response without one
  // fails the access key's validation.
  const keyed = !!resolved && (!!body.key_authorization || !skipping)
  // A refused response's refresh token is revoked, since no session holds it.
  const authorization = await Headless.revoking(auth, {
    body,
    fn: () => {
      const authorization =
        keyed && resolved
          ? ApiAccount.authorization(body, {
              ...resolved,
              challenged: options.challenge !== undefined,
              sentAt,
            })
          : Api.withoutAccessKey(body, {
              challenged: options.challenge !== undefined,
              sentAt,
            })
      // A Tempo ID that ignores `organization` issues tokens of no organization.
      User.assertOrganization(authorization.user, options.organization)
      return authorization
    },
  })
  const result: Headless.Result & {
    account?: TempoAccount.TempoAccount | undefined
  } = {
    ...Headless.withLifetime(authorization, { lifetime }),
    // The response lists the authorization's account first, so the app reads no
    // `GET /v1/account`. An account that the client cannot rebuild stays absent, so the session
    // holds the access key alone. Without an access key, a listed response with no account names
    // `account` as `undefined`, so the caller reads no account either.
    ...(() => {
      // A challenge names the chain that signs it, so Tempo ID lists the accounts also for an
      // instance with `account: false`, which reads none.
      if (!keyed && auth.account === false) return {}
      // A dropped access key leaves the account on the access key's chain, which the instance's
      // session holds only on the instance's chain.
      if (skipping && !keyed && chainId !== auth.chainId) return {}
      if (!first) return keyed || !body.tempo ? {} : { account: undefined }
      try {
        return {
          account: ApiAccount.tempoAccount(first, {
            getFn: options.getFn as ApiAccount.tempoAccount.Options['getFn'],
          }),
        }
      } catch {
        return {}
      }
    })(),
    upgradeAvailable: body.upgrade_available === true,
  }
  // `accessKey` and `passkey` decide both the type and the runtime value of the result.
  return result as authorize.ReturnType<
    ChainId<accessKey>,
    passkey extends 'skip' ? boolean : HasAccessKey<accessKey>
  >
}

export declare namespace authorize {
  /** How a passkey that owns the account treats the access key. See `Options.passkey`. */
  type Passkey = boolean | 'skip'

  type Options<
    accessKey extends WithAccount | undefined = WithAccount | undefined,
    passkey extends Passkey | undefined = Passkey | undefined,
  > = {
    /**
     * The access key to request: what it may do, and the app's own access key as `account`, which
     * defaults to a new access key. Without it, the call authorizes no access key. Within the
     * headless ceiling, unless the app holds `tempo-id:sign`.
     */
    accessKey?: accessKey
    /**
     * The Tempo Account the access key acts for, in place of `accessKey.account`'s `access`, such as
     * one from `Actions.account.get`. It becomes the app's account for later requests that name none.
     */
    account?: `0x${string}` | undefined
    /**
     * A message, which `challengeSignature` signs as `address`. Without an access key, the
     * signature is over its EIP-191 hash, as `personal_sign` signs it. With one, the key
     * authorization's `witness` binds that hash, and the signature is the key authorization's.
     * A sign-in on the app's page needs the `tempo-id:sign` scope.
     */
    challenge?: string | undefined
    /**
     * Whether the call reads `GET /v1/auth/session` before the authorization, so a visitor without
     * a Tempo ID session receives no refusal. With `false`, the authorization is the only request,
     * and Tempo ID's `session_required` refusal returns `undefined`. Use `false` where the user
     * most likely holds the session, such as at the renewal of an expired access key. Defaults to
     * `true`, except on a page that reads Tempo ID's hint cookies (see `hint`).
     */
    check?: boolean | undefined
    /** Runs the ceremony of the passkey that owns the account. Defaults to `navigator.credentials.get`. */
    getFn?: Authentication.sign.Options['getFn'] | undefined
    /**
     * Whether a call without `check` reads Tempo ID's hint cookies, `tempo-id-signed-in` and
     * `tempo-id-account`, in place of the check. Tempo ID sets them on its account hint domain, such
     * as `tempo.xyz`, while the browser holds a session. A page on `https:` under that domain then
     * sends the authorization alone with a hint cookie, and returns `undefined` with no request
     * without one. A page outside that domain checks the session as before. Defaults to `true` for Tempo's Tempo ID at `id.tempo.xyz`,
     * and `false` for another, whose parent domain can be a public suffix that takes no cookie.
     */
    hint?: boolean | undefined
    /**
     * The organization ID, `org_` and 24 base62 characters, whose member signs in. The ID token and
     * the access token then name it as `org_id`, with the user's role as `org_role`. Needs the
     * `openid` scope. A user who is not a member fails with `organization_membership_required`.
     * Absent, the request names no organization.
     */
    organization?: string | undefined
    /**
     * Whether a passkey that owns the account signs the access key or the challenge on the page, with
     * `getFn` or `navigator.credentials.get`. The ceremony prompts the user, so the call needs a click.
     * With `'skip'`, a call with an access key and without a challenge authorizes without the access
     * key where only a passkey can sign it, in place of `webauthn_required`, in the same request.
     * The result then holds no access key. A call that names only the access key's type argument
     * passes a boolean. Defaults to `false`.
     */
    passkey?: passkey | (passkey extends undefined ? boolean : never)
  }

  /**
   * The authorization, without its access key for a call without `accessKey`, and whether its account
   * can upgrade. `undefined` without a session.
   */
  type ReturnType<
    chainId extends number = number,
    hasAccessKey extends boolean = false,
  > =
    | ((hasAccessKey extends false
        ? Omit<Authorization<chainId>, 'accessKey' | 'signer'>
        : Authorization<chainId>) & {
        /**
         * The user's Tempo Account that the authorization acts for, as Tempo ID lists it on the
         * access key's chain, else on the instance's chain. Absent where Tempo ID lists no accounts,
         * and without an access key on an instance with `account: false`, which reads none.
         * Without an access key, `undefined` for a user whom Tempo ID lists with no account.
         */
        account?: TempoAccount.TempoAccount | undefined
        /**
         * Whether the access key's account is a wallet.tempo passkey's that waits for its upgrade on the
         * access key's chain. `Actions.account.upgrade` with the access key upgrades it, and keeps the access key.
         */
        upgradeAvailable: boolean
      })
    | undefined
}

/**
 * Sends a request with an access token, such as to the app's API. A DPoP token goes with the `DPoP`
 * scheme and a new proof of the instance's `dpop` key for the request's method and URL. Any other
 * token goes as a Bearer token. Calls the instance's `fetch`. Throws `invalid_dpop_proof`, and
 * sends no request, for a DPoP token that the instance's key does not bind, or without a key.
 * A redirect to another origin drops the access token, also in a runtime whose `fetch` keeps it.
 *
 * Outside a page, a redirect to the same origin sends a new proof for the next request's method and
 * URL. In a page, the browser follows the redirect with the first proof.
 *
 * If the API refuses a DPoP proof with status 401, `use_dpop_nonce`, and a `DPoP-Nonce` header
 * (RFC 9449 §9), the call sends the request once more with a proof of that nonce. A stream body
 * reads once, so the call returns the refusal. With `nonces`, the next call to the API sends the
 * nonce in its first proof, so it needs no second request. A cross-origin API must list `DPoP-Nonce` and
 * `WWW-Authenticate` in `Access-Control-Expose-Headers`.
 *
 * @example
 * ```ts
 * const response = await Actions.fetch(auth, {
 *   accessToken: tokens.accessToken,
 *   url: 'https://api.example.com/me',
 * })
 * ```
 */
export async function fetch(
  auth: Config,
  options: fetch.Options,
): Promise<Response> {
  const { accessToken, init = {}, nonces } = options
  // A relative URL resolves against the page, as `fetch` resolves it, so the proof names the URL
  // that the request reaches. Only a relative URL reads `location`, whose getter throws in Deno
  // without `--location`.
  const url = (() => {
    // Outside a page, such as in React Native or Node, no URL resolves a relative one. The check
    // reads the scheme before `location` and before any parse, since React Native's own `URL`
    // accepts a relative URL. As the URL parser does, it drops every tab and newline, and skips
    // leading C0 controls and spaces.
    const text = String(options.url).replace(/[\t\n\r]/g, '')
    let index = 0
    while (text.charCodeAt(index) <= 0x20) index++
    if (!/^[a-z][a-z\d+.-]*:/i.test(text.slice(index))) {
      const base = page()
      // The message never names the URL: its userinfo, query, or fragment can hold a token, and an
      // app shows or logs the message.
      if (base === undefined)
        throw new TypeError(
          'Invalid URL: the URL is relative, and no page resolves it. Pass an absolute URL.',
        )
      return new URL(options.url, base)
    }
    try {
      return new URL(options.url)
    } catch {
      // Outside a page, a malformed URL with a scheme throws its own error. The parse error holds
      // the whole URL in `input`, so the error replaces it and never names the URL.
      const base = page()
      if (base === undefined)
        throw new TypeError(
          'Invalid URL: the URL is malformed. Pass a valid absolute URL.',
        )
      return new URL(options.url, base)
    }
  })()
  const method = (init.method ?? 'GET').toUpperCase()
  const send = async (nonce: string | undefined) => {
    const tokenHeaders = await Api.tokenHeaders(auth, {
      accessToken,
      method,
      nonce,
      url,
    })
    const headers = Api.requestHeaders(init.headers, { tokenHeaders })
    const proved = 'dpop' in tokenHeaders
    const response = await Api.tokenFetch(auth.fetch ?? globalThis.fetch, {
      init: { ...init, headers, method },
      // A request after a redirect to the same origin needs a proof of its own method and URL.
      sign: proved
        ? (request) =>
            Api.tokenHeaders(auth, {
              accessToken,
              method: request.method,
              nonce,
              url: request.url,
            })
        : undefined,
      url,
    })
    // Only an API that refused a proof with `use_dpop_nonce` requires a nonce. An API that sends
    // `DPoP-Nonce` without that refusal can refuse the nonce once it expires, so the proofs to it
    // hold none. After the refusal, each `DPoP-Nonce` header names the next nonce (RFC 9449 §8.2).
    const next = proved ? response.headers.get('dpop-nonce') : null
    if (
      next &&
      (nonces?.get(url.origin) !== undefined || Api.dpopNonce(response))
    )
      nonces?.set(url.origin, next)
    return { proved, response }
  }

  const { proved, response } = await send(nonces?.get(url.origin))
  // An API that requires a DPoP nonce refuses a proof without its current one, and names it in
  // `DPoP-Nonce` (RFC 9449 §9). Only that refusal sends the request again, once.
  const nonce = proved ? Api.dpopNonce(response) : undefined
  if (nonce === undefined || !Api.resendable(init.body)) return response
  await response.body?.cancel()
  return (await send(nonce)).response
}

export declare namespace fetch {
  type Options = Parameters & {
    /** The access token, from any sign-in or refresh. */
    accessToken: string
    /**
     * The DPoP nonce of each API, by origin. The first proof holds the nonce of the URL's origin.
     * A `use_dpop_nonce` refusal sets the nonce, and then each `DPoP-Nonce` header of a DPoP
     * request replaces it. Absent, each call starts without a nonce.
     */
    nonces?: Pick<Map<string, string>, 'get' | 'set'> | undefined
  }

  type Parameters = {
    /**
     * The request's other options, such as `method` and `body`. It keeps its other headers, and
     * its `Authorization` and `DPoP` headers are replaced.
     */
    init?: RequestInit | undefined
    /**
     * The request's URL. A relative URL resolves against the page's URL, as `fetch` resolves it.
     * Outside a page, such as in React Native, a relative URL throws a `TypeError`.
     */
    url: string | URL
  }
}

/** Milliseconds before {@link refresh} sends a refused refresh again. */
const refreshRetryDelay = 1000

/**
 * Exchanges a refresh token for new tokens. Refresh tokens rotate, so store the new one.
 *
 * Two refreshes with one refresh token within 30 seconds return the same tokens. A refresh that
 * overlaps another one fails with `invalid_grant` until the other one returns, so this action
 * sends a refused refresh once more after one second.
 * A refresh without a response, such as offline, throws `Accounts.RequestError` with status 0.
 *
 * @example
 * ```ts
 * const tokens = await Actions.refresh(auth, {
 *   refreshToken: saved.refreshToken,
 * })
 * ```
 */
export async function refresh(
  auth: Config,
  options: refresh.Options,
): Promise<Tokens> {
  const send = () => Api.refresh(auth, options)

  try {
    return await send()
  } catch (error) {
    if (!(error instanceof RequestError) || error.code !== 'invalid_grant')
      throw error
    // The other refresh rotated the token, and stores its response for the retry to replay. A
    // retry of a revoked or expired token fails the same way, and revokes nothing more.
    await new Promise((resolve) => setTimeout(resolve, refreshRetryDelay))
    return await send()
  }
}

export declare namespace refresh {
  type Options = {
    /** The latest refresh token. */
    refreshToken: string
  }
}

/**
 * Ends the user's Tempo ID session, which signs the user out of every app that relies on it.
 *
 * @example
 * ```ts
 * await Actions.signOut(auth)
 * ```
 */
export async function signOut(auth: Config): Promise<void> {
  // A JSON body keeps the request out of Tempo ID's CSRF check for cross-site form posts.
  await Api.json(await Api.post(auth, '/v1/auth/logout', { json: {} }))
}

/**
 * Returns the page's URL, or `undefined` outside a page. A `location` getter that throws, as in
 * Deno without `--location`, counts as no page.
 */
function page(): string | undefined {
  try {
    return globalThis.location?.href
  } catch {
    return undefined
  }
}
