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
import * as Fetch from './Fetch.js'
import * as Headless from './Headless.js'
import * as Login from './Login.js'
import * as Presence from './Presence.js'
import { permissions, request } from './Request.js'
import type { ChainId, HasAccessKey, WithAccount } from '../Permissions.js'
import type * as TempoAccount from './TempoAccount.js'
import type { Tokens } from './Tokens.js'
import * as User from './User.js'

/** Sends a request with an access token, such as to the app's API. See `Fetch.fetch`. */
export const fetch = Fetch.fetch

export declare namespace fetch {
  type Options = Fetch.fetch.Options
  type Parameters = Fetch.fetch.Parameters
}

/**
 * Authorizes a first-party app for a user already signed in to Tempo ID, from a page on a redirect
 * URI's origin. Returns `undefined` without a session. The access key must fit the headless ceiling.
 * An access key with empty limits or scopes, a passed expiry, a limit outside the uint256 range, or a malformed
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
 * While another passkey prompt of the page is pending, such as at a second click, a call with
 * `passkey` throws an `Error` named `AbortError`. That prompt continues.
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
  instance: Config,
  options: authorize.Options<accessKey, passkey> = {},
): Promise<
  authorize.ReturnType<
    ChainId<accessKey>,
    passkey extends 'skip' ? boolean : HasAccessKey<accessKey>
  >
> {
  // Keep the request, claim checks and any revocation on the same client and
  // issuer even when the app changes its configuration while awaiting the reply.
  const auth = Api.grantConfig(instance)
  const { accessKey, checked } = options
  // The call can throw or return before it reads the check, so its rejection is handled here too.
  void checked?.signedIn.catch(() => undefined)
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
  // a session receives the refusal too, and no request goes out but a `checked` check that started
  // before the call. Only the generation of a new access key waits for the check.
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
  const [signedIn, generated] = await Promise.all([
    (async () => {
      // A page with handoff states sends the authorization alone, which takes a pending session and
      // names its wallet step. A check would take the session and lose the step.
      if (!check || Object.keys(Login.header(auth.url)).length > 0) return true
      // A check of another Tempo ID says nothing of the session at this one.
      return checked?.url === auth.url
        ? await checked.signedIn
        : await Presence.check(auth)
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
  if (!signedIn) return undefined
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
  const post = (body: Headless.post.Options['json']) =>
    Headless.post(answered, {
      getFn: options.getFn,
      json: body,
      passkey: options.passkey === true,
      // A pending prompt of the page continues, so its refusal of this one asks for no redirect.
      signStep: (config, step) =>
        Headless.sign(config, step).catch((error: unknown) => {
          throw Headless.pendingStep(error)
        }),
    })
  const { fallback, response, sentAt } = await (async () => {
    const first = await post({
      ...json,
      // Without an access key, the chain names where the response lists the user's accounts. An
      // instance with `account: false` reads none, so the request asks for none.
      ...(resolved || auth.account === false ? {} : { chain_id: auth.chainId }),
      // Tempo ID drops an access key that only a passkey signs, and answers without it, so the
      // page sends no second request.
      ...(skipping ? { skip_passkey: true as const } : {}),
    })
    if (!skipping || !(await rejected(first.response)))
      return { ...first, fallback: false }
    // The user can hold no Tempo Account, such as after a dismissed prompt of the first passkey, so
    // nothing signs the access key. Tempo ID refuses it despite `skip_passkey`, so only a second
    // request authorizes the user. A refusal of the app refuses that request too.
    const { key_authorization: _, ...keyless } = json
    const second = await post({
      ...keyless,
      ...(auth.account === false ? {} : { chain_id: auth.chainId }),
    })
    return { ...second, fallback: true }
  })()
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
              clientId: auth.clientId,
              issuer: Api.issuer(auth),
              sentAt,
            })
          : Api.withoutAccessKey(body, {
              challenged: options.challenge !== undefined,
              clientId: auth.clientId,
              issuer: Api.issuer(auth),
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
      if (skipping && !fallback && !keyed && chainId !== auth.chainId) return {}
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
  /** A check of the browser's Tempo ID session that started before the call. */
  type Checked = {
    /** Whether the browser holds a Tempo ID session. */
    signedIn: Promise<boolean>
    /** The URL of the Tempo ID that the check asked. */
    url: string
  }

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
    /**
     * A check of `GET /v1/auth/session` that started before the call, such as beside the load of the
     * call's module. A call that checks the same `url` takes it in place of its own check. Absent, or
     * with another `url`, the call sends its own check.
     */
    checked?: Checked | undefined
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
     * For a user without a Tempo Account, whose first passkey no page created yet, it does so in a
     * second request, in place of `rejected`. The result then holds no access key. A call that names
     * only the access key's type argument passes a boolean. Defaults to `false`.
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

/** Milliseconds before {@link refresh} sends a refused refresh again. */
const refreshRetryDelay = 1000

/**
 * Returns whether Tempo ID refused the authorization with `rejected`, as it does an access key of a
 * user who holds no Tempo Account.
 */
async function rejected(response: Response) {
  if (response.status !== 400) return false
  const refused = (await response
    .clone()
    .json()
    .catch(() => null)) as Partial<Api.ErrorBody> | null
  return refused?.reason === 'rejected'
}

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
