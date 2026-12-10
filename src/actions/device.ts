/**
 * Signs a CLI in through the device grant, which the user approves from any browser.
 * @module
 */
import { Base64 } from 'ox'
import { KeyAuthorization } from 'ox/tempo'
import type { Account } from 'viem/tempo'
import { type Config, RequestError } from '../Accounts.js'
import type { Authorization } from '../internal/Authorization.js'
import type * as Funding from '../internal/Funding.js'
import * as AccessKey from '../internal/AccessKey.js'
import * as AccessKeyMeta from '../internal/AccessKeyMeta.js'
import * as Api from '../internal/Api.js'
import * as Claim from '../internal/Claim.js'
import * as ApiAccount from '../internal/ApiAccount.js'
import * as AccountActions from './account.js'
import {
  fundingParameters,
  guestParameters,
  keyAuthorization,
  resources,
} from '../internal/Request.js'
import type {
  ChainId,
  HasAccessKey,
  Permissions,
  WithAccount,
} from '../Permissions.js'

/**
 * Starts the device grant for a CLI. The user approves `userCode` at `verificationUri`, and `wait`
 * resolves with the authorization. The instance's `clientId` names the device app, such as
 * `tempo-cli`, whose realms the sign-in uses. A CLI without a registration sends `cli:` and its
 * name, such as `cli:acme-deploy`. The device page then shows its name as unverified, and its
 * `accessKey` must name the access key's `limits` and `scopes`. Without `accessKey`, the grant
 * signs `challenge` as the user's Tempo Account, which the device page shows, and `wait` resolves
 * with the tokens, the user, and `challengeSignature`.
 *
 * With `claim`, a configurable account whose one owner is a local secp256k1 key, the owner key is
 * the access key: the grant requests it with `accessKey`'s permissions, or the instance's default
 * access key, and the user's approval hands the account to the user's passkey. `wait` checks the
 * claim's transaction with `Claim.verify`, signs its digest with the owner key, submits it with
 * `Actions.account.claim`, and resolves with the authorization of the owner key, as for any access
 * key.
 *
 * @throws {RequestError} With `invalid_claim` and status 0, before any request, for a `claim`
 *   without exactly one local secp256k1 owner that meets its threshold. `wait` throws it for a
 *   claim transaction that does more than the claim asks, and signs nothing.
 *
 * @example
 * ```ts
 * const auth = Accounts.create({ clientId: 'tempo-cli' })
 * const device = await Actions.device.authorize(auth, {
 *   accessKey: {
 *     expiry: '1d',
 *     limits: [{ limit: '10', token: 'ousd' }],
 *   },
 * })
 * console.log(`Open ${device.verificationUriComplete}`)
 * const authorization = await device.wait()
 * ```
 */
export async function authorize<
  const accessKey extends WithAccount | undefined = WithAccount,
>(
  auth: Config,
  options: authorize.Options<accessKey>,
): Promise<authorize.ReturnType<ChainId<accessKey>, HasAccessKey<accessKey>>> {
  // A claim's access key is the account's owner key, with the permissions of `accessKey`.
  const claimed = options.claim
    ? await Claim.from(auth, {
        accessKey: options.accessKey ?? AccessKeyMeta.defaultAccessKey(),
        account: options.claim,
      })
    : undefined
  const accessKey = (claimed?.accessKey ?? options.accessKey) as
    | WithAccount
    | undefined
  const resolved = accessKey ? await AccessKey.resolve(accessKey) : undefined
  const authorization =
    resolved && accessKey
      ? keyAuthorization(auth, {
          accessKey: { ...accessKey, account: resolved.signer },
        })
      : undefined
  // The lifetime counts from the request, so the user's time on the device page leaves it whole,
  // as a redirect's does.
  const lifetime = authorization?.expiry
    ? {
        expiry: authorization.expiry,
        seconds: authorization.expiry - Math.floor(Date.now() / 1000),
      }
    : undefined
  // The device authorization request (RFC 8628 §3.1), with the access key as base64url JSON.
  const body = new URLSearchParams({
    // A challenge without an access key names the instance's chain, whose view of the account signs it.
    ...(options.challenge !== undefined && !resolved
      ? { chain_id: String(auth.chainId) }
      : {}),
    ...(options.challenge === undefined
      ? {}
      : { challenge: options.challenge }),
    ...(claimed ? { claim: Claim.encode(claimed.claim) } : {}),
    // The instance's app is the device app that the CLI signs in to, such as `tempo-cli`.
    client_id: auth.clientId,
    device: options.device ?? hostname(),
    ...fundingParameters(options.funding),
    ...guestParameters(auth, { challenge: options.challenge }),
    // A claim sends its access key in `claim`, since the claim's transaction authorizes it.
    ...(authorization && !claimed
      ? {
          key_authorization: Base64.fromString(JSON.stringify(authorization), {
            pad: false,
            url: true,
          }),
        }
      : {}),
  })
  // RFC 8707 §2: one `resource` parameter for each resource. The poll names none, so the tokens
  // are for the code's resources.
  for (const resource of resources(auth, options))
    body.append('resource', resource)
  // Each ID token needs `openid` and `email`, so the call's scopes add to the instance's.
  if (options.scope !== undefined)
    body.set(
      'scope',
      [...new Set([...auth.scope.split(' '), ...options.scope.split(' ')])]
        .filter(Boolean)
        .join(' '),
    )
  // React Native's `AbortSignal` has no `reason`, and Hermes has no `DOMException`.
  const aborted = () =>
    options.signal?.reason ??
    Object.assign(new Error('The code request was aborted.'), {
      name: 'AbortError',
    })
  const code = await Api.json<{
    device_code: string
    expires_in: number
    interval: number
    user_code: string
    verification_uri: string
    verification_uri_complete: string
  }>(
    await (auth.fetch ?? fetch)(new URL('/device/code', auth.url), {
      body,
      method: 'POST',
      // A redirect would post the request to another origin, and each poll refuses it.
      redirect: 'manual',
      signal: options.signal ?? null,
    }).catch((error: unknown) => {
      if (options.signal?.aborted) throw aborted()
      throw new RequestError({
        cause: error,
        code: 'server_error',
        message:
          'The code request received no response. Check the connection, and request a new code.',
        status: 0,
      })
    }),
  ).catch((error: unknown) => {
    // An abort while the body arrives fails the read of the body, which is no network failure.
    if (options.signal?.aborted) throw aborted()
    throw error
  })

  // Whether the grant carries a challenge, whose signature the approval must hold.
  const challenged = options.challenge !== undefined

  /** Polls until the user approves or denies the code, or it expires, or `signal` aborts. */
  async function wait(
    options: authorize.wait.Options = {},
  ): Promise<
    authorize.Authorized<ChainId<accessKey>, HasAccessKey<accessKey>>
  > {
    const { signal } = options
    // React Native's `AbortSignal` has neither `reason` nor `throwIfAborted`, and Hermes has no
    // `DOMException`.
    const aborted = () =>
      signal?.reason ??
      Object.assign(new Error('The wait was aborted.'), { name: 'AbortError' })
    let interval = code.interval
    // Doubles at each transient failure in a row, and returns to 1 once a poll is answered.
    let backoff = 1
    let failure: unknown
    const deadline = Date.now() + code.expires_in * 1000
    while (Date.now() < deadline) {
      if (signal?.aborted) throw aborted()
      // A wait never outlasts the code, so a doubled interval ends at its expiry. An abort ends the
      // wait at once, so no poll follows it.
      await new Promise<void>((resolve, reject) => {
        const abort = () => {
          clearTimeout(timer)
          reject(aborted())
        }
        const timer = setTimeout(
          () => {
            signal?.removeEventListener('abort', abort)
            resolve()
          },
          Math.min(
            interval * backoff * 1000,
            deadline - Date.now(),
            2 ** 31 - 1,
          ),
        )
        signal?.addEventListener('abort', abort, { once: true })
      })
      // No poll follows the expiry, since none redeems the code. So `cause` keeps the failure of the
      // last poll.
      if (Date.now() >= deadline) break
      failure = undefined
      // A poll without a response by the code's expiry ends then, since no later poll redeems the
      // code. So a stalled connection never holds the wait past the expiry.
      const expiry = new AbortController()
      // The abort waits for the clock that the loop reads, so no poll follows it. A delay past
      // 2³¹ - 1 ms fires at once, so a later expiry re-arms the timer in steps.
      // After an abort of `signal` the expiry ends no poll, so an approval that the poll carries
      // still reaches the caller, which revokes its tokens.
      const timer: { handle?: ReturnType<typeof setTimeout> | undefined } = {}
      const arm = () => {
        const left = deadline - Date.now()
        if (left <= 0) return signal?.aborted ? undefined : expiry.abort()
        timer.handle = setTimeout(arm, Math.min(left, 2 ** 31 - 1))
      }
      arm()
      // Only a fetch that rejects is a poll without a response. A fault before it, such as in the
      // client assertion or the DPoP proof, rejects the poll at once.
      // An abort of `signal` lets a poll in flight finish, so an approval that it carries reaches
      // the caller, which revokes its tokens, such as a sign-in that a sign-out overtook.
      const result = await request<ChainId<accessKey>, HasAccessKey<accessKey>>(
        auth,
        {
          accessKey: resolved,
          challenged,
          claim: claimed && {
            account: claimed.claim.account,
            keyAuthorization: claimed.keyAuthorization,
          },
          deviceCode: code.device_code,
          signal: expiry.signal,
        },
      )
        .catch((error: unknown) => {
          // A failure after an approval keeps its error, so the caller still empties the session.
          if (error instanceof RequestError && error.signedIn) throw error
          if (signal?.aborted) throw aborted()
          // A refusal keeps its error, also at the code's expiry.
          if (!transient(error)) throw error
          failure = error
          // The code expired while the poll waited, so the wait ends with `expired_token`.
          if (expiry.signal.aborted) return undefined
          // A rate limit, a server error, or a request without a response doubles the wait until a
          // poll is answered, since the code stays valid.
          backoff *= 2
          return undefined
        })
        .finally(() => clearTimeout(timer.handle))
      if (result?.status === 'approved')
        return withLifetime(result.authorization)
      if (signal?.aborted) throw aborted()
      if (!result) continue
      backoff = 1
      if (result.status === 'claim_pending') {
        await submit(result.claim)
        continue
      }
      if (result.slowDown) interval += 5
    }
    throw new RequestError({
      cause: failure,
      code: 'expired_token',
      message: 'Device code expired. Request a new code.',
      status: 400,
    })
  }

  /**
   * Checks a pending claim's transaction, signs its digest with the owner key, and submits it, so
   * the next poll returns the tokens. An expired claim and a submission without a response leave the
   * next poll to return a fresh claim. Other refusals end the wait.
   */
  async function submit(pending: Claim.Pending) {
    if (!claimed)
      throw new RequestError({
        claim: pending,
        code: 'invalid_request',
        message:
          'The grant answered `claim_pending`, but it sent no `claim`. Submit the signature with `Actions.account.claim`.',
        reason: 'claim_pending',
        status: 400,
      })
    const digest = await Claim.verify(pending, claimed.claim)
    const signature = await claimed.owner.sign!({ hash: digest })
    await AccountActions.claim(auth, { id: pending.id, signature }).catch(
      (error: unknown) => {
        if (error instanceof RequestError && error.reason === 'claim_expired')
          return
        if (transient(error)) return
        throw error
      },
    )
  }

  /**
   * Returns `authorization` with the requested lifetime, which a renewal requests again. An earlier
   * expiry means that Tempo ID shortened the request, so the lifetime then counts from the granted
   * expiry, as for a sign-in that recorded none.
   */
  function withLifetime(
    authorization: authorize.Authorized<
      ChainId<accessKey>,
      HasAccessKey<accessKey>
    >,
  ): authorize.Authorized<ChainId<accessKey>, HasAccessKey<accessKey>> {
    if (!lifetime || !('accessKey' in authorization)) return authorization
    const granted = KeyAuthorization.fromRpc(
      authorization.accessKey.keyAuthorization,
    ).expiry
    if (!granted || granted < lifetime.expiry) return authorization
    return {
      ...authorization,
      accessKey: { ...authorization.accessKey, lifetime: lifetime.seconds },
    }
  }

  return {
    claim: claimed?.claim,
    deviceCode: code.device_code,
    expiresIn: code.expires_in,
    interval: code.interval,
    userCode: code.user_code,
    verificationUri: code.verification_uri,
    verificationUriComplete: code.verification_uri_complete,
    wait,
  }
}

export declare namespace authorize {
  type Options<
    accessKey extends WithAccount | undefined = WithAccount | undefined,
  > = Base &
    (
      | {
          /**
           * The access key to request: what it may do, and the app's own access key as `account`,
           * which defaults to a new access key. Its `access` names the Tempo Account, which defaults
           * to the one the user selects at sign-in, or the user's oldest. The user approves it, so it
           * may exceed the headless ceiling. `undefined` requests none, for a grant that signs
           * `challenge` alone.
           */
          accessKey: accessKey
          claim?: undefined
        }
      | {
          /**
           * What the claim's access key, the account's owner key, may do after the claim. Defaults
           * to the instance's default access key: 5 OUSD for a day. An `expiry` defaults to `'1d'`.
           */
          accessKey?: Permissions | undefined
          /**
           * An account that the program configured for the user, from `Account.fromConfig` with one
           * local secp256k1 owner. The approval hands it to the user's passkey, and its owner key
           * becomes the access key of the authorization. `wait` checks the claim's transaction,
           * signs its digest with the owner key, and submits it.
           */
          claim: Account.ConfigurableAccount
        }
    )

  type Base = {
    /**
     * A message, which `challengeSignature` signs as `address`. Without an access key, the
     * signature is over its EIP-191 hash, as `personal_sign` signs it. With one, the key
     * authorization's `witness` binds that hash, and the signature is the key authorization's.
     * Tempo ID's page shows the message, from any app, with or without an access key.
     */
    challenge?: string | undefined
    /**
     * The name that the approval page shows, up to 64 characters. Defaults to the hostname in Node,
     * Bun, and Deno, or `Unknown device`.
     */
    device?: string | undefined
    /**
     * The amount that the app needs in the user's Tempo Account. After the approval, an account that
     * holds less opens Tempo ID's funding page in place of the approved screen. Absent, none opens.
     */
    funding?: Funding.Funding | undefined
    /**
     * The registered resources (RFC 8707) that the tokens are for, such as `https://mercator.sh/mcp`.
     * Each access token names them as `aud`. Defaults to the instance's `resource`, or else Tempo
     * ID's origin. An unknown or disabled resource fails with `invalid_target`.
     */
    resource?: Config['resource']
    /** Scopes that the code requests beside the instance's `scope`, as `device.signIn` describes. */
    scope?: string | undefined
    /**
     * Aborts the code request, and rejects with the signal's reason. Absent, the code request ends
     * only with its response.
     */
    signal?: AbortSignal | undefined
  }

  /** The authorization of an approved grant, without an access key for a grant without one. */
  type Authorized<
    chainId extends number = number,
    hasAccessKey extends boolean = true,
  > = hasAccessKey extends true ? Authorization<chainId> : Api.WithoutAccessKey

  type ReturnType<
    chainId extends number = number,
    hasAccessKey extends boolean = true,
  > = {
    /**
     * The claim that the code request sent, which `Claim.verify` checks a `claim_pending` poll
     * against, for a program that polls with {@link poll}. Absent without `claim`.
     */
    claim: Claim.Claim | undefined
    /**
     * The secret code that {@link poll} sends, for a program that polls across processes or
     * requests, such as a server that waits for the user in later requests. Keep it as secret as a
     * token, since its poll returns the approved key authorization.
     */
    deviceCode: string
    /** Seconds until the code expires. */
    expiresIn: number
    /** Seconds to wait between polls, as Tempo ID sets them. A `slow_down` adds 5. */
    interval: number
    /** The code that the user confirms. */
    userCode: string
    /** Where the user enters the code. */
    verificationUri: string
    /** Where the user approves the code, with the code filled in. */
    verificationUriComplete: string
    /**
     * Resolves with the authorization once the user approves, and throws on a denial or expiry. A
     * poll that fails with a network error, a rate limit, or a server error doubles the wait until a
     * poll is answered, and the poll continues until the code expires. A poll without a response
     * by the expiry ends then, and the wait throws `expired_token`. If `options.signal` aborts,
     * it sends no further poll. A poll in flight finishes, and an approval that it carries resolves.
     */
    wait: (options?: wait.Options) => Promise<Authorized<chainId, hasAccessKey>>
  }

  namespace wait {
    type Options = {
      /** Rejects the wait with the signal's reason, and stops the polls. Absent, the wait ends only with the code. */
      signal?: AbortSignal | undefined
    }
  }
}

/**
 * Starts the funding code of a guest account, for a guest payment outside a page. The user enters
 * `userCode` at `verificationUri` in any browser, and Tempo ID's deposit pages fund the guest
 * account that `guest` proves, with no sign-in. The code needs no poll of the token endpoint: the
 * payment reads the guest account's balance until the funds arrive or the code expires.
 *
 * @throws {RequestError} When Tempo ID refuses the code request, or with `server_error` and status 0
 *   when it receives no response. A malformed `funding` throws `invalid_field` with status 0, before
 *   any request.
 * @throws {RequestError} With `upstream_unavailable` and status 503 when Tempo ID cannot read the
 *   guest account's balance. The request moves no funds, so a retry later is safe.
 *
 * @example
 * ```ts
 * const { value } = await Actions.guest.request(auth, { chainId, checkout, redirectUri: '' })
 * const code = await Actions.device.fund(auth, {
 *   chainId,
 *   funding: { amount: '5', token: 'ousd' },
 *   guest: value,
 * })
 * console.log(`Open ${code.verificationUriComplete}`)
 * ```
 */
export async function fund(
  auth: Config,
  options: fund.Options,
): Promise<fund.ReturnType> {
  // `guest` names a sign-in's guest offer, so the guest request goes as `guest_request`.
  const body = new URLSearchParams({
    chain_id: String(options.chainId),
    client_id: auth.clientId,
    device: hostname(),
    ...fundingParameters(options.funding),
    guest_request: options.guest,
  })
  // React Native's `AbortSignal` has no `reason`, and Hermes has no `DOMException`.
  const aborted = () =>
    options.signal?.reason !== undefined
      ? options.signal.reason
      : Object.assign(new Error('The funding code request was aborted.'), {
          name: 'AbortError',
        })
  const code = await Api.json<{
    expires_in: number
    interval: number
    user_code: string
    verification_uri: string
    verification_uri_complete: string
  }>(
    await (auth.fetch ?? fetch)(new URL('/device/code', auth.url), {
      body,
      method: 'POST',
      // A redirect would post the request to another origin.
      redirect: 'manual',
      signal: options.signal ?? null,
    }).catch((error: unknown) => {
      if (options.signal?.aborted) throw aborted()
      throw new RequestError({
        cause: error,
        code: 'server_error',
        message:
          'The funding code request received no response. Check the connection, and request a new code.',
        status: 0,
      })
    }),
  ).catch((error: unknown) => {
    // An abort while the body arrives fails the read of the body, which is no network failure.
    if (options.signal?.aborted) throw aborted()
    throw error
  })
  return {
    expiresIn: code.expires_in,
    interval: code.interval,
    userCode: code.user_code,
    verificationUri: code.verification_uri,
    verificationUriComplete: code.verification_uri_complete,
  }
}

export declare namespace fund {
  type Options = {
    /** The chain of the guest account's funds, which the guest request signs. */
    chainId: number
    /** The amount and token that the guest account needs. */
    funding: Funding.Funding
    /**
     * The guest request that proves the guest account, from `Actions.guest.request` without a
     * redirect URI. The request sends it as `guest_request`.
     */
    guest: string
    /** Rejects the request with the signal's reason. */
    signal?: AbortSignal | undefined
  }

  type ReturnType = Omit<authorize.ReturnType, 'claim' | 'deviceCode' | 'wait'>
}

/**
 * Sends one poll of a device code that {@link authorize} started, for a program that polls across
 * processes or requests, such as a server that keeps `deviceCode` in its database. It returns
 * `pending` until the user decides, with `slowDown` when the poll came before the interval, and
 * `approved` with the authorization once. It throws on a denial, an expiry, or a poll without a
 * decision, such as a network error, a rate limit, or a server error, after which the code stays
 * valid. `accessKey` names the app's own access key, the one that `authorize` received, since no
 * private key outlives the call that created it. `false` names none, for a grant without an access
 * key, whose authorization holds the tokens, the user, and any `challengeSignature`.
 *
 * @example
 * ```ts
 * const result = await Actions.device.poll(auth, {
 *   accessKey: { publicKey, type: 'p256' },
 *   deviceCode,
 * })
 * if (result.status === 'approved') save(result.authorization.accessKey)
 * ```
 */
export async function poll<
  const chainId extends number = number,
  const accessKey extends AccessKey.own.Options | false = AccessKey.own.Options,
>(
  auth: Config,
  options: poll.Options<accessKey>,
): Promise<poll.ReturnType<chainId, accessKey extends false ? false : true>> {
  const { deviceCode } = options
  // A grant without an access key carries a challenge unless the caller says otherwise, so an
  // approval without its signature throws.
  const challenged = options.challenged ?? options.accessKey === false
  if (options.accessKey === false)
    return request<chainId, accessKey extends false ? false : true>(auth, {
      accessKey: undefined,
      challenged,
      deviceCode,
    })
  const signer = AccessKey.own(options.accessKey)
  if (!signer) throw new AccessKey.SignerRequiredError()

  return request<chainId, accessKey extends false ? false : true>(auth, {
    accessKey: { material: {}, signer },
    challenged,
    deviceCode,
  })
}

export declare namespace poll {
  type Options<
    accessKey extends AccessKey.own.Options | false =
      | AccessKey.own.Options
      | false,
  > = {
    /**
     * The app's own access key, which the poll's authorization names: its `account`, or its
     * `publicKey` and `type`. `false` for a grant without an access key.
     */
    accessKey: accessKey
    /**
     * Whether the grant carried `challenge`, so an approval without `challengeSignature` throws.
     * Defaults to `true` for `accessKey: false`, else `false`. A grant without an access key or a
     * challenge passes `false`.
     */
    challenged?: boolean | undefined
    /** The device code that {@link authorize} returned. */
    deviceCode: string
  }

  type ReturnType<
    chainId extends number = number,
    hasAccessKey extends boolean = true,
  > =
    | {
        /** The user approved the code. A later poll of it fails with `invalid_grant`. */
        status: 'approved'
        /**
         * The authorization, with the signed key authorization and the tokens, or the tokens and any
         * `challengeSignature` for a grant without an access key.
         */
        authorization: authorize.Authorized<chainId, hasAccessKey>
      }
    | {
        /**
         * The user approved the code of a grant with `claim`, and the claim waits for the owner
         * key's signature, which `Actions.account.claim` submits. The next poll returns the tokens.
         */
        status: 'claim_pending'
        /** The pending claim. */
        claim: Claim.Pending
      }
    | {
        /** The user has not decided. */
        status: 'pending'
        /** Whether Tempo ID answered `slow_down`, so the next poll waits 5 seconds more. */
        slowDown: boolean
      }
}

/**
 * Sends one poll (RFC 8628 §3.4), and maps the token endpoint's answer. `authorization_pending` and
 * `slow_down` return `pending` (§3.5). A denial, an expiry, and a code that the grant cannot redeem
 * throw with a CLI's message.
 */
async function request<chainId extends number, hasAccessKey extends boolean>(
  auth: Config,
  options: request.Options,
): Promise<poll.ReturnType<chainId, hasAccessKey>> {
  const { accessKey: resolved, claim, deviceCode, signal } = options
  const body = await Api.token(answered(auth, { signal }), {
    device_code: deviceCode,
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
  }).catch((error: unknown) => {
    if (!(error instanceof RequestError) || transient(error)) throw error
    if (error.code === 'authorization_pending' || error.code === 'slow_down')
      return error.code
    if (error.reason === 'claim_pending' && error.claim)
      return { claim: error.claim, status: 'claim_pending' as const }
    // A refusal of Tempo ID with a `reason`, such as `foreign_account`, keeps its fields. Only the
    // user's denial, the expiry of the code, and a code that the grant cannot redeem, which carry
    // none, take a CLI's message.
    if (error.code in messages && error.reason === undefined)
      throw new RequestError({
        code: error.code,
        message: messages[error.code as keyof typeof messages],
        status: error.status,
      })
    throw error
  })
  if (typeof body === 'string')
    return { slowDown: body === 'slow_down', status: 'pending' }
  if ('status' in body) return body

  // A claim's tokens name the claimed account, and its transaction authorized the owner key, so the
  // authorization keeps the key authorization that the account signed before the claim.
  if (
    claim &&
    body.account &&
    body.account.toLowerCase() !== claim.account.toLowerCase()
  )
    throw new RequestError({
      code: 'server_error',
      message:
        'Invalid account: the response to a claim names another account than the claimed one. Start a new grant.',
      status: 200,
    })
  // `accessKey` decides both the type and the runtime value of the authorization.
  const read = () =>
    resolved
      ? ApiAccount.authorization<chainId>(
          {
            account: body.account ?? claim?.account,
            ...(body.challenge_signature
              ? { challenge_signature: body.challenge_signature }
              : {}),
            key_authorization:
              body.key_authorization ?? claim?.keyAuthorization,
            tokens: Api.tokens(body),
          },
          { ...resolved, challenged: options.challenged },
        )
      : Api.withoutAccessKey(
          { ...body, tokens: Api.tokens(body) },
          { challenged: options.challenged },
        )
  const authorization = await (async () => {
    try {
      return read()
    } catch (error) {
      // No session holds a refused approval's refresh token, so it is revoked, as the redirect
      // path revokes a refused response's. A failed revocation leaves the refusal as the error.
      const refreshToken = (body as { refresh_token?: unknown }).refresh_token
      if (typeof refreshToken === 'string')
        await Api.revoke(auth, { refreshToken }).catch(() => undefined)
      throw error
    }
  })()
  return {
    authorization: authorization as authorize.Authorized<chainId, hasAccessKey>,
    status: 'approved',
  }
}

declare namespace request {
  type Options = {
    /** The access key that the authorization names, with what rebuilds it. Absent without one. */
    accessKey: AccessKey.resolve.ReturnType | undefined
    /** Whether the grant sent a challenge, whose signature the token response must carry. */
    challenged?: boolean | undefined
    /** The claimed account, and the key authorization of its owner key. Absent without a claim. */
    claim?:
      | {
          account: `0x${string}`
          keyAuthorization: KeyAuthorization.Rpc
        }
      | undefined
    /** The device code to poll. */
    deviceCode: string
    /** Aborts the wait for the poll's response. Absent, the poll ends only with its response. */
    signal?: AbortSignal | undefined
  }
}

/**
 * Returns `auth` with a `fetch` that throws `RequestError` with status 0 for a poll without a response,
 * such as offline. Only a fetch that rejects is a poll without a response. `options.signal` aborts
 * the wait for the response. Once the response arrives, the poll is answered, so the read of its body
 * continues, and an approval that it carries reaches the caller.
 */
function answered(auth: Config, options: answered.Options = {}): Config {
  const { signal } = options
  return {
    ...auth,
    fetch: ((input, init) => {
      const controller = signal ? new AbortController() : undefined
      // A fetch that throws at once, such as at a fault in its own setup, keeps its error.
      const response = (auth.fetch ?? fetch)(
        input,
        controller ? { ...init, signal: controller.signal } : init,
      )
      const abort = () => controller?.abort()
      if (signal?.aborted) abort()
      signal?.addEventListener('abort', abort, { once: true })
      return response
        .catch((error: unknown) => {
          throw new RequestError({
            cause: error,
            code: 'server_error',
            message:
              'The poll received no response. Check the connection, and poll again.',
            status: 0,
          })
        })
        .finally(() => signal?.removeEventListener('abort', abort))
    }) satisfies typeof fetch,
  }
}

declare namespace answered {
  type Options = {
    /** Aborts the wait for each response of the poll. Absent, a request ends only with its response. */
    signal?: AbortSignal | undefined
  }
}

/** The message of each RFC 8628 error that ends the poll, as a CLI shows it. */
const messages = {
  access_denied: 'The user denied the request.',
  expired_token: 'Device code expired. Request a new code.',
  // A poll whose approval received no response, such as offline, redeemed the code already.
  invalid_grant:
    'The device code is unknown, belongs to another client ID, or was redeemed already. Request a new code.',
} as const

/**
 * Returns whether a poll failed without the token endpoint's decision: a request without a response,
 * a rate limit, or a server error. A refused redirect is final.
 */
function transient(error: unknown) {
  if (!(error instanceof RequestError)) return false
  // A refused redirect has status 0, but each poll meets the same redirect.
  if (Api.redirectRefused(error)) return false
  return error.status === 0 || error.status === 429 || error.status >= 500
}

/** The part of Node's `process` that {@link hostname} reads, which Bun and Deno provide too. */
type Process = {
  getBuiltinModule?: (id: 'node:os') => { hostname: () => string } | undefined
}

/**
 * Returns the hostname, within the 64 characters that Tempo ID accepts. `getBuiltinModule` avoids
 * an import of `node:os`, which browser and React Native bundlers fail to resolve.
 */
function hostname() {
  const process = Reflect.get(globalThis, 'process') as Process | undefined
  const name = process?.getBuiltinModule?.('node:os')?.hostname().trim()
  return name ? name.slice(0, 64) : 'Unknown device'
}
