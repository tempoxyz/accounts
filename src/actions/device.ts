/**
 * Signs a CLI in through the device grant, which the user approves from any browser.
 * @module
 */
import { Base64 } from 'ox'
import { KeyAuthorization } from 'ox/tempo'
import type { Account } from 'viem/tempo'
import {
  type ActorRefFrom,
  assertEvent,
  assign,
  createActor,
  setup,
  type SnapshotFrom,
} from 'xstate'
import { type Config, RequestError } from '../Accounts.js'
import type { Authorization } from '../internal/Authorization.js'
import type * as Funding from '../internal/Funding.js'
import * as AccessKey from '../internal/AccessKey.js'
import * as AccessKeyMeta from '../internal/AccessKeyMeta.js'
import * as Api from '../internal/Api.js'
import * as ApiAccount from '../internal/ApiAccount.js'
import * as Claim from '../internal/Claim.js'
import * as DeviceCode from '../internal/DeviceCode.js'
import * as DeviceResponse from '../internal/DeviceResponse.js'
import * as Node from '../internal/Node.js'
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
 * key. The signature and its submission end at the code's expiry or an abort of `signal`, as a poll
 * does.
 *
 * @throws {RequestError} With `server_error` and the HTTP response status, when the code response holds no device
 *   code, user code, verification URI, or positive lifetime. Check the instance's `url`.
 * @throws {TypeError} Before any request, for an `account` without an `accessKey`.
 * @throws {RequestError} With `invalid_claim` and status 0, before any request, for a `claim`
 *   without exactly one local secp256k1 owner that meets its threshold. `wait` throws it for a
 *   claim transaction that does more than the claim asks, or outlives it, and signs nothing.
 * @throws {RequestError} From `wait` of a grant with `claim`, when Tempo ID refuses the owner
 *   key's signature, with one of these `reason` values:
 *   - `claim_conflict`: The chain no longer holds the claimed configuration.
 *   - `invalid_signature`: The signature is not the owner key's.
 *
 *   A `claim_expired` refusal waits for the next poll, which returns a fresh claim.
 * @throws {RequestError} From `wait` of a grant with `claim`, with `server_error` and status 200,
 *   for an approval before the owner key signed the claim, or for tokens of another account than
 *   the claimed one. Their refresh token is revoked. Start a new grant.
 * @throws {RequestError} From `wait` of a grant with `claim`, with `expired_token` once the code
 *   expires. When Tempo ID accepted the claim before the expiry, the account belongs to the user's
 *   passkey, and `meta` holds its `account` and the `transactionHash` of the handover. `meta` has
 *   no `transactionHash` when Tempo ID recovered a claim whose transaction the chain does not hold.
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
  // The request names the account only in its access key, so a grant without one would drop it.
  if (options.account && !accessKey)
    throw new TypeError(
      'Conflicting options: `account` names the Tempo Account of an access key, which the grant does not request. Pass `accessKey`, or remove `account`.',
    )
  const resolved = accessKey ? await AccessKey.resolve(accessKey) : undefined
  const authorization =
    resolved && accessKey
      ? keyAuthorization(auth, {
          accessKey: { ...accessKey, account: resolved.signer },
          account: options.account,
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
  const { code, status } = await requestCode<{
    device_code: string
    expires_in: number
    interval?: number | undefined
    user_code: string
    verification_uri: string
    verification_uri_complete: string
  }>(auth, {
    aborted,
    body,
    message:
      'The code request received no response. Check the connection, and request a new code.',
    signal: options.signal,
  })
  DeviceResponse.check(code, {
    fields: ['device_code', 'user_code', 'verification_uri'],
    status,
  })

  // Each wait shares the expiry, including the time that the app spends in `onCode`.
  const now = auth.deviceCodeNow ?? Date.now
  const deadline = now() + code.expires_in * 1000
  const remaining = () => deadline - now()
  // RFC 8628 §3.2 makes `interval` optional, so a response without it waits 5 seconds
  // between polls, and never polls without a wait.
  const interval_code = DeviceCode.interval(code.interval)
  // The interval and the backoff that each wait of the grant shares, so a wait that follows an
  // aborted one keeps them. RFC 8628 §3.5 adds 5 seconds at each `slow_down`, for each later poll.
  let interval = interval_code
  // Doubles at each transient failure in a row, up to `backoffLimit`, and returns to 1 once a poll is
  // answered.
  let backoff = 1
  // When the code response arrived, or the last poll left or settled, on the monotonic clock. Each
  // wait counts from it, so the time in `onCode` counts toward the interval, and a wait that starts
  // while a poll is in flight polls one interval after it. A step of the wall clock moves no poll.
  let polled = performance.now()
  // Whether the grant carries a challenge, whose signature the approval must hold.
  const challenged = options.challenge !== undefined
  // The claim's submission and handover, which each wait of the grant shares.
  const lifecycle = createActor(machines.claim).start()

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
      signal?.reason !== undefined
        ? signal.reason
        : Object.assign(new Error('The wait was aborted.'), {
            name: 'AbortError',
          })
    if (signal?.aborted) throw aborted()

    /** Resolves after `delay` milliseconds, or rejects at once when `signal` aborts. */
    const sleep = (delay: number) =>
      new Promise<void>((resolve, reject) => {
        const abort = () => {
          clearTimeout(timer)
          reject(aborted())
        }
        const timer = setTimeout(
          () => {
            signal?.removeEventListener('abort', abort)
            resolve()
          },
          Math.min(delay, 2 ** 31 - 1),
        )
        signal?.addEventListener('abort', abort, { once: true })
      })
    /** Milliseconds until the next poll: one interval after the last poll, within the code's life. */
    const due = () =>
      Math.min(
        interval * backoff * 1000 - (performance.now() - polled),
        remaining(),
      )

    let failure: unknown
    while (remaining() > 0) {
      if (signal?.aborted) throw aborted()
      // A wait never outlasts the code, so a doubled interval ends at its expiry. An abort ends the
      // wait at once, so no poll follows it. Another wait of the grant may poll, or change the
      // interval or the backoff, during the sleep, so the wait reads the due time again after it.
      // Each sleep lasts at most one interval. An answer that resets the backoff moves `polled`, so
      // its due time comes after the end of a sleep that began before it.
      for (let delay = due(); delay > 0; delay = due())
        await sleep(Math.min(delay, interval * 1000))
      // The abort can follow the end of the sleep in one turn, before the loop continues.
      if (signal?.aborted) throw aborted()
      // No poll follows the expiry, since none redeems the code. So `cause` keeps the failure of the
      // last poll.
      if (remaining() <= 0) break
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
        const left = remaining()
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
          handedOver: claimed
            ? machines.submitted(lifecycle.getSnapshot())
            : undefined,
          onSend: () => (polled = performance.now()),
          signal: expiry.signal,
        },
      )
        .catch((error: unknown) => {
          // A failure after an approval keeps its error, so the caller still empties the session.
          if (error instanceof RequestError && error.signedIn) throw error
          // A rate limit, a server error, or a request without a response doubles the wait, up to the
          // limit, until a poll is answered, since the code stays valid. A later wait keeps it, also
          // after an abort. A poll that the code's expiry ended doubles nothing, since the wait ends.
          if (transient(error) && !expiry.signal.aborted)
            backoff = Math.min(backoff * 2, backoffLimit)
          if (signal?.aborted) throw aborted()
          // A refusal keeps its error, also at the code's expiry. An expiry after the handover names
          // its receipt, as the wait's own expiry does.
          if (
            machines.handover(lifecycle.getSnapshot()) &&
            error instanceof RequestError &&
            error.code === 'expired_token'
          )
            throw expired(error)
          if (!transient(error)) throw error
          // At the code's expiry, the wait ends with `expired_token`, whose cause is this failure.
          failure = error
          return undefined
        })
        .finally(() => {
          clearTimeout(timer.handle)
          polled = performance.now()
        })
      if (result?.status === 'approved')
        return withLifetime(result.authorization)
      // An answer resets the backoff, and a `slow_down` raises the interval, also for a wait that
      // aborted, so a later wait keeps them.
      if (result) backoff = 1
      if (result?.status === 'pending' && result.slowDown) interval += 5
      if (signal?.aborted) throw aborted()
      if (!result) continue
      if (result.status === 'claim_pending') {
        if (claimed) await submit(claimed, result.claim, { aborted, signal })
        if (signal?.aborted) throw aborted()
        continue
      }
    }
    throw expired(failure)
  }

  /**
   * Returns the `expired_token` refusal of the wait. A handover that Tempo ID accepted gave the
   * account to the user's passkey, even though the code expired before a poll returned the tokens,
   * so the refusal names the account, and its transaction if any, in its message and `meta`.
   */
  function expired(cause: unknown) {
    const handover = machines.handover(lifecycle.getSnapshot())
    // A claim that Tempo ID recovered without a transaction of its signature has no hash to name.
    const transaction = handover?.transactionHash
      ? ` in transaction ${handover.transactionHash}`
      : ''
    return new RequestError({
      cause,
      code: 'expired_token',
      message: handover
        ? `Device code expired after the claim handed the account ${handover.account} to the user's passkey${transaction}. The grant issued no tokens. Request a new code.`
        : 'Device code expired. Request a new code.',
      ...(handover
        ? {
            meta: {
              account: handover.account,
              ...(handover.transactionHash
                ? { transactionHash: handover.transactionHash }
                : {}),
            },
          }
        : {}),
      status: 400,
    })
  }

  /**
   * Checks a pending claim's transaction, signs its digest with the owner key, and submits it, so
   * the next poll returns the tokens. An expired claim and a submission without a response leave the
   * next poll to return a fresh claim. Other refusals end the wait. The check and the signature end
   * at the code's expiry, and the submission aborts then, so the wait never outlasts
   * the code. An abort of `signal` rejects at once, and aborts the submission.
   */
  async function submit(
    grant: Claim.from.ReturnType,
    pending: Claim.Pending,
    options: {
      aborted: () => unknown
      signal?: AbortSignal | undefined
    },
  ) {
    const { signal } = options
    const signature = await bounded(
      (async () => {
        const digest = await Claim.verify(pending, grant.claim)
        return grant.owner.sign!({ hash: digest })
      })(),
      { ...options, remaining },
    )
    if (!signature) return
    const controller = new AbortController()
    const abort = () => controller.abort()
    const timer = setTimeout(
      abort,
      Math.max(0, Math.min(remaining(), 2 ** 31 - 1)),
    )
    signal?.addEventListener('abort', abort, { once: true })
    // A submission without a response may have reached Tempo ID, so an approval may follow it.
    lifecycle.send({ type: 'claim.submit' })
    try {
      const receipt = await AccountActions.claim(auth, {
        id: pending.id,
        signal: controller.signal,
        signature,
      }).catch((error: unknown) => {
        // The wait ends at the expiry or the abort, which the loop reads.
        if (controller.signal.aborted) return undefined
        if (error instanceof RequestError && error.reason === 'claim_expired')
          return undefined
        if (transient(error)) return undefined
        throw error
      })
      if (receipt) lifecycle.send({ receipt, type: 'claim.accept' })
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
    }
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
    // A copy, so a change to the returned claim leaves the permissions that `wait` checks the claim
    // transaction against.
    claim:
      claimed &&
      copy({
        ...claimed.claim,
        keyAuthorization: claimed.keyAuthorization,
      }),
    deviceCode: code.device_code,
    expiresIn: code.expires_in,
    interval: interval_code,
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
          /**
           * The address of the Tempo Account that the access key acts for, in place of the one that
           * the access key's own `access` names. Absent for both, a user with several accounts
           * selects one on Tempo ID's page.
           */
          account?: `0x${string}` | undefined
          claim?: undefined
        }
      | {
          /**
           * What the claim's access key, the account's owner key, may do after the claim. Defaults
           * to the instance's default access key: 5 OUSD for a day. An `expiry` defaults to `'1d'`.
           */
          accessKey?: Permissions | undefined
          account?: undefined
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
     * with its response, or after 25 seconds without it.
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
     * The claim that the code request sent, with the key authorization of the owner key, for a
     * program that polls with {@link poll}: the poll's `claim`, and what `Claim.verify` checks a
     * `claim_pending` poll against. It holds no secret. Absent without `claim`.
     */
    claim: Claim.Granted | undefined
    /**
     * The secret code that {@link poll} sends, for a program that polls across processes or
     * requests, such as a server that waits for the user in later requests. Keep it as secret as a
     * token, since its poll returns the approved key authorization.
     */
    deviceCode: string
    /** Seconds from receipt of the code until it expires. */
    expiresIn: number
    /**
     * Seconds to wait between polls, as Tempo ID sets them. Defaults to 5 for a response without a positive
     * finite `interval`, as RFC 8628 sets the default. A `slow_down` adds 5.
     */
    interval: number
    /** The code that the user confirms. */
    userCode: string
    /** Where the user enters the code. */
    verificationUri: string
    /** Where the user approves the code, with the code filled in. */
    verificationUriComplete: string
    /**
     * Resolves with the authorization once the user approves. A denial or expiry rejects the wait,
     * even if the code expired before the wait began. Each poll follows the code response or the
     * last poll by `interval`, so the time before the wait, such as in `onCode`, counts toward it.
     *
     * A monotonic clock times the interval, so a step of the wall clock moves no poll. A later wait
     * of the grant keeps the backoff and each `slow_down`.
     *
     * A poll that fails with a network error, a rate limit, or a server error doubles the wait, up
     * to 8 intervals, until a poll is answered. The poll continues until the code expires. A poll
     * without its response and body for 25 seconds, such as on a connection that died, fails with
     * a network error. A poll without a response by the expiry ends then, and the wait throws
     * `expired_token`. If `options.signal` aborts, it sends no further poll. A poll in flight
     * finishes, and an approval that it carries resolves.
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
 *   when it receives no response and body within 25 seconds. A malformed `funding` throws
 *   `invalid_field` with status 0, before any request.
 * @throws {RequestError} With `server_error` and the HTTP response status, when the code response holds no user
 *   code, verification URI, or positive lifetime. Check the instance's `url`.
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
    device: options.device ?? hostname(),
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
  const { code, status } = await requestCode<{
    expires_in: number
    interval?: number | undefined
    user_code: string
    verification_uri: string
    verification_uri_complete: string
  }>(auth, {
    aborted,
    body,
    message:
      'The funding code request received no response. Check the connection, and request a new code.',
    signal: options.signal,
  })
  DeviceResponse.check(code, {
    fields: ['user_code', 'verification_uri'],
    status,
  })
  return {
    expiresIn: code.expires_in,
    interval: DeviceCode.interval(code.interval),
    userCode: code.user_code,
    verificationUri: code.verification_uri,
    verificationUriComplete: code.verification_uri_complete,
  }
}

export declare namespace fund {
  type Options = {
    /** The chain of the guest account's funds, which the guest request signs. */
    chainId: number
    /**
     * The name that the funding page shows, up to 64 characters. Defaults to the hostname in Node,
     * Bun, and Deno, or `Unknown device`.
     */
    device?: string | undefined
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
 * A grant with `claim` passes `authorize`'s `claim` again, and the owner key as `accessKey`. Once
 * the user approves, the poll returns `claim_pending` with the pending claim, until its signature
 * is submitted: check it with `Claim.verify`, sign the digest that it returns with the owner key,
 * and submit the signature with `Actions.account.claim`. A later poll returns the tokens.
 *
 * @throws {RequestError} With `access_denied`, `expired_token`, or `invalid_grant` when the token
 *   endpoint ends the grant, and for a poll without a decision, as `device.poll` lists them.
 * @throws {RequestError} With `claim_pending`, for a poll without `claim` of an approved grant
 *   with a claim. `claim` holds the pending claim. Poll with `claim` instead.
 * @throws {RequestError} With `server_error` and status 200, for a poll with `claim` whose tokens
 *   name no account, or another account than the claimed one. Their refresh token is revoked.
 *   Start a new grant.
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
  const claim extends poll.Claimed | undefined = undefined,
>(
  auth: Config,
  options: poll.Options<accessKey, claim>,
): Promise<
  poll.ReturnType<
    chainId,
    accessKey extends false ? false : true,
    claim extends undefined ? false : true
  >
> {
  const { claim, deviceCode } = options
  // A grant without an access key carries a challenge unless the caller says otherwise, so an
  // approval without its signature throws.
  const challenged = options.challenged ?? options.accessKey === false
  if (options.accessKey === false)
    return (await request(auth, {
      accessKey: undefined,
      challenged,
      claim,
      deviceCode,
    })) as never
  const signer = AccessKey.own(options.accessKey)
  if (!signer) throw new AccessKey.SignerRequiredError()

  return (await request(auth, {
    accessKey: { material: {}, signer },
    challenged,
    claim,
    deviceCode,
  })) as never
}

export declare namespace poll {
  /** The claim of a grant with `claim`, as `authorize` returns it, of which the poll reads these. */
  type Claimed = Pick<Claim.Granted, 'account' | 'keyAuthorization'>

  type Options<
    accessKey extends AccessKey.own.Options | false =
      | AccessKey.own.Options
      | false,
    claim extends Claimed | undefined = Claimed | undefined,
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
    /**
     * The `claim` that {@link authorize} returned, for a grant with `claim`. The poll then returns
     * `claim_pending`, and its authorization names the claimed account and keeps the claim's key
     * authorization. Absent, a poll of a pending claim throws `claim_pending`.
     */
    claim?: claim
    /** The device code that {@link authorize} returned. */
    deviceCode: string
  }

  type ReturnType<
    chainId extends number = number,
    hasAccessKey extends boolean = true,
    claimed extends boolean = false,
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
    | (claimed extends false
        ? never
        : {
            /**
             * The user approved the code of a grant with `claim`, and the claim waits for the owner
             * key's signature, which `Actions.account.claim` submits after `Claim.verify` checks
             * it. The next poll returns the tokens. Only a poll with `claim` returns it.
             */
            status: 'claim_pending'
            /** The pending claim. */
            claim: Claim.Pending
          })
    | {
        /** The user has not decided. */
        status: 'pending'
        /** Whether Tempo ID answered `slow_down`, so the next poll waits 5 seconds more. */
        slowDown: boolean
      }
}

/**
 * Requests a code from Tempo ID's device authorization endpoint (RFC 8628 §3.1), and returns it with the
 * status of its response. A request without its response and body within `Api.deviceCodeTimeout` throws
 * the error of a request without a response. An abort of `options.signal` rejects with
 * `options.aborted()`.
 */
async function requestCode<code>(
  auth: Config,
  options: requestCode.Options,
): Promise<requestCode.ReturnType<code>> {
  const { aborted, body, message, signal } = options
  // React Native's `AbortSignal` has no `timeout`, so a timer aborts the controller, which also
  // covers the response's body.
  const controller = new AbortController()
  const abort = () => controller.abort()
  if (signal?.aborted) abort()
  signal?.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(abort, Api.deviceCodeTimeout)
  const unanswered = (error: unknown) =>
    new RequestError({ cause: error, code: 'server_error', message, status: 0 })
  try {
    const response = await (auth.fetch ?? fetch)(
      new URL('/device/code', auth.url),
      {
        body,
        headers: { ...Api.formHeaders },
        method: 'POST',
        // A redirect would post the request to another origin.
        redirect: 'manual',
        signal: controller.signal,
      },
    ).catch((error: unknown) => {
      if (signal?.aborted) throw aborted()
      throw unanswered(error)
    })
    const code = await Api.json<code>(response).catch((error: unknown) => {
      // An abort while the body arrives fails the read of the body, which is no network failure.
      if (signal?.aborted) throw aborted()
      // An aborted body reads as empty, so a refusal would keep the status of its headers.
      if (controller.signal.aborted) throw unanswered(error)
      throw error
    })
    return { code, status: response.status }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}

declare namespace requestCode {
  type Options = {
    /** Returns the error of an abort of `signal`. */
    aborted: () => unknown
    /** The form of the request. */
    body: URLSearchParams
    /** The message of the error for a request without a response: the fault, then the fix. */
    message: string
    /** Aborts the request. Absent, only the deadline ends it. */
    signal?: AbortSignal | undefined
  }

  type ReturnType<code> = {
    /** The JSON of the response, which the caller checks. */
    code: code
    /** The HTTP status of the response. */
    status: number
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
): Promise<poll.ReturnType<chainId, hasAccessKey, true>> {
  const { accessKey: resolved, claim, deviceCode, onSend, signal } = options
  // The pending claim of a `claim_pending` refusal, which only a poll with `claim` returns.
  let pending: Claim.Pending | undefined
  // React Native's `AbortSignal` has no `timeout`, so a timer aborts the controller. The timer starts
  // at the fetch, and covers the response's body too.
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const config = answered(auth, {
    controller,
    onSend() {
      onSend?.()
      timer = setTimeout(() => controller.abort(), Api.pollTimeout)
    },
    signal,
  })
  const response = Api.token(config, {
    device_code: deviceCode,
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
  }).finally(() => clearTimeout(timer))
  const body = await response.catch((error: unknown) => {
    // An aborted body reads as empty, so a refusal would keep the status of its headers. The poll has
    // no answer, so the code stays valid, as after a poll without a response.
    if (controller.signal.aborted) throw unanswered(error)
    if (!(error instanceof RequestError) || transient(error)) throw error
    if (error.code === 'authorization_pending' || error.code === 'slow_down')
      return error.code
    // A pending claim without an ID, a digest, or a transaction, which no submission completes,
    // keeps the refusal.
    if (error.reason === 'claim_pending' && claim && error.claim) {
      pending = error.claim
      return 'claim_pending' as const
    }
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
  if (body === 'claim_pending' && pending)
    return { claim: pending, status: 'claim_pending' }
  if (typeof body === 'string')
    return { slowDown: body === 'slow_down', status: 'pending' }

  // `accessKey` decides both the type and the runtime value of the authorization.
  const read = () => {
    if (claim) {
      // A wait approves a claim only after the owner key signed it.
      if (options.handedOver === false)
        throw new RequestError({
          code: 'server_error',
          message:
            'Invalid approval: Tempo ID approved the claim before the owner key signed it. Start a new grant.',
          status: 200,
        })
      // A claim's tokens name the claimed account, and its transaction authorized the owner key, so
      // the authorization keeps the key authorization that the account signed before the claim.
      if (
        typeof body.account !== 'string' ||
        body.account.toLowerCase() !== claim.account.toLowerCase()
      )
        throw new RequestError({
          code: 'server_error',
          message:
            'Invalid account: the response to a claim names no account, or another account than the claimed one. Start a new grant.',
          status: 200,
        })
    }
    return resolved
      ? ApiAccount.authorization<chainId>(
          {
            account: body.account,
            ...(body.challenge_signature
              ? { challenge_signature: body.challenge_signature }
              : {}),
            key_authorization:
              body.key_authorization ?? claim?.keyAuthorization,
            tokens: Api.tokens(body),
          },
          {
            ...resolved,
            challenged: options.challenged,
            clientId: auth.clientId,
            issuer: Api.issuer(auth),
          },
        )
      : Api.withoutAccessKey(
          { ...body, tokens: Api.tokens(body) },
          {
            challenged: options.challenged,
            clientId: auth.clientId,
            issuer: Api.issuer(auth),
          },
        )
  }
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
    claim?: poll.Claimed | undefined
    /** The device code to poll. */
    deviceCode: string
    /**
     * Whether the grant's wait submitted the owner key's signature of the claim, so an approval
     * before it throws. Absent, as for a poll, no approval is refused for it.
     */
    handedOver?: boolean | undefined
    /** Runs as the poll's request leaves, at each fetch. */
    onSend?: (() => void) | undefined
    /** Aborts the wait for the poll's response. Absent, the poll ends only with its response. */
    signal?: AbortSignal | undefined
  }
}

/**
 * Settles with `promise`, or with `undefined` when no time remains, or rejects with `aborted()` once
 * `signal` aborts, so a step of the wait, such as the signature of a claim, never outlasts the code.
 */
function bounded<value>(
  promise: Promise<value>,
  options: {
    aborted: () => unknown
    remaining: () => number
    signal?: AbortSignal | undefined
  },
): Promise<value | undefined> {
  const { aborted, remaining, signal } = options
  return new Promise((resolve, reject) => {
    const settle = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
    }
    const abort = () => {
      settle()
      reject(aborted())
    }
    const timer = setTimeout(
      () => {
        settle()
        resolve(undefined)
      },
      Math.max(0, Math.min(remaining(), 2 ** 31 - 1)),
    )
    // The promise's rejection is handled also after an abort, so it never goes unhandled.
    promise.then(
      (value) => {
        settle()
        resolve(value)
      },
      (error: unknown) => {
        settle()
        reject(error)
      },
    )
    if (signal?.aborted) abort()
    else signal?.addEventListener('abort', abort, { once: true })
  })
}

/**
 * Returns `auth` with a `fetch` that throws `RequestError` with status 0 for a poll without a response,
 * such as offline. Only a fetch that rejects is a poll without a response. `options.signal` aborts
 * the wait for the response. Once the response arrives, the poll is answered, so the read of its body
 * continues until `options.controller` aborts, and an approval that it carries reaches the caller.
 */
function answered(auth: Config, options: answered.Options): Config {
  const { controller, onSend, signal } = options
  return {
    ...auth,
    fetch: ((input, init) => {
      onSend?.()
      // A fetch that throws at once, such as at a fault in its own setup, keeps its error.
      const response = (auth.fetch ?? fetch)(input, {
        ...init,
        signal: controller.signal,
      })
      const abort = () => controller.abort()
      if (signal?.aborted) abort()
      signal?.addEventListener('abort', abort, { once: true })
      return response
        .catch((error: unknown) => {
          throw unanswered(error)
        })
        .finally(() => signal?.removeEventListener('abort', abort))
    }) satisfies typeof fetch,
  }
}

declare namespace answered {
  type Options = {
    /** Aborts each request of the poll, and the read of its response's body. */
    controller: AbortController
    /** Runs as each request leaves. */
    onSend?: (() => void) | undefined
    /** Aborts the wait for each response of the poll. Absent, a request ends only with its response. */
    signal?: AbortSignal | undefined
  }
}

/**
 * Returns the error of a poll without a response or its body, whose `cause` is the platform's error.
 * An error that already has status 0 stays.
 */
function unanswered(error: unknown): RequestError {
  if (error instanceof RequestError && error.status === 0) return error
  return new RequestError({
    cause: error,
    code: 'server_error',
    message:
      'The poll received no response. Check the connection, and poll again.',
    status: 0,
  })
}

/**
 * Returns a deep copy of `value`, whose arrays and plain objects hold only primitives, arrays and
 * plain objects, as a claim does. Hermes has no `structuredClone`, so the copy walks the value.
 */
function copy<value>(value: value): value {
  if (Array.isArray(value)) return value.map(copy) as value
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, copy(item)]),
    ) as value
  return value
}

/**
 * The most intervals that a poll waits after a failed one. Without a limit, the wait grows with the
 * outage, so a code that the user approves after a long outage can expire before the next poll.
 */
const backoffLimit = 8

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
  // With `nodejs_compat`, each Worker's `node:os` returns `localhost`, which names no device.
  if (Node.worker()) return 'Unknown device'
  const process = Reflect.get(globalThis, 'process') as Process | undefined
  const name = process?.getBuiltinModule?.('node:os')?.hostname().trim()
  return name ? name.slice(0, 64) : 'Unknown device'
}

export namespace machines {
  /**
   * The claim's submission and handover, which each wait of one grant shares.
   *
   * | State        | Meaning                                                                         |
   * | ------------ | ------------------------------------------------------------------------------- |
   * | `idle`       | No wait submitted the owner key's signature, so no poll accepts an approval.    |
   * | `submitted`  | A submission may have reached Tempo ID, so a poll accepts an approval.           |
   * | `handedOver` | Tempo ID accepted a submission. `handover` holds the receipt that its expiry names. |
   */
  export const claim = setup({
    actions: {
      /** Holds the receipt of the handover that Tempo ID accepted. */
      setHandover: assign({
        handover: (args) => {
          assertEvent(args.event, 'claim.accept')
          return args.event.receipt
        },
      }),
    },
    types: {
      context: {} as claim.Context,
      events: {} as claim.Event,
    },
  }).createMachine({
    context: { handover: undefined },
    id: 'claim',
    initial: 'idle',
    states: {
      handedOver: {
        on: { 'claim.accept': { actions: 'setHandover' } },
      },
      idle: {
        on: { 'claim.submit': 'submitted' },
      },
      submitted: {
        on: {
          'claim.accept': { actions: 'setHandover', target: 'handedOver' },
        },
      },
    },
  })

  export declare namespace claim {
    /** The values that the states cannot express. */
    type Context = {
      /** The receipt of the handover that Tempo ID accepted. Absent before `handedOver`. */
      handover: AccountActions.claim.ReturnType | undefined
    }

    /** The events of the claim's submission. */
    type Event =
      | {
          /** The receipt that Tempo ID returned for the submission. */
          receipt: AccountActions.claim.ReturnType
          type: 'claim.accept'
        }
      | {
          type: 'claim.submit'
        }

    /** A running claim machine. */
    type Actor = ActorRefFrom<typeof claim>

    /** A snapshot of the claim machine. */
    type Snapshot = SnapshotFrom<typeof claim>
  }

  /** Returns the receipt of the handover that Tempo ID accepted, or `undefined` before it. */
  export function handover(snapshot: claim.Snapshot) {
    return snapshot.context.handover
  }

  /** Returns whether a wait submitted the owner key's signature, so a poll accepts an approval. */
  export function submitted(snapshot: claim.Snapshot) {
    return !snapshot.matches('idle')
  }
}
