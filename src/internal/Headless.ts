/**
 * Authorizes the app after a headless sign-in, for `Actions.email.signIn` and
 * `Actions.passkey.signIn`.
 * @module
 */
import type { Authentication, Types } from 'ox/webauthn'
import { type Config, RequestError, SupersededError } from '../Accounts.js'
import type { Authorization } from './Authorization.js'
import type { WithAccount } from '../Permissions.js'
import * as AccessKey from './AccessKey.js'
import * as Api from './Api.js'
import * as ApiAccount from './ApiAccount.js'
import * as Login from './Login.js'
import { request } from './Request.js'
import * as Signal from './Signal.js'
import type { Tokens } from './Tokens.js'
import * as User from './User.js'

/**
 * A headless authorization, without its access key for a sign-in without `accessKey`, and whether
 * its account can upgrade.
 */
export type Result = (Authorization | Api.WithoutAccessKey) & {
  /**
   * Whether the access key's account is a wallet.tempo passkey's that waits for its upgrade on the access key's
   * chain. The access key signed as the passkey's own account, and `Actions.account.upgrade` with it
   * registers the access key and upgrades the account.
   */
  upgradeAvailable: boolean
}

/**
 * Sends the separate authorization request of a headless sign-in. An authorization for a user
 * other than `userId` throws `session_changed`.
 */
async function authorize(
  auth: Config,
  options: authorize.Options,
): Promise<Result> {
  const { accessKey, challenge, getFn, organization } = options
  const resolved = accessKey ? await AccessKey.resolve(accessKey) : undefined
  const json = request(auth, {
    accessKey: resolved &&
      accessKey && { ...accessKey, account: resolved.signer },
    challenge,
    organization,
  })
  // The access key's lifetime counts from the request, so a slow response leaves it whole.
  const span = lifetime(json)
  // Tempo ID issues the tokens during the request that returns them, so their lifetime counts
  // from its start.
  const { response, sentAt } = await post(auth, {
    getFn,
    json,
    signStep: options.signStep,
    superseded: options.superseded,
  })
  const body = await Api.json<Api.Headless>(response)
  const authorization = await revoking(auth, {
    body,
    fn: () => {
      const authorization = resolved
        ? ApiAccount.authorization(body, {
            ...resolved,
            challenged: challenge !== undefined,
            clientId: auth.clientId,
            issuer: Api.issuer(auth),
            sentAt,
          })
        : Api.withoutAccessKey(body, {
            challenged: challenge !== undefined,
            clientId: auth.clientId,
            issuer: Api.issuer(auth),
            sentAt,
          })
      if (authorization.user.id !== options.userId) throw sessionChanged()
      User.assertOrganization(authorization.user, organization)
      return authorization
    },
  })
  return {
    ...withLifetime(authorization, { lifetime: span }),
    upgradeAvailable: body.upgrade_available === true,
  }
}

declare namespace authorize {
  type Options = prepare.Options & {
    /** Signs the step of this sign-in, checking the current user if its prompt closes. */
    signStep: typeof sign
    /** Returns whether a later change superseded the sign-in, as {@link complete} reads it. */
    superseded?: complete.Options['superseded']
    /** The user that the sign-in verified. */
    userId: string
  }
}

/**
 * Returns the authorization that a sign-in returned in its own response. For a response whose
 * `result` holds none, such as a sign-in that creates the account's passkey first, it calls
 * {@link authorize}. Each refusal is marked `signedIn`. A closed prompt of the passkey step for
 * `options.credential` throws an `AbortError` instead, if `options.user` permits it. A sign-in that
 * `options.superseded` reports throws `SupersededError`, and sends no later `POST /v1/authorize`.
 */
export async function complete(
  auth: Config,
  options: complete.Options,
): Promise<Result> {
  const { accessKey: resolved, body } = options
  // Only the cancellation from this sign-in's ceremony skips the signed-in refusal.
  let aborted: unknown
  const signStep: typeof sign = (config, request) =>
    sign(config, request).catch(async (error: unknown) => {
      const held =
        options.credential !== undefined &&
        (request.step.next.options.publicKey?.allowCredentials ?? []).some(
          (entry) => entry.id === options.credential,
        )
      aborted = await closedStep(error, {
        held,
        user: options.user,
        verified: body.user.id,
      })
      throw aborted ?? error
    })

  try {
    if (body.result.type !== 'authorization')
      return await authorize(auth, {
        ...options.request,
        signStep,
        superseded: options.superseded,
        userId: body.user.id,
      })
    const pending = body.result.authorization
    // A passkey step's tokens come from its own request, which starts after the ceremony.
    const { sentAt, signed } = await (async () => {
      if (!('next' in pending))
        return { sentAt: options.sentAt, signed: pending }
      const { response, sentAt } = await signStep(auth, {
        getFn: options.request.getFn,
        json: options.authorize,
        step: pending,
        superseded: options.superseded,
      })
      return { sentAt, signed: await Api.json<Api.Headless>(response) }
    })()
    const authorization = await revoking(auth, {
      body: signed,
      fn: () => {
        const authorization = resolved
          ? ApiAccount.authorization(signed, {
              ...resolved,
              challenged: options.request.challenge !== undefined,
              clientId: auth.clientId,
              issuer: Api.issuer(auth),
              sentAt,
            })
          : Api.withoutAccessKey(signed, {
              challenged: options.request.challenge !== undefined,
              clientId: auth.clientId,
              issuer: Api.issuer(auth),
              sentAt,
            })
        if (authorization.user.id !== body.user.id) throw sessionChanged()
        User.assertOrganization(
          authorization.user,
          options.request.organization,
        )
        return authorization
      },
    })
    return {
      ...withLifetime(authorization, { lifetime: options.lifetime }),
      upgradeAvailable: signed.upgrade_available === true,
    }
  } catch (error) {
    // The change that superseded the sign-in decides its outcome, whatever failed after it, such as
    // the proof of a redemption, or a prompt that closed while the user was read.
    if (error instanceof SupersededError) throw error
    if (options.superseded?.()) throw new SupersededError()
    if (aborted !== undefined && error === aborted) throw error
    return Api.signedIn(error)
  }
}

export declare namespace complete {
  type Options = {
    /** The access key that the request authorized, or `undefined` without one. */
    accessKey: AccessKey.resolve.ReturnType | undefined
    /** The authorization request that the sign-in sent, which the passkey step repeats. */
    authorize: ReturnType<typeof request>
    /** The sign-in's response. */
    body: {
      /** What the sign-in resolved to. */
      result: Completion
      /** The signed-in user. */
      user: { id: string }
    }
    /**
     * The ID of the passkey whose assertion verified the sign-in, which the device holds. Absent
     * for a sign-in without a passkey, such as with an emailed code.
     */
    credential?: string | undefined
    /**
     * The lifetime of the access key of `authorize`, from {@link prepare}. Absent, the session counts
     * it from the response.
     */
    lifetime?: lifetime.ReturnType
    /** The sign-in's options, for a response whose `result` holds no authorization. */
    request: prepare.Options
    /**
     * Returns whether a later change, such as a sign-out, superseded the sign-in. If it returns
     * `true` before a passkey step's prompt or before a `POST /v1/authorize`, or after a failure,
     * the call throws `SupersededError` and sends no more requests. Absent, no change supersedes
     * the sign-in.
     */
    superseded?: (() => boolean) | undefined
    /**
     * When the sign-in's request started, in milliseconds. The lifetime of the tokens in its
     * response counts from then.
     */
    sentAt: number
    /**
     * The user of the instance's session, or `null` for an instance without a session. A closed
     * passkey step throws an `AbortError` only for this user, or for `null`. Absent, every closed
     * step throws `webauthn_required` with `signedIn`. A callback reads the user after the prompt closes.
     */
    user?:
      | string
      | null
      | (() => Promise<string | null | undefined>)
      | undefined
  }
}

/** The `result` of a sign-in's response, a union on `type`. */
export type Completion =
  | {
      /** The authorization, or the passkey step for a passkey-owned account. */
      authorization: Api.Headless | Step
      /** The sign-in authorized the app's request. */
      type: 'authorization'
    }
  | {
      /** The sign-in continues at a page of Tempo ID. */
      type: 'redirect'
      /** The page's URL. */
      url: string
    }
  | {
      /** The sign-in started a session and authorized no request. */
      type: 'signed_in'
    }

/**
 * Returns the access key, or none without `accessKey`, the authorization request that a sign-in
 * sends, and the access key's lifetime from the request: an emailed-code sign-in with its code, and
 * a passkey sign-in with its options.
 */
export async function prepare(auth: Config, options: prepare.Options) {
  const { accessKey } = options
  const resolved = accessKey ? await AccessKey.resolve(accessKey) : undefined
  const authorize = request(auth, {
    accessKey: resolved &&
      accessKey && { ...accessKey, account: resolved.signer },
    challenge: options.challenge,
    organization: options.organization,
  })
  return { accessKey: resolved, authorize, lifetime: lifetime(authorize) }
}

/**
 * Returns the expiry of the access key that the authorization request `json` names, in Unix seconds,
 * and the seconds from now to it, which a renewal requests again. Returns `undefined` without an
 * access key, or for one that never expires. Call it beside the creation of the request, so the
 * lifetime counts from the request.
 */
export function lifetime(json: lifetime.Request): lifetime.ReturnType {
  const expiry = json.key_authorization?.expiry
  if (!expiry) return undefined
  return { expiry, seconds: expiry - Math.floor(Date.now() / 1000) }
}

export declare namespace lifetime {
  type Request = {
    /** The key authorization request, absent without an access key. */
    key_authorization?: { expiry?: number | undefined } | undefined
  }

  type ReturnType =
    | {
        /** The expiry that the request named, in Unix seconds. */
        expiry: number
        /** The seconds from the request to `expiry`. */
        seconds: number
      }
    | undefined
}

/**
 * Returns `authorization` with the seconds of `options.lifetime` as its access key's `lifetime`, as a
 * redirect records it. An expiry earlier than the request's means that Tempo ID shortened it, so the access
 * key keeps no `lifetime`, and the session counts it from the granted expiry.
 */
export function withLifetime<
  authorization extends Authorization | Api.WithoutAccessKey,
>(authorization: authorization, options: withLifetime.Options): authorization {
  const { lifetime: span } = options
  if (!span || !('accessKey' in authorization)) return authorization
  const { expiry: raw } = authorization.accessKey.keyAuthorization
  const granted = raw != null ? Number(raw) : undefined
  if (!granted || granted < span.expiry) return authorization
  return {
    ...authorization,
    accessKey: { ...authorization.accessKey, lifetime: span.seconds },
  }
}

export declare namespace withLifetime {
  type Options = {
    /** The lifetime that {@link lifetime} read from the request. Absent, the authorization stays as it is. */
    lifetime: lifetime.ReturnType
  }
}

export declare namespace prepare {
  type Options = {
    /**
     * The access key to request, with the app's own access key as `account`, which defaults to a new
     * access key. Without it, the sign-in authorizes no access key.
     */
    accessKey?: WithAccount | undefined
    /**
     * A message, which `challengeSignature` signs as `address`. Without an access key, the
     * signature is over its EIP-191 hash, as `personal_sign` signs it. With one, the key
     * authorization's `witness` binds that hash, and the signature is the key authorization's.
     * A sign-in on the app's page needs the `tempo-id:sign` scope.
     */
    challenge?: string | undefined
    /** Runs the ceremony of the passkey that owns the account. Defaults to `navigator.credentials.get`. */
    getFn?: Authentication.sign.Options['getFn'] | undefined
    /**
     * The organization ID, `org_` and 24 base62 characters, whose member signs in. Needs the `openid`
     * scope. Absent, the request names no organization.
     */
    organization?: string | undefined
  }
}

/**
 * Reads the JSON response of a sign-in that carried the authorization request. A refusal with the
 * `Tempo-Id-Signed-In` header came after the session started, so it is marked `signedIn`. A
 * `rejected` refusal before it names `options.redirectUri` in its message, since the app never
 * passed that redirect URI.
 *
 * A success response that is no sign-in, such as the JSON of a proxy, throws `server_error` with the
 * status of the response. Without the header, the user may not be signed in, so that error keeps the
 * session.
 */
export async function read<value>(
  response: Response,
  options: read.Options = {},
): Promise<value> {
  const { redirectUri } = options
  try {
    const body = await Api.json<value>(response)
    if (!answers(body))
      throw new RequestError({
        code: 'server_error',
        message:
          "Invalid response: the sign-in response holds no result or no user. Check the instance's `url`, then sign in again.",
        status: response.status,
      })
    return body
  } catch (error) {
    if (response.headers.get('Tempo-Id-Signed-In') === 'true')
      return Api.signedIn(error)
    if (
      !redirectUri ||
      !(error instanceof RequestError) ||
      error.reason !== 'rejected'
    )
      throw error
    throw new RequestError({
      cause: error,
      code: error.code,
      field: error.field,
      message: `${error.message} The request named ${redirectUri}, the default redirect URI, since the instance has no \`redirectUri\`. If the app did not register it, pass \`redirectUri\`, one of the app's registered redirect URIs.`,
      meta: error.meta,
      reason: error.reason,
      status: error.status,
      uri: error.uri,
    })
  }
}

export declare namespace read {
  type Options = {
    /**
     * The redirect URI of the authorization request where the instance has no `redirectUri`, such
     * as the root of the page's origin. Absent where the instance names one.
     */
    redirectUri?: string | undefined
  }
}

/**
 * Returns whether `body` is the response of a sign-in: the `result` with its `user`, or the email step
 * of a passkey without a user. A body that holds tokens is one too, so the caller reads it, and
 * revokes the tokens of a malformed one.
 */
function answers(body: unknown) {
  if (typeof body !== 'object' || body === null) return false
  const { next, result, user } = body as {
    next?: { link?: unknown; type?: unknown } | null | undefined
    result?:
      | {
          authorization?: { tokens?: unknown } | null | undefined
          type?: unknown
        }
      | null
      | undefined
    user?: { id?: unknown } | null | undefined
  }
  if (result?.authorization?.tokens) return true
  if (next?.type === 'email' && typeof next.link === 'string') return true
  return typeof result?.type === 'string' && typeof user?.id === 'string'
}

/**
 * Sends `POST /v1/authorize` with `json`. For a request with an access key, on a page that runs passkey
 * ceremonies, it requests the passkey step, signs it with {@link sign}, and returns the repeated
 * request's response. Otherwise it returns the response of the one request. `sentAt` is the start
 * of the request that returned the response.
 */
export async function post(
  auth: Config,
  options: post.Options,
): Promise<post.ReturnType> {
  const { getFn, json, passkey = true, signStep = sign, superseded } = options
  const sentAt = Date.now()
  // The states of the page's handoffs take the session that a handoff's finish kept pending.
  const headers = { ...(await redemption(auth)), ...Login.header(auth.url) }
  // A change during the proof of the redemption also sends no request.
  if (superseded?.()) throw new SupersededError()
  const response = await send(auth, {
    headers,
    json: {
      ...json,
      ...(passkey && steps(json, { getFn }) ? { passkey: true } : {}),
    },
    path: '/v1/authorize',
  })
  if (!response.ok) return { response, sentAt }
  // A successful response is the authorization or the step, which Tempo ID's schema validates. A
  // body that does not arrive throws `server_error` with status 0, as an unanswered request does.
  const body = await Api.json<Api.Headless | Step>(response.clone())
  if (!('next' in body)) return { response, sentAt }
  const signed = await signStep(auth, { getFn, json, step: body, superseded })
  if (signed.response.ok) return signed
  // A session that ended during the ceremony reads as a missing session, as on the first request.
  // Any other refusal, such as `webauthn_rejected`, which also has status 401, throws its reason.
  const refused = (await signed.response
    .clone()
    .json()
    .catch(() => ({}))) as Partial<Api.ErrorBody>
  if (refused.reason !== 'session_required') await Api.json(signed.response)
  return signed
}

export declare namespace post {
  type Options = {
    /** Runs the ceremony of the passkey that owns the account. Defaults to `navigator.credentials.get`. */
    getFn?: Authentication.sign.Options['getFn'] | undefined
    /** The authorization request. */
    json: globalThis.ReturnType<typeof request>
    /** Whether a passkey-owned account signs the access key on the page. Defaults to `true`. */
    passkey?: boolean | undefined
    /** Signs the returned step; a sign-in checks its own credential on cancellation. */
    signStep?: typeof sign | undefined
    /**
     * Returns whether a later change superseded the request's sign-in. If it does, the call throws
     * `SupersededError` before each request and prompt. Absent, nothing supersedes it.
     */
    superseded?: (() => boolean) | undefined
  }

  type ReturnType = sign.ReturnType
}

/**
 * Posts one request of a headless sign-in or a passkey registration, and returns its response once
 * the body arrived. A request without a response after `Api.authorizeTimeout` throws `server_error`
 * with status 0, and the message of `Api.answered` if `auth` comes from it. The deadline covers one
 * request, so a passkey prompt between two requests never counts.
 */
export async function send(auth: Config, options: send.Options) {
  // React Native's `AbortSignal` has no `timeout`, so a timer aborts the controller.
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Api.authorizeTimeout)
  try {
    const { path, ...request } = options
    const response = await Api.post(auth, path, {
      ...request,
      signal: controller.signal,
    })
    // The timer covers the body too. A body that fails here fails again for the caller's read, whose
    // error names it. A transport can drop the abort once the headers arrived, such as Expo's on
    // iOS, so the deadline ends this wait itself.
    const read = await Signal.abortable(
      response
        .clone()
        .arrayBuffer()
        .then(
          () => true,
          () => true,
        ),
      { signal: controller.signal },
    ).catch(() => false)
    if (read) return response
    if (response.ok) {
      const error = new RequestError({
        code: 'server_error',
        message: Api.missingBody,
        status: 0,
      })
      // The `Tempo-Id-Signed-In` header reports a started session, so the error is marked `signedIn`,
      // as in `read`. Only the verification routes send it, so an error of the options has no mark.
      if (response.headers.get('Tempo-Id-Signed-In') === 'true')
        return Api.signedIn(error)
      throw error
    }
    // A refusal keeps its HTTP status, as for a body that ended.
    return new Response(null, {
      headers: [...response.headers],
      status: response.status,
    })
  } catch (error) {
    // The abort is the deadline's, not the user's, so no `AbortError` leaves the call.
    if (!controller.signal.aborted || error instanceof RequestError) throw error
    throw new RequestError({
      cause: error,
      code: 'server_error',
      message:
        'The authorization received no response. Check the connection, then authorize again.',
      status: 0,
    })
  } finally {
    clearTimeout(timer)
  }
}

export declare namespace send {
  type Options = {
    /** `omit` sends no session cookie. Defaults to `include`. */
    credentials?: 'include' | 'omit' | undefined
    /** The request's headers, such as the DPoP proof of the redemption. */
    headers?: Record<string, string> | undefined
    /** The request's body, such as the authorization request. */
    json: object
    /** The path of Tempo ID's API, such as `/v1/authorize`. */
    path: string
  }
}

/**
 * Throws an `AbortError` for a ceremony that the user closed, as for a closed dialog, or that the
 * browser refused while another ceremony of the page is pending, else the ceremony's error. The
 * browser rejects a closed or timed-out prompt with a `NotAllowedError`, which ox wraps. The
 * `AbortError` holds ox's error as its `cause`. It is an `Error`, since Hermes has no
 * `DOMException`.
 */
export function closed(error: unknown): never {
  throw closedError(error) ?? error
}

/** Returns the cancellation of a closed or pending prompt, not of an unrelated refusal. */
function closedError(error: unknown) {
  const cause = (
    error as
      | { cause?: { message?: unknown; name?: unknown } | undefined }
      | undefined
  )?.cause
  const name = cause?.name
  if (name === 'NotAllowedError' || name === 'AbortError')
    return Object.assign(new Error('The user closed the passkey prompt.'), {
      cause: error,
      name: 'AbortError',
    })
  return pendingError(error)
}

/**
 * Returns the `AbortError` of a ceremony that the browser refused while another ceremony of the page
 * is pending, or `undefined` for any other error. It holds `error` as its `cause`.
 */
function pendingError(error: unknown) {
  const cause = (
    error as
      | { cause?: { message?: unknown; name?: unknown } | undefined }
      | undefined
  )?.cause
  const name = cause?.name
  // The browser runs one ceremony at a time. Chromium refuses another with an `OperationError`, and
  // earlier releases with an `InvalidStateError`, whose message names the pending request. The
  // pending prompt continues, so the app ignores the refusal as it ignores a closed prompt.
  if (
    (name === 'OperationError' || name === 'InvalidStateError') &&
    typeof cause?.message === 'string' &&
    /\bpending\b/i.test(cause.message)
  )
    return Object.assign(
      new Error(
        'Another passkey prompt is pending on the page. Complete or close it, then try again.',
      ),
      { cause: error, name: 'AbortError' },
    )
}

/**
 * Returns the `AbortError` of a step whose ceremony the browser refused while another prompt of the
 * page is pending, else `error`. A failure of the step's request keeps its own error.
 */
export function pendingStep(error: unknown) {
  if (!(error instanceof RequestError) || error.reason !== 'webauthn_required')
    return error
  return pendingError(error.cause) ?? error
}

/**
 * A closed step of the sign-in credential can keep the session. Decide against the current user
 * after the prompt closes; other errors need no session read and keep the original refusal.
 */
export async function closedStep(error: unknown, options: closedStep.Options) {
  if (
    !options.held ||
    !(error instanceof RequestError) ||
    error.reason !== 'webauthn_required'
  )
    return undefined
  const abort = closedError(error.cause)
  if (!abort) return undefined
  try {
    const user =
      typeof options.user === 'function' ? await options.user() : options.user
    return user === null || user === options.verified ? abort : undefined
  } catch {
    // An unreadable session cannot establish that the prompt belonged to the current user.
    return undefined
  }
}

export declare namespace closedStep {
  type Options = {
    /** Whether the options of the step allow the credential used for sign-in. */
    held: boolean
    /** The current session user, read only for a closed prompt of the sign-in credential. */
    user?: complete.Options['user']
    /** The user verified by the sign-in. */
    verified: string
  }
}

/**
 * Signs the options of the passkey `step` with the passkey on the page, and repeats
 * `POST /v1/authorize` with the assertion and the step's expiry. Returns that response, and the
 * start of its request, after the ceremony, as `sentAt`. A failed
 * ceremony, such as a dismissed prompt or a passkey that this device does not hold, throws
 * `webauthn_required`, so the app can authorize through a redirect.
 */
export async function sign(
  auth: Config,
  options: sign.Options,
): Promise<sign.ReturnType> {
  const { getFn, json, step, superseded } = options
  const { Authentication } = await import('./WebAuthn.js')
  // The check follows the load of the module, so a change during it shows no prompt.
  if (superseded?.()) throw new SupersededError()
  const deserialized = Authentication.deserializeOptions(step.next.options)
  const signed = await Authentication.sign(
    // ox reads `getFn` beside request options at runtime, which its types admit only beside a challenge.
    getFn ? ({ ...deserialized, getFn } as never) : deserialized,
  ).catch((error: unknown) => {
    // A ceremony that ends after the change, such as one that the change refused, sent nothing.
    if (superseded?.()) throw new SupersededError()
    throw new RequestError({
      cause: error,
      code: 'interaction_required',
      message:
        "Passkey ceremony failed: the account's passkey did not sign the access key on this page. Authorize through a redirect, whose approval page signs it.",
      reason: 'webauthn_required',
      status: 0,
    })
  })
  const assertion = Authentication.serializeResponse(signed)
  // Tempo ID issues the tokens during this request, so their lifetime counts from after the ceremony.
  const sentAt = Date.now()
  // A change during the proof of the redemption also sends no request.
  const headers = await redemption(auth)
  if (superseded?.()) throw new SupersededError()
  // The step's expiry keeps the digest that the passkey signed, in place of a new default. A step
  // without one signs an access key that never expires, which an expiry of 0 requests.
  const response = await send(auth, {
    headers,
    json: {
      ...json,
      ...(json.key_authorization
        ? {
            key_authorization: {
              ...json.key_authorization,
              expiry: step.expiry ?? 0,
            },
          }
        : {}),
      passkey: { assertion },
    },
    path: '/v1/authorize',
  })
  return { response, sentAt }
}

export declare namespace sign {
  type Options = {
    /** Runs the passkey's ceremony. Defaults to `navigator.credentials.get`. */
    getFn?: Authentication.sign.Options['getFn'] | undefined
    /** The authorization request that returned the step. */
    json: globalThis.ReturnType<typeof request>
    /** The passkey step. */
    step: Step
    /**
     * Returns whether a later change superseded the step's sign-in. If it does, the call throws
     * `SupersededError` before the prompt, after the prompt, and before the request. Absent,
     * nothing supersedes it.
     */
    superseded?: (() => boolean) | undefined
  }

  type ReturnType = {
    /** The response of the request that sent the assertion, or of the one request. */
    response: Response
    /**
     * When that request started, in milliseconds. The lifetime of the tokens in its response counts
     * from then.
     */
    sentAt: number
  }
}

/**
 * Returns whether a request asks for the passkey step: it carries an access key or a challenge, and
 * the page runs passkey ceremonies, through `getFn` or `navigator.credentials`.
 */
export function steps(
  json: ReturnType<typeof request>,
  options: Pick<post.Options, 'getFn'>,
) {
  if (!json.key_authorization && json.challenge === undefined) return false
  return (
    options.getFn !== undefined ||
    globalThis.navigator?.credentials !== undefined
  )
}

/** The passkey step of a headless authorization, which the page signs before it repeats the request. */
export type Step = {
  /**
   * The access key's expiry in Unix seconds, as Tempo ID filled or the request named it, which the
   * repeated request sends. 0, or absent, for an access key that never expires.
   */
  expiry?: number | undefined
  /** The next action: the passkey signs. */
  next: {
    /** The options for `navigator.credentials.get()`, whose challenge is the access key's digest. */
    options: Types.CredentialRequestOptions<true>
    /** The kind of action. */
    type: 'webAuthn'
  }
}

/**
 * Returns the DPoP proof of the code's redemption, for an instance with a DPoP key. Tempo ID
 * redeems the code of `POST /v1/authorize`, and of a sign-in that carries the authorization, at its
 * token endpoint in process, so the proof names `POST /oauth2/token`.
 */
export function redemption(auth: Config) {
  return Api.dpop(auth, { method: 'POST', path: '/oauth2/token' })
}

/**
 * Returns what `options.fn` returns for the authorization `options.body`. If `fn` refuses the authorization, such as
 * one without the challenge's signature or for another user, no session holds its tokens, so it
 * revokes the refresh token first, and then rethrows.
 */
export async function revoking<value>(
  auth: Config,
  options: revoking.Options<value>,
): Promise<value> {
  const { body, fn } = options
  try {
    return fn()
  } catch (error) {
    // A response that the refusal names as malformed can hold no tokens.
    const tokens = body.tokens as
      | Partial<Api.TokenResponse & Tokens>
      | undefined
    const refreshToken = tokens?.refreshToken ?? tokens?.refresh_token
    // A failed revocation leaves a refresh token that nothing holds, so the refusal stays the error.
    if (typeof refreshToken === 'string')
      await Api.revoke(auth, { refreshToken }).catch(() => undefined)
    throw error
  }
}

declare namespace revoking {
  type Options<value> = {
    /** The response that holds the authorization and its tokens. */
    body: Pick<Api.Headless, 'tokens'>
    /** Reads the authorization, and throws its refusal. */
    fn: () => value
  }
}

/** The refusal of an authorization whose user is not the sign-in's, after another sign-in replaced it. */
export function sessionChanged() {
  return new RequestError({
    code: 'invalid_request',
    message:
      'Session changed: another sign-in replaced this one before the authorization. Sign in again.',
    reason: 'session_changed',
    status: 409,
  })
}
