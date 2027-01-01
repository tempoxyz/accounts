/**
 * Calls Tempo ID's API, and reads its responses into what the actions return.
 * @module
 */
import { Base64, Bytes, Hash } from 'ox'
import {
  type ActorRefFrom,
  assertEvent,
  assign,
  createActor,
  not,
  type SnapshotFrom,
  setup,
} from 'xstate'
import type { KeyAuthorization } from 'ox/tempo'
import type * as Accounts from '../Accounts.js'
import { RequestError } from '../Accounts.js'
import type * as AccessKey from './AccessKey.js'
import type { Authorization } from './Authorization.js'
import * as Callback from './Callback.js'
import * as Claim from './Claim.js'
import * as ClientId from './ClientId.js'
import * as Dpop from './Dpop.js'
import * as Signal from './Signal.js'
import type * as TempoAccount from './TempoAccount.js'
import type { Tokens } from './Tokens.js'
import type { User } from './User.js'
import * as User_ from './User.js'

/** The message of a success response whose body does not arrive, such as on a dropped connection. */
export const missingBody =
  'The response ended before its body arrived. Check the connection, then retry the request.'

function redirect(response: Response) {
  return (
    response.type === 'opaqueredirect' ||
    Math.trunc(response.status / 100) === 3
  )
}

/**
 * Returns the account's signature of the request's challenge from Tempo ID's response, as
 * `challengeSignature`, with the account that signed as `address`, or nothing for a request without
 * a challenge. Throws `server_error` for a request with a challenge whose response carries no
 * signature, so a sign-in never succeeds without the proof that it asked for.
 */
export function challengeSignature(
  body: {
    account?: `0x${string}` | undefined
    challenge_signature?: `0x${string}` | undefined
  },
  options: challengeSignature.Options = {},
): { address?: `0x${string}`; challengeSignature?: `0x${string}` } {
  if (body.account && body.challenge_signature)
    return {
      address: body.account,
      challengeSignature: body.challenge_signature,
    }
  if (options.challenged)
    throw new RequestError({
      code: 'server_error',
      message:
        'Missing challenge signature in the response to a request with a challenge. Update Tempo ID, or sign in without the challenge.',
      signedIn: true,
      status: 200,
    })
  return {}
}

export declare namespace challengeSignature {
  type Options = {
    /** Whether the request sent a challenge, whose signature the response must carry. Defaults to `false`. */
    challenged?: boolean | undefined
  }
}

/** What the headless API returns for an authorization. */
export type Headless = {
  /**
   * The Tempo Account the access key acts for, or that signed the challenge, present for a request
   * with either.
   */
  account?: AccessKey.AccessKey['account'] | undefined
  /** The account's signature of the request's challenge, serialized. */
  challenge_signature?: `0x${string}` | undefined
  /** The signed key authorization, in RPC format, present for a request with an access key. */
  key_authorization?: KeyAuthorization.Rpc | undefined
  /**
   * The user's Tempo Accounts on the chain of the access key, the account that the access key acts
   * for first. Present in the response of `POST /v1/authorize` to a request with an access key.
   */
  tempo?: readonly TempoAccountResponse[] | undefined
  /** The issued tokens, raw from the token endpoint or already read into `Tokens`. */
  tokens: TokenResponse | Tokens
  /**
   * The kind of authorization. Always `tokens`, since a headless request sends no code challenge,
   * so Tempo ID redeems the code.
   */
  type: 'tokens'
  /** Present when the access key's account waits for its upgrade, so the access key signed as its own. */
  upgrade_available?: true | undefined
}

/**
 * Reads a JSON response, and throws a {@link RequestError} for a refusal. A success response
 * without JSON, such as a page of a proxy, throws `server_error`. A success response whose body
 * does not arrive, such as on a dropped connection, throws `server_error` with status 0.
 */
export async function json<value = unknown>(
  response: Response,
  options: { tokenEndpoint?: boolean | undefined } = {},
): Promise<value> {
  // A request to the issuer sets `redirect: 'manual'`, so a redirect ends it here. React
  // Native's `fetch` ignores the option and follows the redirect, so this check never runs there.
  if (redirect(response)) {
    // The refusal needs only the headers, so it waits for no cancel, which can last as long as the
    // body of a copied response. A cancel that fails changes nothing.
    void response.body?.cancel().catch(() => undefined)
    throw new RequestError({
      code: 'redirect_refused',
      message:
        "Refused redirect: the request goes only to the issuer's origin. Set `url` to the issuer's origin.",
      // The issuer did not answer the request, as a browser's opaque redirect reports. Status 0 keeps a
      // refused revocation unanswered in every runtime, so a sign-out does not treat its token as revoked.
      // The code tells it from a network error, since a retry meets the same redirect.
      status: 0,
    })
  }

  // A body that does not arrive is no answer, so retries and transient checks see status 0.
  const text = await response.text().catch(() => undefined)
  if (text === undefined && response.ok)
    throw new RequestError({
      code: 'server_error',
      message: missingBody,
      status: 0,
    })

  // Some refusals, such as the CSRF check's, return plain text. Every success returns JSON. The
  // parser's error can quote the body, which can hold a token, so the error has no `cause`.
  const body = (() => {
    try {
      return JSON.parse(text ?? '') as value & Partial<ErrorBody>
    } catch {
      return undefined
    }
  })()
  if (!response.ok)
    throw error(body ?? {}, { ...options, status: response.status })
  if (body === undefined)
    throw new RequestError({
      code: 'server_error',
      message:
        "Invalid response: the success response holds no JSON. Check the instance's `url`, then retry the request.",
      status: response.status,
    })
  return body
}

/**
 * Returns whether `error` is the refusal of a redirect that {@link json} throws. Only that refusal has
 * status 0 with the code `redirect_refused`, since an error response from the server keeps its own
 * status, so a server that sends the code in its body does not pass as a refused redirect.
 */
export function redirectRefused(error: unknown): boolean {
  return (
    error instanceof RequestError &&
    error.code === 'redirect_refused' &&
    error.status === 0
  )
}

/**
 * Returns the list that the JSON of a success response holds under `options.field`. Throws
 * `server_error` with `options.status` for a body without it, such as from a proxy at the instance's
 * `url`. The refusal quotes none of the response.
 */
export function list<value>(
  body: unknown,
  options: list.Options,
): readonly value[] {
  const { field, status } = options
  const value = (body as Record<string, unknown> | null)?.[field]
  if (Array.isArray(value)) return value
  throw new RequestError({
    code: 'server_error',
    message: `Invalid response: the response holds no list of \`${field}\`. Check the instance's \`url\`, then retry the request.`,
    status,
  })
}

export declare namespace list {
  type Options = {
    /** The member of the body that holds the list. */
    field: string
    /** The HTTP status of the response. */
    status: number
  }
}

/** An OAuth error response, with Tempo ID's extension members. */
export type ErrorBody = {
  /** The pending claim of `claim_pending`, or the fresh one of `claim_expired`. */
  claim?: Claim.PendingResponse | undefined
  /** The OAuth error code, which `reason` determines. */
  error: string
  /** The fault and its fix. Its wording may change. */
  error_description?: string | undefined
  /** The errors page, at the refusal's `reason`. */
  error_uri?: string | undefined
  /** The request field at fault, as a dotted path. */
  field?: string | undefined
  /** The values the refusal compared. Base units are decimal strings. */
  meta?: Readonly<Record<string, number | string>> | undefined
  /** A stable name for the refusal. The issuer's own errors carry none. */
  reason?: RequestError.Reason | undefined
  /** Whether the refusal followed the user's sign-in, as a backend's `POST /callback` answers. */
  signed_in?: boolean | undefined
}

/**
 * Returns a {@link RequestError} for an OAuth error response, or a refusal without a body. A gateway
 * in front of Tempo ID can answer with an object in `error`, such as `{ code, message }`. That is no
 * OAuth error code, so the refusal has `server_error`, and its message names the status.
 *
 * Only a refusal of the token endpoint, also one that Tempo ID's page posts to the dialog, infers an
 * organization refusal from the description. Passkey
 * registration relies on the absence of a reason to keep a credential after an uncertain failure.
 */
export function error(
  body: Partial<ErrorBody>,
  options: { status: number; tokenEndpoint?: boolean | undefined },
) {
  const code = typeof body.error === 'string' ? body.error : undefined
  const description =
    typeof body.error_description === 'string'
      ? body.error_description
      : undefined
  const refusal =
    options.tokenEndpoint &&
    code === 'invalid_grant' &&
    body.reason === undefined
      ? Callback.organizationRefusal(description)
      : undefined

  return new RequestError({
    // A malformed claim, such as one without an ID, is dropped, so no submission follows it.
    claim: Claim.fromResponse(body.claim),
    code: code ?? 'server_error',
    field: body.field ?? refusal?.field,
    message:
      description ?? code ?? `Request failed with status ${options.status}.`,
    meta: body.meta ?? refusal?.meta,
    reason: body.reason ?? refusal?.reason,
    signedIn: body.signed_in === true,
    status: options.status,
    uri: body.error_uri,
  })
}

/**
 * Posts JSON to Tempo ID's API with the session cookie, and any other `headers`. With
 * `credentials: 'omit'`, the request sends no cookie, as a route that an access token authenticates
 * needs, since its CORS response admits any origin without credentials.
 */
export function post(
  auth: Accounts.Config,
  path: string,
  options: {
    credentials?: 'include' | 'omit' | undefined
    headers?: Record<string, string> | undefined
    json: unknown
    /** Aborts the request, such as at a deadline. */
    signal?: AbortSignal | undefined
  },
) {
  return (auth.fetch ?? fetch)(new URL(path, auth.url), {
    body: JSON.stringify(options.json),
    credentials: options.credentials ?? 'include',
    headers: { ...options.headers, 'content-type': 'application/json' },
    method: 'POST',
    // A redirect would send the body, such as a code or the client authentication, to another origin.
    redirect: 'manual',
    ...(options.signal ? { signal: options.signal } : {}),
  })
}

/**
 * Returns `auth` with a `fetch` that throws {@link RequestError} with status 0 and `message`
 * when `fetch` throws synchronously or rejects, or when `timeout` ends before the response. The
 * original error is its `cause`. A caller after the user signs in, such as the code exchange, marks
 * the error `signedIn` itself.
 */
export function answered(
  auth: Accounts.Config,
  options: answered.Options,
): Accounts.Config {
  return {
    ...auth,
    fetch: (async (input, init) => {
      const { timeout } = options
      // React Native's `AbortSignal` has no `timeout`, so a timer aborts the controller.
      const controller =
        timeout === undefined ? undefined : new AbortController()
      const timer = controller && setTimeout(() => controller.abort(), timeout)
      let message = options.message
      try {
        const request = (auth.fetch ?? globalThis.fetch)(
          input,
          controller ? { ...init, signal: controller.signal } : init,
        )
        if (!controller) return await request

        // A custom fetch may not forward the signal. Bound both waits independently of it.
        const { signal } = controller
        const response = await Signal.abortable(request, { signal })
        // Only json cancels a redirect body. A clone would keep the stream open.
        if (redirect(response)) return response

        // The timer covers the body too. A body that fails here fails again at the caller's read,
        // whose error describes it.
        message = missingBody
        // A fetch without streams, such as React Native's, already holds the whole body.
        if (!response.body) return response
        // A custom fetch can return a body that is no web stream, such as Node's. Its clone stops at
        // the buffer of the unread branch, so the body moves to a new response.
        if (typeof response.body.getReader !== 'function') {
          const text = await Signal.abortable(response.text(), {
            signal,
          }).catch(() => undefined)
          if (text !== undefined)
            return new Response(text || null, {
              headers: [...response.headers],
              status: response.status,
            })
          // The read used the body, so the caller's read fails at once.
          return response
        }
        const reader = response.clone().body!.getReader()
        const cancel = () => {
          // Each branch waits for the other. Neither cancel may delay the deadline.
          void reader.cancel().catch(() => undefined)
          void response.body?.cancel().catch(() => undefined)
        }
        // A fetch can resolve as the signal aborts, after which no listener runs.
        if (signal.aborted) cancel()
        else signal.addEventListener('abort', cancel, { once: true })
        try {
          while (!signal.aborted) {
            const chunk = await reader.read().catch(() => undefined)
            if (!chunk || chunk.done) break
          }
        } finally {
          signal.removeEventListener('abort', cancel)
          reader.releaseLock()
        }
        // The caller's read of a canceled body fails at once. json then reports a success with status 0
        // and a refusal with its HTTP status, and the caller still reads the sign-in header.
        return response
      } catch (error) {
        throw new RequestError({
          cause: error,
          code: 'server_error',
          message,
          status: 0,
        })
      } finally {
        clearTimeout(timer)
      }
    }) satisfies typeof globalThis.fetch,
  }
}

export declare namespace answered {
  type Options = {
    /** The message of the error for a request without a response: the fault, then the fix. */
    message: string
    /**
     * Milliseconds that each request waits for its response and body. Absent, a stalled request
     * waits as long as the runtime does.
     */
    timeout?: number | undefined
  }
}

/**
 * The header that names the media type of a form body. A browser and Node add it to a
 * `URLSearchParams` body, but Expo's `fetch` on Android sends none, so each form request names it.
 * Tempo ID's `/oauth2/par`, for example, reads no form without it. The value is the browser's own,
 * which starts no CORS preflight.
 */
export const formHeaders = {
  'content-type': 'application/x-www-form-urlencoded;charset=UTF-8',
} as const

/**
 * Returns the client authentication fields of the instance: a new client assertion, the client
 * secret, or none for a public app. The issuer, Tempo ID's URL, is the assertion's `aud`, which
 * every endpoint accepts.
 */
export async function clientAuthentication(
  auth: Accounts.Config,
): Promise<Record<string, string>> {
  if (auth.clientAssertion)
    return {
      client_assertion: await auth.clientAssertion({
        audience: auth.issuer ? issuer(auth) : auth.url.replace(/\/+$/, ''),
        clientId: auth.clientId,
      }),
      client_assertion_type: clientAssertionType,
    }
  if (auth.clientSecret) return { client_secret: auth.clientSecret }
  return {}
}

/**
 * Milliseconds that a read of the Tempo Account waits for its response and body, so a stalled read
 * settles, and wagmi's `connect` and `reconnect` leave their pending states. The next call reads the
 * account again. The deadline is as long as {@link exchangeTimeout}, so a slow answer still arrives.
 */
export const accountTimeout = 25_000

/**
 * Milliseconds that each `POST /v1/authorize`, and each request of a passkey sign-in or
 * registration, waits for its response and body. A stalled authorization thus settles, and a page
 * that renews its session leaves `pending` or `reauthorizing`. The request can issue tokens, so the
 * deadline is as long as {@link exchangeTimeout}, and a slow answer still arrives.
 */
export const authorizeTimeout = 25_000

/**
 * Milliseconds that the request of a device code waits for its response and body, so a stalled request
 * settles, and a CLI reports the failure. The deadline is as long as {@link exchangeTimeout}, so a slow
 * answer still arrives.
 */
export const deviceCodeTimeout = 25_000

/**
 * Milliseconds that each request of an emailed-code sign-in waits for its response and body, so a
 * stalled request settles, and the app's form accepts another try. The request can issue tokens, so
 * the deadline is as long as {@link exchangeTimeout}, and a slow answer still arrives.
 */
export const emailTimeout = 25_000

/**
 * Milliseconds after its fetch that a code exchange waits for its response and body, so a stalled
 * request settles, and the callback's page leaves `pending`. The code is single-use, so an exchange
 * that ends after Tempo ID redeemed the code cannot be retried. The deadline is as long as
 * {@link refreshTimeout}, so a slow answer still arrives.
 */
export const exchangeTimeout = 25_000

/** Milliseconds that a sign-out's logout waits for its response, so a stalled request settles. */
export const logoutTimeout = 10_000

/**
 * Milliseconds after its fetch that a pushed authorization request waits for its response and body, so
 * a stalled push settles, and the app offers the sign-in again. The deadline is as long as
 * {@link exchangeTimeout}, so a slow answer still arrives.
 */
export const parTimeout = 25_000

/**
 * Milliseconds after its fetch that a poll of a device code waits for its response and body, so a poll
 * on a connection that died settles, and the next poll redeems the code. An approval redeems the code
 * once, so the deadline is as long as {@link exchangeTimeout}, and a slow answer still arrives.
 */
export const pollTimeout = 25_000

/**
 * Milliseconds after the first attempt's fetch until which each attempt of the session's refresh
 * waits for its response, so a stalled request settles, and the refresh releases the session's lock,
 * which a sign-out waits for. Within the 30 seconds in which a rotated token returns the same tokens,
 * a slow answer still arrives.
 */
export const refreshTimeout = 25_000

/** Milliseconds that a revocation waits for a response, so a stalled request settles. */
export const revokeTimeout = 10_000

/**
 * Milliseconds that an authorization's check of the browser's Tempo ID session waits for its
 * response, so a stalled check settles, and a page that restores its session leaves `pending`.
 */
export const sessionTimeout = 10_000

/**
 * Revokes a refresh token at `/oauth2/revoke` (RFC 7009), with the app's client authentication. A
 * revocation without a response, such as offline, throws `Accounts.RequestError` with status 0. One
 * still without a response after {@link revokeTimeout} resolves, since it can have reached Tempo ID.
 * On a page, the request outlives the page's unload when `keepalive` is `true`.
 */
export async function revoke(
  auth: Accounts.Config,
  options: {
    /**
     * Whether the request outlives the page's unload. Defaults to `false`. Only a token that no
     * store keeps, nor sends again, sets `true`, since the unload skips the store's update after the
     * answer, and a second revocation counts as a reuse. The page's keepalive quota, which other
     * uploads can fill, can reject such a request before it is sent.
     */
    keepalive?: boolean | undefined
    refreshToken: string
  },
): Promise<void> {
  const body = new URLSearchParams({
    client_id: auth.clientId,
    token: options.refreshToken,
    token_type_hint: 'refresh_token',
    ...(await clientAuthentication(auth)),
  })
  // React Native's `AbortSignal` has no `timeout`, so a timer aborts the controller. The timer covers
  // the response's body too, so a refusal whose body stalls settles, and it stops once the
  // revocation settles, so it never keeps a process alive.
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), revokeTimeout)
  try {
    // Only a fetch that rejects is a revocation without a response. A fault before it, such as in
    // the client assertion, keeps its own error.
    const send = (keepalive: boolean) =>
      (auth.fetch ?? fetch)(new URL('/oauth2/revoke', auth.url), {
        body,
        // A session cookie fails the issuer's origin check, and the revocation needs none.
        credentials: 'omit',
        headers: { ...formHeaders },
        ...(keepalive ? { keepalive: true } : {}),
        method: 'POST',
        // A redirect would send the refresh token and the client authentication to another origin.
        redirect: 'manual',
        signal: controller.signal,
      })
    // A page that unloads, such as at a redirect sign-in after the sign-out, cancels its other
    // requests. The browser still sends this one, so Tempo ID revokes the refresh token that the
    // store no longer holds.
    const keepalive = options.keepalive === true && !!page()
    // The page's keepalive quota, which other uploads can fill, can reject the request before it is
    // sent. It is never sent again here, since a rejection can also follow a revocation that reached
    // Tempo ID, so it counts as one without an answer, which a later sign-out sends again.
    const response = await send(keepalive).catch((error: unknown) => {
      // A revocation that the timer aborts can have reached Tempo ID, and a second revocation of a
      // rotated token counts as a reuse, which can revoke the app's tokens on the user's other
      // devices. It counts as answered, as one that a page's unload aborts does.
      if (controller.signal.aborted) return undefined
      throw new RequestError({
        cause: error,
        code: 'server_error',
        message:
          'The revocation received no response. Check the connection, and sign out again.',
        status: 0,
      })
    })
    if (!response) return
    if (response.ok) {
      await response.body?.cancel()
      return
    }
    // An aborted body reads as empty, so the refusal keeps its status.
    await json(response)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * A JWT segment: unpadded base64url (RFC 7515 §2). The check runs before a decode, whose padding
 * strip takes quadratic time on a long run of `=` that another character follows.
 */
const segment = /^[\w-]*$/

/** The `client_assertion_type` of a JWT assertion (RFC 7523 §2.2). */
const clientAssertionType =
  'urn:ietf:params:oauth:client-assertion-type:jwt-bearer'

/**
 * Returns the headers that send `accessToken` to `url`: the `DPoP` scheme and a new proof for a
 * DPoP token (RFC 9449 §7.1), and the Bearer scheme otherwise. The token's own `cnf` decides, so a
 * Bearer token from before the instance held a key still works. With `tempoId`, the proof names the
 * URL's path at Tempo ID's issuer, as Tempo ID checks it. Throws `invalid_dpop_proof` for a
 * DPoP token that the instance's key does not bind, which every API refuses, as {@link checkBound}
 * does, so the caller sends no request.
 */
export async function tokenHeaders(
  auth: Accounts.Config,
  options: {
    accessToken: string
    method: string
    nonce?: string | undefined
    /**
     * The request goes to a route of Tempo ID. An app's own URL, such as of `session.fetch`, never
     * sets it, also at the origin of `url`.
     */
    tempoId?: boolean | undefined
    url: string | URL
  },
): Promise<Record<string, string>> {
  const { accessToken, method, nonce, url } = options
  checkBound(auth, { accessToken })
  if (!auth.dpop || !bound(accessToken))
    return { authorization: `Bearer ${accessToken}` }
  return {
    authorization: `DPoP ${accessToken}`,
    dpop: await Dpop.proof(auth.dpop, {
      accessToken,
      // Tempo ID's own routes refuse a fast clock's `iat`, and other APIs keep their own window.
      issuer:
        options.tempoId === true ||
        new URL(url).origin === new URL(auth.url).origin,
      method,
      nonce,
      // Tempo ID compares `htu` with its public issuer, which `url` can reach at another address.
      url: options.tempoId ? issuerUrl(auth, new URL(url).pathname) : url,
    }),
  }
}

/**
 * Returns `pathname` at Tempo ID's issuer. A `pathname` that starts with `//` stays a path, and
 * never names another host.
 */
function issuerUrl(auth: Accounts.Config, pathname: string) {
  return new URL(`${issuer(auth)}${pathname}`)
}

/**
 * Reads an error parameter (RFC 9110 §11.2). A comma in a quoted value never
 * starts another parameter. Without an error, the caller can inspect the body.
 */
function challengeError(response: Response, expected: string) {
  const header = response.headers.get('www-authenticate') ?? ''
  const delimiters = /[",]/g
  const quotedDelimiters = /["\\]/g
  let found = false
  let scheme: string | undefined
  let start = 0
  while (start < header.length) {
    const index = delimiters.test(header)
      ? delimiters.lastIndex - 1
      : header.length
    if (header[index] === '"') {
      // Skip quoted pairs and commas until the closing quote.
      quotedDelimiters.lastIndex = index + 1
      while (quotedDelimiters.test(header)) {
        if (header[quotedDelimiters.lastIndex - 1] === '"') break
        quotedDelimiters.lastIndex++
      }
      if (!quotedDelimiters.lastIndex) break
      delimiters.lastIndex = quotedDelimiters.lastIndex
      continue
    }
    const part = header.slice(start, index).trim()
    start = index + 1
    // A parameter continues the last challenge. Only a scheme starts a new one, even
    // when the parameter has spaces before its equals sign.
    const challenge = /^([!#$%&'*+.^_\x60|~\w-]+)(?:[ \t]+(?=[^= \t])|$)/.exec(
      part,
    )
    if (challenge) scheme = challenge[1]!.toLowerCase()
    if (expected === 'use_dpop_nonce' && scheme !== 'dpop') continue
    const parameter = part.slice(challenge?.[0].length ?? 0)
    const prefix = /^error[ \t]*=[ \t]*/i.exec(parameter)
    if (!prefix) continue
    const match = /^(?:"((?:[^"\\]|\\.)*)"|([!#$%&'*+.^_\x60|~\w-]+))$/.exec(
      parameter.slice(prefix[0].length),
    )
    if (match) {
      found = true
      const value = match[2] ?? match[1]!.replace(/\\(.)/g, '$1')
      if (value.toLowerCase() === expected) return true
    }
  }
  return found ? false : undefined
}

/**
 * Returns the nonce that the response requires in the next DPoP proof: the `DPoP-Nonce` header of
 * a status 401 with a `DPoP` challenge that names `use_dpop_nonce` (RFC 9449 §9).
 * Permits spaces and tabs around the challenge separator (RFC 9110 §11.2).
 * Returns `undefined` for any other response.
 */
export function dpopNonce(response: Response) {
  if (response.status !== 401) return undefined
  if (!challengeError(response, 'use_dpop_nonce')) return undefined
  return response.headers.get('dpop-nonce') || undefined
}

/**
 * Returns the headers of a request that sends an access token: the headers of `init`, without its
 * `DPoP` header, and with `tokenHeaders`, which {@link tokenHeaders} returns. A Bearer request sends
 * no proof, so a proof in `init` never reaches the API beside it.
 */
export function requestHeaders(
  init: HeadersInit | undefined,
  options: requestHeaders.Options,
): Headers {
  const headers = new Headers(init)
  headers.delete('dpop')
  for (const [name, value] of Object.entries(options.tokenHeaders))
    headers.set(name, value)
  return headers
}

export declare namespace requestHeaders {
  type Options = {
    /** The headers that send the access token, as {@link tokenHeaders} returns them. */
    tokenHeaders: Readonly<Record<string, string>>
  }
}

/** The statuses of a redirect that `fetch` follows (Fetch standard, "redirect status"). */
const redirectStatuses = new Set([301, 302, 303, 307, 308])

/** The redirects that {@link tokenFetch} follows before it throws, as `fetch` does. */
const redirectsLimit = 20

/** The values of `Referrer-Policy` (Referrer Policy, "referrer policy"). */
const referrerPolicies = new Set<string>([
  'no-referrer',
  'no-referrer-when-downgrade',
  'origin',
  'origin-when-cross-origin',
  'same-origin',
  'strict-origin',
  'strict-origin-when-cross-origin',
  'unsafe-url',
])

/**
 * The hash algorithms of integrity metadata, from the weakest to the strongest, with their names in
 * Web Crypto (Subresource Integrity, "get the strongest metadata from set").
 */
const integrityAlgorithms = [
  ['sha256', 'SHA-256'],
  ['sha384', 'SHA-384'],
  ['sha512', 'SHA-512'],
] as const

/**
 * Sends a request that holds the headers of an access token, which {@link requestHeaders} returns,
 * and follows its redirects as `fetch` does (Fetch standard, "HTTP-redirect fetch"). A redirect to
 * another origin drops the `Authorization`, `Cookie`, `DPoP`, and `Proxy-Authorization` headers.
 * Some runtimes keep them, such as Workers before the compatibility date 2025-09-01.
 *
 * If the caller sets `init.referrer` or `init.referrerPolicy`, the `Referrer-Policy` of a redirect
 * applies to the requests after it. Each request keeps the referrer that the request before it sent.
 * The `init.integrity` metadata applies only to the final response. After a redirect, the final
 * response has `redirected` set.
 *
 * With `sign`, a redirect to the same origin replaces the headers that `sign` returns, such as a
 * new `DPoP` proof for the URL and method of the next request (RFC 9449 §4.3). Only a request that
 * still holds its `DPoP` header calls `sign`, so no hop after one to another origin sends the
 * access token.
 *
 * In a page, the browser follows the redirects, since `manual` hides `Location`. Each request then
 * sends the first request's headers. An `init.redirect` other than `follow` goes to `fn` as it is.
 *
 * Returns the response, and whether the API of `url` sent it. A redirect to another origin drops the
 * proof, so a `DPoP-Nonce` header after it names no nonce of the API. After redirects that `fn`
 * follows itself, as in a page, the response counts as the API's: its URL can be of a host that
 * `fn` sends the API's requests to, and a dropped nonce fails each request, while a wrong one costs
 * one more.
 *
 * @throws {TypeError} For a redirect to a URL other than `http:` or `https:`, to a URL with a
 * username or password, to another origin with `init.mode` `same-origin`, or after 20 redirects.
 * Also for a final response whose body matches no hash of `init.integrity`.
 */
export async function tokenFetch(
  fn: typeof globalThis.fetch,
  options: tokenFetch.Options,
): Promise<tokenFetch.ReturnType> {
  const { init, url } = options
  if ((init.redirect ?? 'follow') !== 'follow' || page() !== undefined)
    return {
      answered: true,
      method: init.method,
      response: await fn(url, init),
    }

  // A redirect response never matches the metadata of the final response.
  const { integrity, ...rest } = init
  // Workers refuse a `referrerPolicy`, so a request sends one only if the caller did.
  const referring =
    init.referrer !== undefined || init.referrerPolicy !== undefined
  const headers = new Headers(init.headers)
  let body = init.body ?? null
  let method = init.method
  let referrer = init.referrer
  let referrerPolicy = init.referrerPolicy
  let current = url
  // Whether each redirect stayed at the origin of the request.
  let same = true
  for (let redirects = 0; ; redirects++) {
    const response = await fn(current, {
      ...rest,
      body,
      headers,
      method,
      redirect: 'manual',
      ...(referrer !== undefined ? { referrer } : {}),
      ...(referrerPolicy !== undefined ? { referrerPolicy } : {}),
    })
    const location = response.headers.get('location')
    const changes =
      (response.status === 303 && method !== 'GET' && method !== 'HEAD') ||
      ((response.status === 301 || response.status === 302) &&
        method === 'POST')
    // A stream body reads once, so the call returns the redirect that would send it again.
    if (
      !redirectStatuses.has(response.status) ||
      location === null ||
      (!changes && !resendable(body))
    )
      return {
        answered: same,
        method,
        response: await final(response, {
          integrity,
          redirected: redirects > 0,
        }),
      }
    void response.body?.cancel().catch(() => undefined)
    // The message never names the URL: its userinfo, query, or fragment can hold a token.
    const next = (() => {
      try {
        return new URL(location, current)
      } catch {
        throw new TypeError(
          'Invalid redirect: the location is malformed. Send the request to the final URL.',
        )
      }
    })()
    if (next.protocol !== 'http:' && next.protocol !== 'https:')
      throw new TypeError(
        'Invalid redirect: the location is not an http or https URL. Send the request to the final URL.',
      )
    if (redirects === redirectsLimit)
      throw new TypeError(
        'Too many redirects: the request stopped after 20. Send the request to the final URL.',
      )
    // A URL with a username or password fails to construct a request.
    if (next.username !== '' || next.password !== '')
      throw new TypeError(
        'Invalid redirect: the location holds a username or password. Send the request to the final URL without them.',
      )
    if (init.mode === 'same-origin' && next.origin !== url.origin)
      throw new TypeError(
        'Invalid redirect: the location is at another origin, and the mode is same-origin. Send the request to the final URL, or set `mode` to `cors`.',
      )

    if (changes) {
      body = null
      method = 'GET'
      for (const name of [
        'content-encoding',
        'content-language',
        'content-location',
        'content-type',
      ])
        headers.delete(name)
    }
    if (next.origin !== current.origin) {
      same = false
      for (const name of [
        'authorization',
        'cookie',
        'dpop',
        'proxy-authorization',
      ])
        headers.delete(name)
    }
    // A DPoP proof names one URL and method, and an API accepts each proof once, so the next request
    // at the same origin sends a new one. After a hop to another origin, the request holds no proof,
    // and no later hop restores the access token.
    else if (options.sign && headers.has('dpop'))
      for (const [name, value] of Object.entries(
        await options.sign({
          method,
          nonce: response.headers.get('dpop-nonce') || undefined,
          url: next,
        }),
      ))
        headers.set(name, value)
    if (referring) {
      // The referrer that a request sends is the referrer of the next (Fetch standard, "main
      // fetch"), so a later policy never restores what an earlier policy removed.
      if (referrer !== undefined)
        referrer = sentReferrer(referrer, {
          policy: referrerPolicy ?? '',
          url: current,
        })
      // The last known value of the header applies (Referrer Policy, "parse a referrer policy").
      referrerPolicy =
        response.headers
          .get('referrer-policy')
          ?.split(',')
          .map((token) => token.trim())
          .reverse()
          .find((token): token is ReferrerPolicy =>
            referrerPolicies.has(token),
          ) ?? referrerPolicy
    }
    current = next
  }
}

export declare namespace tokenFetch {
  type Init = RequestInit & {
    /** The request's headers, with the access token, as {@link requestHeaders} returns them. */
    headers: Headers
    /** The request's method, in upper case. */
    method: string
  }

  type Options = {
    /** The request's options, with the headers of the access token. */
    init: Init
    /**
     * Returns the headers of the access token for a request after a redirect to the same origin,
     * such as a new `DPoP` proof for its method and URL. Absent, each request sends the headers of
     * `init`.
     */
    sign?:
      | ((options: {
          method: string
          /** The `DPoP-Nonce` header of the redirect, or `undefined` if it has none. */
          nonce: string | undefined
          url: URL
        }) => Promise<Record<string, string>>)
      | undefined
    /** The URL of the request. */
    url: URL
  }

  type ReturnType = {
    /** Whether `tokenFetch` followed no redirect to another origin. */
    answered: boolean
    /**
     * The method of the last request, such as `GET` after a 303 to a `POST`. After redirects that
     * `fn` follows itself, the method of the first request.
     */
    method: string
    /** The final response. */
    response: Response
  }
}

/**
 * Returns the final response of {@link tokenFetch}, with `redirected` set after a redirect. With
 * `integrity`, reads the body, and returns a copy with the same body, URL, and status
 * (Subresource Integrity, "do bytes match metadataList").
 *
 * @throws {TypeError} If the body matches no hash of the strongest algorithm in `integrity`.
 */
async function final(
  response: Response,
  options: final.Options,
): Promise<Response> {
  const { integrity, redirected } = options

  const hashes = (integrity ?? '').split(/\s+/).flatMap((token) => {
    // An option follows `?`, and the algorithm ends at the first `-`.
    const [value = ''] = token.split('?')
    const index = value.indexOf('-')
    const strength = integrityAlgorithms.findIndex(
      ([name]) => name === value.slice(0, index).toLowerCase(),
    )
    if (index < 0 || strength < 0) return []
    // The digest can be in Base64 or URL-safe Base64.
    const digest = value
      .slice(index + 1)
      .replace(/-/g, '+')
      .replace(/_/g, '/')
      .replace(/=+$/, '')
    return [{ digest, strength }]
  })
  // Metadata without a known algorithm matches any body.
  const strength = Math.max(-1, ...hashes.map((hash) => hash.strength))
  const algorithm = integrityAlgorithms[strength]
  if (algorithm === undefined) {
    if (!redirected) return response
    return keep(response, { redirected: true })
  }

  const bytes = new Uint8Array(await response.arrayBuffer())
  const digest = Base64.fromBytes(
    new Uint8Array(await crypto.subtle.digest(algorithm[1], bytes)),
    { pad: false },
  )
  if (
    !hashes.some((hash) => hash.strength === strength && hash.digest === digest)
  )
    throw new TypeError(
      'Integrity mismatch: the response body matches no hash of `integrity`. Set `integrity` to a hash of the final response body.',
    )

  const copy = new Response(response.body === null ? null : bytes, response)
  return keep(copy, {
    redirected: redirected || response.redirected,
    type: response.type,
    url: response.url,
  })
}

/**
 * Sets `properties` on `response`, and on every response its `clone()` returns, since a clone
 * copies only the response's internal state.
 */
function keep(
  response: Response,
  properties: Partial<Pick<Response, 'redirected' | 'type' | 'url'>>,
): Response {
  const clone = response.clone.bind(response)
  for (const [name, value] of Object.entries(properties))
    Object.defineProperty(response, name, { configurable: true, value })
  Object.defineProperty(response, 'clone', {
    configurable: true,
    value: () => keep(clone(), properties),
  })
  return response
}

declare namespace final {
  type Options = {
    /** The integrity metadata of the request, such as `sha256-…`. Absent, no hash applies. */
    integrity: string | undefined
    /** Whether the request followed a redirect. */
    redirected: boolean
  }
}

/**
 * Returns the referrer that a request to `options.url` sends under `options.policy`, or `''` for
 * none (Referrer Policy, "determine request's referrer"). An empty policy is
 * `strict-origin-when-cross-origin`. A `referrer` that is not an `http:` or `https:` URL returns
 * as it is.
 */
function sentReferrer(referrer: string, options: sentReferrer.Options): string {
  const { policy, url } = options

  const source = (() => {
    try {
      return new URL(referrer)
    } catch {
      return undefined
    }
  })()
  if (source?.protocol !== 'http:' && source?.protocol !== 'https:')
    return referrer
  source.username = ''
  source.password = ''
  source.hash = ''
  const origin = `${source.origin}/`
  const full = source.href.length > 4096 ? origin : source.href
  const same = source.origin === url.origin
  const downgrade = trustworthy(source) && !trustworthy(url)

  switch (policy) {
    case 'no-referrer':
      return ''
    case 'no-referrer-when-downgrade':
      return downgrade ? '' : full
    case 'origin':
      return origin
    case 'origin-when-cross-origin':
      return same ? full : origin
    case 'same-origin':
      return same ? full : ''
    case 'strict-origin':
      return downgrade ? '' : origin
    case 'unsafe-url':
      return full
    default:
      if (same) return full
      return downgrade ? '' : origin
  }
}

declare namespace sentReferrer {
  type Options = {
    /** The referrer policy of the request. */
    policy: ReferrerPolicy
    /** The URL of the request. */
    url: URL
  }
}

/**
 * Returns whether `url` is potentially trustworthy (Secure Contexts): an `https:` URL, or a URL of
 * a loopback host.
 */
function trustworthy(url: URL) {
  if (url.protocol === 'https:') return true
  return (
    url.hostname === 'localhost' ||
    url.hostname.endsWith('.localhost') ||
    url.hostname === '[::1]' ||
    /^127\.\d+\.\d+\.\d+$/.test(url.hostname)
  )
}

/**
 * Returns the URL of the page or the worker that runs the instance, or `undefined` outside a
 * browser, such as in Node or React Native. A `location` getter that throws, as in Deno without
 * `--location`, counts as no page.
 */
export function page(): string | undefined {
  // A worker has a `location` but no `document`. React Native has neither.
  if (typeof document === 'undefined' && !('WorkerGlobalScope' in globalThis))
    return undefined
  try {
    return globalThis.location?.href
  } catch {
    return undefined
  }
}

/**
 * Returns whether the instance runs in a page or a worker of a browser without `BroadcastChannel`,
 * such as Safari before 15.4. Another tab's sign-out then sends no message, so an access key reads
 * the stored session before it signs. A server runtime has no page, so it returns `false` there.
 */
export function unheard() {
  return typeof BroadcastChannel === 'undefined' && page() !== undefined
}

/**
 * Returns whether `session.get` with `reauthorize: true` authorizes the browser's Tempo ID session
 * for `config`: a first-party app on a page, or outside a page with a web `redirectUri`.
 */
export function reauthorizes(
  config: Pick<Accounts.Config, 'clientId' | 'redirectUri'>,
): boolean {
  // A third-party app signs in only on an approval page.
  if (ClientId.thirdParty(config.clientId)) return false
  if (page() !== undefined) return true
  // Outside a page, only a redirect URI with a web origin can serve as the redirect URI.
  return (
    config.redirectUri !== undefined && !Callback.native(config.redirectUri)
  )
}

/**
 * Returns whether `page` is on Tempo ID's own scheme and host, such as Tempo ID's own pages. Only there
 * the `Lax` session cookie reaches Tempo ID for certain. A site depends on the public suffix list, and
 * on any frame around the page, which only the browser knows.
 */
export function sameHost(
  auth: Pick<Accounts.Config, 'url'>,
  options: sameHost.Options,
): boolean {
  const own = new URL(auth.url)
  const url = new URL(options.page)
  return url.protocol === own.protocol && url.hostname === own.hostname
}

export declare namespace sameHost {
  type Options = {
    /** The URL of the page or the worker, as {@link page} returns it. */
    page: string
  }
}

/** Returns whether the access token `token` is a DPoP token, whose `cnf` names a key. */
export function bound(token: string) {
  return jkt(token) !== undefined
}

/**
 * Returns when Tempo ID issued the access token `token`, its `iat` in seconds, or `undefined` for a
 * token without it.
 */
export function issuedAt(token: string) {
  try {
    const payload = token.split('.')[1] ?? ''
    if (!segment.test(payload)) return undefined
    const claims = JSON.parse(Base64.toString(payload)) as { iat?: unknown }
    return typeof claims.iat === 'number' ? claims.iat : undefined
  } catch {
    // A token that does not decode names no time.
    return undefined
  }
}

/**
 * Returns the lifetime of the access token `token`, its `exp` after its `iat`, in milliseconds, or
 * `undefined` for a token without both claims.
 */
export function lifetime(token: string) {
  try {
    const payload = token.split('.')[1] ?? ''
    if (!segment.test(payload)) return undefined
    const claims = JSON.parse(Base64.toString(payload)) as {
      exp?: unknown
      iat?: unknown
    }
    if (typeof claims.exp !== 'number' || typeof claims.iat !== 'number')
      return undefined
    return (claims.exp - claims.iat) * 1000
  } catch {
    // A token that does not decode has no known lifetime.
    return undefined
  }
}

/** Returns the thumbprint of the DPoP key that binds the access token `token`, or `undefined` for any other token. */
export function jkt(token: string) {
  try {
    const payload = token.split('.')[1] ?? ''
    if (!segment.test(payload)) return undefined
    const claims = JSON.parse(Base64.toString(payload)) as {
      cnf?: { jkt?: unknown } | undefined
    }
    return typeof claims.cnf?.jkt === 'string' ? claims.cnf.jkt : undefined
  } catch {
    // A token that does not decode is no DPoP token, and the issuer refuses it.
    return undefined
  }
}

/**
 * Returns the ID of the Tempo ID session that issued the access token `token`, its `sid`, or
 * `undefined` for a token without one.
 */
export function sessionId(token: string) {
  try {
    const payload = token.split('.')[1] ?? ''
    if (!segment.test(payload)) return undefined
    const claims = JSON.parse(Base64.toString(payload)) as { sid?: unknown }
    return typeof claims.sid === 'string' ? claims.sid : undefined
  } catch {
    // A token that does not decode names no session.
    return undefined
  }
}

/**
 * Returns the sorted unique string `aud` entries of a JWT access token, or `undefined` when the
 * token does not decode as a JWT or carries no string `aud` claim.
 */
export function audience(token: string): readonly string[] | undefined {
  try {
    const payload = token.split('.')[1] ?? ''
    if (!segment.test(payload)) return undefined
    const claims = JSON.parse(Base64.toString(payload)) as { aud?: unknown }
    const entries = [claims.aud]
      .flat()
      .filter((entry): entry is string => typeof entry === 'string')
    if (entries.length === 0) return undefined
    return [...new Set(entries)].sort()
  } catch {
    return undefined
  }
}

/**
 * Returns whether two access tokens name the same `aud` entries. Two tokens that neither decode
 * with a string `aud` claim match.
 */
export function sameAudience(
  token: string,
  options: sameAudience.Options,
): boolean {
  const left = audience(token)
  const right = audience(options.other)
  if (left === undefined && right === undefined) return true
  if (left === undefined || right === undefined) return false
  if (left.length !== right.length) return false
  return left.every((entry, index) => entry === right[index])
}

export declare namespace sameAudience {
  type Options = {
    /** The other access token to compare against. */
    other: string
  }
}

/**
 * Returns the audiences outside Tempo ID of an access token as `resource`, so a new grant requests
 * them again. Adds the token's `scope` if it holds scopes beyond the instance's, such as an API's
 * own. Returns `{}` for a token of Tempo ID alone, or one that does not decode.
 */
export function grant(
  auth: Pick<Accounts.Config, 'scope' | 'url'>,
  token: string,
): grant.ReturnType {
  try {
    const payload = token.split('.')[1] ?? ''
    if (!segment.test(payload)) return {}
    const claims = JSON.parse(Base64.toString(payload)) as {
      aud?: unknown
      iss?: unknown
      scope?: unknown
    }
    // The audience also names Tempo ID's userinfo endpoint, which is no resource, on its public
    // origin (`iss`), which `url` may not match.
    const origin = new URL(
      typeof claims.iss === 'string' ? claims.iss : auth.url,
    ).origin
    const resource = [claims.aud]
      .flat()
      .filter(
        (entry): entry is string =>
          typeof entry === 'string' && new URL(entry).origin !== origin,
      )
    if (resource.length === 0) return {}

    // A grant without its `resource` issues tokens that the API refuses, also without an API's own
    // scopes. Only scopes beyond the instance's go in `scope`, since the grant adds the instance's.
    const own = new Set(auth.scope.split(' '))
    if (
      typeof claims.scope !== 'string' ||
      claims.scope.split(' ').every((entry) => !entry || own.has(entry))
    )
      return { resource }
    return { resource, scope: claims.scope }
  } catch {
    // A token that does not decode holds no audience or scopes to request again.
    return {}
  }
}

export declare namespace grant {
  type ReturnType = {
    /** The token's audiences outside Tempo ID. */
    resource?: readonly string[] | undefined
    /** The token's scopes, separated by spaces. Absent if the token holds only the instance's. */
    scope?: string | undefined
  }
}

/**
 * Milliseconds past a token's `exp` before `expired` returns `true`. A verifier accepts a token up
 * to 60 seconds past `exp`, so a device clock that runs fast keeps the token as long.
 */
const expirySkew = 60_000

/** The most bytes of a refused response's body that `refusesToken` reads. */
/** The most APIs that one {@link refusals} record holds, so a page that calls many paths keeps a bounded record. */
const refusalsLimit = 32

const refusalBodyLimit = 64 * 1_024

/** The most milliseconds that `refusesToken` waits for a refused response's body. */
const refusalBodyTimeout = 2_000

/**
 * Returns whether the JWT `token` names an `exp` that passed more than `expirySkew` ago. A token
 * without one that decodes returns `false`, so the caller still sends it, and the issuer or API
 * decides.
 */
export function expired(token: string) {
  try {
    const payload = token.split('.')[1] ?? ''
    if (!segment.test(payload)) return false
    const { exp } = JSON.parse(Base64.toString(payload)) as { exp?: unknown }
    return typeof exp === 'number' && exp * 1_000 + expirySkew <= Date.now()
  } catch {
    return false
  }
}

/**
 * Returns whether the response refuses its request's access token: status 401, with a
 * `WWW-Authenticate` challenge that names `invalid_token` (RFC 6750 §3.1).
 * Permits spaces and tabs around the challenge separator (RFC 9110 §11.2). Without a readable
 * challenge that holds an `error`, a JSON body whose `error` is `invalid_token` refuses it too,
 * such as `Response.json({ error: 'invalid_token' }, { status: 401 })`, and so does a JSON-RPC
 * error whose `data.reason` is `invalid_token`, as the relay route answers. The read takes a clone, so
 * the caller still reads the body. A body larger than 64 KiB, or one that does not end in 2 seconds,
 * does not refuse the access token, so a slow body never holds the caller.
 */
export async function refusesToken(response: Response) {
  if (response.status !== 401) return false
  // A page reads no header of a cross-origin response that the API does not expose, but it reads
  // the body. A challenge without `error`, such as `Bearer resource_metadata="…"`, leaves the
  // decision to the body.
  const challenge = challengeError(response, 'invalid_token')
  if (challenge !== undefined) return challenge
  if (!/\bjson\b/i.test(response.headers.get('content-type') ?? ''))
    return false
  const body = await readBody(response)
  if (typeof body !== 'object' || body === null) return false
  const { error } = body as { error?: unknown }
  if (error === 'invalid_token') return true
  // The relay route answers a JSON-RPC error, which names the refusal in `data.reason`.
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { data?: { reason?: unknown } | null }).data?.reason ===
      'invalid_token'
  )
}

/**
 * Reads the JSON body of a clone of `response`, up to `refusalBodyLimit` bytes and for `refusalBodyTimeout`
 * milliseconds. Returns `undefined` for a body that is larger, slower, or not JSON. The cancel of
 * the reader is not awaited, since the cancel of a clone settles only with its other branch.
 */
async function readBody(response: Response): Promise<unknown> {
  // A fetch without streams, such as the polyfill of React Native, holds the whole body already.
  if (!response.body) {
    // React Native's AbortSignal has no `timeout`, so a timer bounds the wait.
    const text = await new Promise<string | undefined>((resolve) => {
      const timer = setTimeout(() => resolve(undefined), refusalBodyTimeout)
      // The executor settles the outer promise, so it awaits none.
      void response
        .clone()
        .text()
        .then(resolve, () => resolve(undefined))
        .finally(() => clearTimeout(timer))
    })
    if (text === undefined) return undefined
    if (new TextEncoder().encode(text).byteLength > refusalBodyLimit)
      return undefined
    try {
      // React Native can keep the byte order mark that TextDecoder strips from a stream.
      return JSON.parse(text.replace(/^\uFEFF/, '')) as unknown
    } catch {
      return undefined
    }
  }

  // Reading a clone pulls the shared source, so the caller still reads the body.
  const reader = response.clone().body?.getReader()
  if (!reader) return undefined

  let cut = false
  const cancel = () => {
    cut = true
    // The cancel settles only with the other branch of the clone. Its result does not matter.
    void reader.cancel().catch(() => {})
  }
  const timer = setTimeout(cancel, refusalBodyTimeout)
  const decoder = new TextDecoder()
  let size = 0
  let text = ''
  try {
    while (!cut) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > refusalBodyLimit) cancel()
      else text += decoder.decode(value, { stream: true })
    }
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
  if (cut) return undefined

  try {
    return JSON.parse(text + decoder.decode())
  } catch {
    return undefined
  }
}

/**
 * Returns whether a request body reads the same at a second send: absent, a string, a `Blob`, an
 * `ArrayBuffer` or a view of one, `FormData`, or `URLSearchParams`. A `Blob` can be an object with its
 * members, such as a `File` of `expo-file-system`. A stream or an iterable reads once.
 */
export function resendable(body: RequestInit['body']) {
  if (
    body === undefined ||
    body === null ||
    typeof body === 'string' ||
    body instanceof Blob ||
    body instanceof ArrayBuffer ||
    ArrayBuffer.isView(body) ||
    body instanceof FormData ||
    body instanceof URLSearchParams
  )
    return true

  // An iframe has its own constructors. The native getters check the body itself, unlike
  // a string tag, which a stream can also supply.
  try {
    Reflect.get(ArrayBuffer.prototype, 'byteLength', body)
    return true
  } catch {
    // Not an ArrayBuffer.
  }
  try {
    if (typeof Reflect.get(Blob.prototype, 'size', body) === 'number')
      return true
  } catch {
    // Not a Blob of the runtime.
  }

  // Expo's `fetch` also sends an object that implements `Blob` without its constructor, such as a
  // `File` of `expo-file-system`. Only a `Blob` has `slice`, so a `Response`, which reads once,
  // does not pass.
  const { arrayBuffer, size, slice } = body as Partial<Blob>
  return (
    typeof arrayBuffer === 'function' &&
    typeof size === 'number' &&
    typeof slice === 'function'
  )
}

/**
 * Throws `invalid_dpop_proof` for a DPoP token that the instance's `dpop` key does not bind: the
 * instance holds no key, or another key. Tempo ID and APIs refuse each request with such a token,
 * so the caller sends none.
 */
export function checkBound(
  auth: Accounts.Config,
  options: { accessToken: string },
) {
  if (!unbound(auth, options)) return
  throw new RequestError({
    code: 'invalid_dpop_proof',
    message: auth.dpop
      ? 'Invalid DPoP key: another DPoP key binds the access token. Set `dpop` to the key that bound it, or sign in again.'
      : 'Missing DPoP key: a DPoP key binds the access token. Set `dpop` to the key that bound it, or sign in again.',
    reason: 'invalid_dpop_proof',
    status: 400,
  })
}

/**
 * Returns whether the access token `accessToken` is a DPoP token that the instance's `dpop` key does
 * not bind: the instance holds no key, or another key.
 */
export function unbound(
  auth: Accounts.Config,
  options: { accessToken: string },
) {
  const bound = jkt(options.accessToken)
  if (bound === undefined) return false
  return !auth.dpop || bound !== Dpop.thumbprint(auth.dpop)
}

/**
 * Returns the `DPoP` header of a request to `path` with the instance's DPoP key, or no header
 * without one. The proof names `path` at Tempo ID's issuer, as Tempo ID checks it.
 */
export async function dpop(
  auth: Accounts.Config,
  options: { accessToken?: string | undefined; method: string; path: string },
): Promise<Record<string, string>> {
  if (!auth.dpop) return {}
  return {
    dpop: await Dpop.proof(auth.dpop, {
      accessToken: options.accessToken,
      issuer: true,
      method: options.method,
      // Tempo ID compares `htu` with its public issuer, which `url` can reach at another address.
      url: issuerUrl(auth, options.path),
    }),
  }
}

/**
 * Pushes the authorization request `parameters` to `/oauth2/par` (RFC 9126), with any client
 * authentication, and returns the `request_uri` that `/oauth2/authorize` takes in their place. A push
 * without its response and body within {@link parTimeout}, such as offline, throws
 * `Accounts.RequestError` with status 0.
 */
export async function par(
  auth: Accounts.Config,
  parameters: () => URLSearchParams,
) {
  const authentication = await clientAuthentication(auth)
  const body = new URLSearchParams(parameters())
  for (const [name, value] of Object.entries(authentication))
    body.set(name, value)

  // React Native's `AbortSignal` has no `timeout`, so a timer aborts the controller. The timer starts
  // after the client assertion, and covers the response's body too.
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), parTimeout)
  try {
    // Only a fetch that rejects is a push without a response. A fault in the client assertion keeps
    // its own error.
    const response = await (auth.fetch ?? fetch)(
      new URL('/oauth2/par', auth.url),
      {
        body,
        headers: { ...formHeaders },
        method: 'POST',
        // A redirect would send the client authentication to another origin.
        redirect: 'manual',
        signal: controller.signal,
      },
    ).catch((error: unknown) => {
      throw new RequestError({
        cause: error,
        code: 'server_error',
        message:
          'The authorization request received no response. Check the connection, and sign in again.',
        status: 0,
      })
    })
    return await json<{ expires_in: number; request_uri: string }>(response)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Posts a form to the token endpoint, with the client ID, any client authentication, and a DPoP proof
 * when the instance holds a key. A redirect in place of a response throws `server_error`, and so does
 * a success response that is no object, such as `null` from a proxy, with status 200. The returned
 * `expires_in` counts from the request's start, not from its response.
 */
export async function token(
  auth: Accounts.Config,
  body: Record<string, string>,
) {
  const form = await clientAuthentication(auth)
  // The proof is signed after the client assertion, so a slow signer never ages its `iat`.
  const headers = await dpop(auth, { method: 'POST', path: '/oauth2/token' })
  // Tempo ID issues the token after the request starts, so its lifetime counts from then. A slow
  // response then never extends the session's `expiresAt` past the token's `exp`.
  const sentAt = Date.now()
  const response = await json<TokenResponse>(
    await (auth.fetch ?? fetch)(new URL('/oauth2/token', auth.url), {
      body: new URLSearchParams({
        ...body,
        client_id: auth.clientId,
        ...form,
      }),
      headers: { ...headers, ...formHeaders },
      method: 'POST',
      // A redirect would send the grant, such as a refresh token, and the client authentication to
      // another origin.
      redirect: 'manual',
    }),
    { tokenEndpoint: true },
  )
  // A success response that is no object holds no tokens. Its read would throw a `TypeError`, which
  // a caller reports as a fault before the request. The refusal quotes none of the response.
  if (typeof response !== 'object' || response === null)
    throw new RequestError({
      code: 'server_error',
      message:
        "Invalid response: the token response holds no access token or no lifetime. Check the instance's `url`, then retry the request.",
      status: 200,
    })
  if (typeof response.expires_in !== 'number') return response
  return {
    ...response,
    // A wall clock that steps back during the request never lengthens the lifetime.
    expires_in: response.expires_in - Math.max(0, Date.now() - sentAt) / 1000,
  }
}

/**
 * The longest wait in `refresh`'s `prepare` callback, in milliseconds, before `refresh` re-signs
 * its client assertion and DPoP proof, so a slow store write never sends aged credentials.
 */
const refreshCredentialWindow = 1_000

/**
 * Returns whether the client assertion JWT `assertion` expires within `options.waited` (capped at
 * 5 seconds) of `options.now`, so a wait in `prepare` never sends an expired or near-expiry
 * assertion.
 */
function assertionStale(
  assertion: string | undefined,
  options: { now: number; waited: number },
) {
  if (!assertion) return false
  try {
    const payload = assertion.split('.')[1] ?? ''
    if (!segment.test(payload)) return false
    const claims = JSON.parse(Base64.toString(payload)) as { exp?: unknown }
    if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp))
      return false
    return claims.exp * 1000 <= options.now + Math.min(5_000, options.waited)
  } catch {
    return false
  }
}

/**
 * Exchanges a refresh token for new tokens with one request to the token endpoint, and sends no
 * retry. A refresh without a response, such as offline, throws `Accounts.RequestError` with status 0.
 * An attempt still without a response at the deadline that `sent` returns throws the same.
 */
export async function refresh(
  auth: Accounts.Config,
  options: refresh.Options,
): Promise<Tokens> {
  // React Native's `AbortSignal` has no `timeout`, so a timer aborts the controller. The timer
  // starts at the fetch, after the client assertion, the DPoP proof, and `prepare`, so a slow
  // signer or store write never aborts the request before it is sent. It covers the response's body
  // too, so a response whose body stalls settles. An aborted attempt has no response, as one that
  // rejects.
  const { prepare, sent } = options
  let form = await clientAuthentication(auth)
  // The proof is signed after the client assertion, so a slow signer never ages its `iat`.
  let headers = await dpop(auth, { method: 'POST', path: '/oauth2/token' })
  if (prepare) {
    const beforePrepare = Date.now()
    await prepare()
    const now = Date.now()
    const waited = Math.max(0, now - beforePrepare)
    // A slow prepare, such as a stalled store write, can age the client assertion or DPoP proof
    // before dispatch. Re-sign them when the wait is long or the assertion is near expiry.
    if (
      (auth.clientAssertion || auth.dpop) &&
      (waited >= refreshCredentialWindow ||
        assertionStale(form.client_assertion, { now, waited }))
    ) {
      form = await clientAuthentication(auth)
      headers = await dpop(auth, { method: 'POST', path: '/oauth2/token' })
    }
  }
  const timeout = sent?.()
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  if (timeout !== undefined)
    timer = setTimeout(() => controller.abort(), Math.max(0, timeout))
  try {
    // Tempo ID issues the token after the request dispatches, so its lifetime counts from
    // immediately before fetch, not from before `prepare` or signing.
    const dispatchedAt = Date.now()
    const response = await json<TokenResponse>(
      await (auth.fetch ?? globalThis.fetch)(
        new URL('/oauth2/token', auth.url),
        {
          body: new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: options.refreshToken,
            client_id: auth.clientId,
            ...form,
          }),
          headers: { ...headers, ...formHeaders },
          method: 'POST',
          // A redirect would send the refresh token and the client authentication to another
          // origin.
          redirect: 'manual',
          signal: controller.signal,
        },
      ).catch((error: unknown) => {
        throw new RequestError({
          cause: error,
          code: 'server_error',
          message:
            'The refresh received no response. Check the connection, and refresh again.',
          status: 0,
        })
      }),
      { tokenEndpoint: true },
    )
    return tokens(response, { sentAt: dispatchedAt })
  } finally {
    clearTimeout(timer)
  }
}

export declare namespace refresh {
  type Options = {
    /**
     * Called after the client assertion and the DPoP proof, before `sent` and the fetch. If it
     * rejects, the refresh sends no request, and rejects with its error.
     */
    prepare?: (() => Promise<void>) | undefined
    /** The latest refresh token. */
    refreshToken: string
    /**
     * Called immediately before the fetch starts, after `prepare` and any re-signing. Returns the
     * milliseconds that the attempt waits for its response, or `undefined` for no deadline. If it
     * throws, the refresh sends no request, and rejects with its error. Only a caller that resends
     * an unanswered attempt sets a deadline, such as a refresh of the instance's session.
     */
    sent?: (() => number | undefined) | undefined
  }
}

/** A Tempo Account as the API returns it, with the fields that the package reads. */
export type TempoAccountResponse = {
  /** The account's address on the chain of the request. */
  address: `0x${string}`
  /** The account's configuration. */
  config: {
    /** The chain where the configuration applies. Absent where the account is not configurable. */
    chainId?: number | undefined
    /** The owners in the API's order, each with its address and owner type, such as `webAuthn`. */
    owners: readonly [Owner, ...Owner[]]
    /** The 32-byte salt, hex. */
    salt: `0x${string}`
    /** The total owner weight that a signature needs. */
    threshold: number
    /** The configuration version, as a hex quantity. */
    version: `0x${string}`
  }
  /** The account's realm. */
  realm: {
    /** `default`, or a realm that an app's settings name, such as `tempo-cash`. */
    id: string
    /** The display name, such as `Tempo Cash`. */
    name: string
  }
}

/** What the token endpoint returns. A redirect's code adds its key authorization. */
export type TokenResponse = {
  /** The access token for the app's API requests. */
  access_token: string
  /**
   * The Tempo Account the access key acts for, or that signed the challenge, present with
   * `key_authorization` or `challenge_signature`.
   */
  account?: AccessKey.AccessKey['account'] | undefined
  /** The account's signature of the request's challenge, serialized, if any. */
  challenge_signature?: `0x${string}` | undefined
  /** The access token's lifetime, in seconds. */
  expires_in: number
  /** The OIDC ID token, which names the user. A refresh may omit it. */
  id_token?: string | undefined
  /** The signed key authorization that the user approved, if any. */
  key_authorization?: KeyAuthorization.Rpc | undefined
  /** Exchanges for new tokens through `Actions.refresh`. It rotates on every refresh. */
  refresh_token?: string | undefined
}

/**
 * Pins the client and issuer through issuance, validation and revocation. Keep the
 * instance's live chain getter, configured chain symbol and redaction hooks.
 */
export function grantConfig(instance: Accounts.Config): Accounts.Config {
  return Object.defineProperties(
    {},
    {
      ...Object.getOwnPropertyDescriptors(instance),
      clientId: { enumerable: true, value: instance.clientId },
      issuer: { enumerable: true, value: instance.issuer },
      url: { enumerable: true, value: instance.url },
    },
  ) as Accounts.Config
}

/** Returns the public issuer origin, which can differ from the instance's transport URL. */
export function issuer(auth: Pick<Accounts.Config, 'issuer' | 'url'>) {
  return new URL(auth.issuer ?? auth.url).origin
}

/**
 * Reads the signed-in user from the ID token of `tokens`. An ID token whose claims do not parse, whose
 * issuer, audience or expiry does not match the sign-in, or whose `aud` names an app other than
 * `options.clientId` throws `server_error` with status 200, since the response arrived.
 */
export function user(tokens: Tokens, options: user.Options = {}): User {
  const { clientId, issuer } = options
  // The parser's error quotes the claims, which are part of the token, so the refusal quotes none
  // of them and has no `cause`.
  const claims = (() => {
    const refusal = () =>
      new RequestError({
        code: 'server_error',
        message:
          'Invalid ID token: the response holds no ID token whose claims parse. Sign in again.',
        status: 200,
      })
    if (typeof tokens.idToken !== 'string') throw refusal()
    const payload = tokens.idToken.split('.')[1] ?? ''
    if (!segment.test(payload)) throw refusal()
    const parsed = (() => {
      try {
        return JSON.parse(Base64.toString(payload)) as unknown
      } catch {
        throw refusal()
      }
    })()
    // Claims that parse, such as `null`, name no user without a string `sub`.
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      typeof (parsed as { sub?: unknown }).sub !== 'string' ||
      (issuer !== undefined &&
        (!('exp' in parsed) ||
          typeof parsed.exp !== 'number' ||
          !Number.isFinite(parsed.exp) ||
          !('aud' in parsed) ||
          !clientId))
    )
      throw refusal()
    if (issuer !== undefined) {
      if (!('iss' in parsed) || typeof parsed.iss !== 'string') throw refusal()
      if (parsed.iss !== issuer)
        throw new RequestError({
          code: 'server_error',
          message:
            'Invalid ID token: the issuer differs from the expected origin. Check the `issuer` and `url` settings.',
          status: 200,
        })
    }

    return parsed as Record<string, unknown> & {
      aud?: unknown
      email: string
      exp?: unknown
      sub: string
    }
  })()

  // Tempo ID sets `exp` and `aud` in each ID token. A token that names another app, or that
  // expired, names no user of this sign-in. Only a local read outside sign-in allows clock skew.
  if (
    claims.exp !== undefined &&
    (typeof claims.exp !== 'number' ||
      claims.exp * 1_000 + (issuer === undefined ? expirySkew : 0) <=
        Date.now())
  )
    throw new RequestError({
      code: 'server_error',
      message:
        'Expired ID token: the response holds an ID token whose `exp` has passed. Check the device clock, then sign in again.',
      status: 200,
    })
  const audiences = [claims.aud].flat()
  if (
    clientId !== undefined &&
    claims.aud !== undefined &&
    (audiences.length === 0 || audiences.some((entry) => entry !== clientId))
  )
    throw new RequestError({
      code: 'server_error',
      message:
        "Invalid ID token: the response holds an ID token for another app than the instance's `clientId`. Check the `clientId`, then sign in again.",
      status: 200,
    })

  const organization = User_.organization(claims)
  return {
    email: claims.email,
    id: claims.sub,
    ...(organization ? { organization } : {}),
  }
}

/**
 * Returns `current` with the role in its organization that the ID token of a refresh's `tokens`
 * names, which can have changed since the sign-in. Returns `current` without its organization for an
 * ID token that names none, as Tempo ID refreshes the grant of an organization that the sign-in did
 * not name after the user leaves it. Returns `current` for tokens without an ID token, or whose ID
 * token names another user or organization, a role that this version does not know, or does not parse.
 */
export function refreshed(current: User, tokens: Tokens): User {
  if (!current.organization || !tokens.idToken) return current
  const next = (() => {
    try {
      return user(tokens)
    } catch {
      return undefined
    }
  })()
  if (next?.id !== current.id) return current
  const organization = next.organization
  if (!organization) {
    // An `org_id` with a role that this version does not know keeps the session's organization.
    const claims = JSON.parse(
      Base64.toString(tokens.idToken.split('.')[1] ?? ''),
    ) as Record<string, unknown>
    if (claims.org_id !== undefined) return current
    const { organization: _, ...rest } = current
    return rest
  }
  if (organization.id !== current.organization.id) return current
  if (organization.role === current.organization.role) return current
  return { ...current, organization }
}

export declare namespace user {
  type Options = {
    /**
     * The app that the ID token names in `aud`, such as the `clientId` of the redirect that issued it.
     * Absent, `user` reads an ID token of any `aud`.
     */
    clientId?: string | undefined
    /** Expected origin at sign-in. Requires an unexpired token for this issuer and app. */
    issuer?: string | undefined
  }
}

/**
 * Reads a token response into `Tokens`. Its `expires_in` counts from `options.sentAt`, the start of
 * the request that issued the tokens, or from the read without it. A response that is no object, or
 * without a string `access_token` or a finite `expires_in`, throws `server_error` with status 200.
 */
export function tokens(
  response: TokenResponse,
  options: tokens.Options = {},
): Tokens {
  if (
    typeof response !== 'object' ||
    response === null ||
    typeof response.access_token !== 'string' ||
    response.access_token === '' ||
    typeof response.expires_in !== 'number' ||
    !Number.isFinite(response.expires_in)
  )
    throw invalidTokens()
  const receivedAt = Date.now()
  // A wall clock that steps back during the request never lengthens the lifetime.
  const start = Math.min(options.sentAt ?? receivedAt, receivedAt)
  return {
    accessToken: response.access_token,
    expiresAt: start + response.expires_in * 1000,
    // A refresh can omit the ID token. Only a string can replace the session's earlier token.
    idToken:
      typeof response.id_token === 'string' ? response.id_token : undefined,
    receivedAt,
    refreshToken: response.refresh_token,
  }
}

export declare namespace tokens {
  type Options = {
    /**
     * When the request that issued the tokens started, in milliseconds. Tempo ID issues them during
     * the request, so a slow response never extends `expiresAt` past the token's `exp`. Defaults
     * to the time of the read.
     */
    sentAt?: number | undefined
  }
}

/**
 * Reads the `tokens` of a headless response: a token response, or `Tokens` that the server read
 * already. `Tokens` with an access token and a finite `expiresAt` return as they are. Any other value
 * goes through `tokens`, which refuses it unless it is a complete token response.
 */
export function headlessTokens(
  value: Headless['tokens'],
  options: tokens.Options = {},
): Tokens {
  if (typeof value !== 'object' || value === null || !('accessToken' in value))
    return tokens(value, options)
  // The value comes from the response, so `Tokens` pass the same checks as a token response.
  if (
    typeof value.accessToken !== 'string' ||
    value.accessToken === '' ||
    typeof value.expiresAt !== 'number' ||
    !Number.isFinite(value.expiresAt)
  )
    throw invalidTokens()
  return value
}

/**
 * Returns the refusal of a success response without tokens, an access token, or a lifetime, such
 * as from a proxy, which would save a session that sends no credential and never expires. The
 * refusal quotes none of the response, which can hold a token, and has no `cause`.
 */
function invalidTokens() {
  return new RequestError({
    code: 'server_error',
    message:
      "Invalid response: the token response holds no access token or no lifetime. Check the instance's `url`, then retry the request.",
    status: 200,
  })
}

/**
 * Rethrows an error after a sign-in verified as a {@link RequestError} marked `signedIn`. An error
 * without a response, such as a network error, has status 0 and the original as its `cause`.
 */
export function signedIn(
  error: unknown,
  options: signedIn.Options = {},
): never {
  const {
    message = 'Authorization failed after the sign-in, with no response from Tempo ID. The user is signed in, so authorize again.',
  } = options
  if (!(error instanceof RequestError))
    throw new RequestError({
      cause: error,
      code: 'server_error',
      message,
      signedIn: true,
      status: 0,
    })
  throw new RequestError({
    cause: error.cause,
    code: error.code,
    field: error.field,
    message: error.message,
    meta: error.meta,
    reason: error.reason,
    signedIn: true,
    status: error.status,
    uri: error.uri,
  })
}

export declare namespace signedIn {
  type Options = {
    /** The message of an error without a response. Defaults to a message about a failed authorization. */
    message?: string | undefined
  }
}

/**
 * Reads an authorization without an access key: the tokens, the user, and the challenge's signature
 * for a request with one. The tokens' lifetime counts from `options.sentAt`, as for {@link tokens}.
 */
export function withoutAccessKey(
  body: Omit<Headless, 'type'>,
  options: challengeSignature.Options & tokens.Options & user.Options = {},
): WithoutAccessKey {
  const tokens_ = headlessTokens(body.tokens, { sentAt: options.sentAt })
  return {
    ...tokens_,
    ...challengeSignature(body, options),
    user: user(tokens_, options),
  }
}

/** An authorization without an access key: the tokens and the user. */
export type WithoutAccessKey = Omit<Authorization, 'accessKey' | 'signer'>

/**
 * Throws `Accounts.RequestError` with `server_error` and status 0 for a lazy chunk load that fails
 * in a browser without a connection, as the loaded action throws offline, with the failure as its
 * `cause`. Rethrows any other failure.
 */
export function unloaded(
  error: unknown,
  options: unloaded.Options = {},
): never {
  const { noun } = options
  if (globalThis.navigator?.onLine !== false) throw error
  throw new RequestError({
    cause: error,
    code: 'server_error',
    message:
      noun === undefined
        ? 'The browser is offline, so the sign-in receives no response. Check the connection, then sign in again.'
        : `The browser is offline, so the ${noun} receives no response. Check the connection, then try again.`,
    status: 0,
  })
}

export declare namespace unloaded {
  type Options = {
    /** The action that failed to load, such as `revocation`, `change`, or `payment`. Absent for a sign-in. */
    noun?: string | undefined
  }
}

/** One owner of a Tempo Account, as the API returns it. */
type Owner = {
  /** The passkey that holds a `webAuthn` owner key of the user's. */
  credential?: TempoAccount.TempoAccount.Key.Credential | undefined
  /** The address of the owner key. */
  owner: `0x${string}`
  /** The owner type, such as `webAuthn`. */
  type: string
  /** The owner's signing weight. */
  weight: number
}

/**
 * Records, for each API that `session.fetch` calls, whether the API refused the access token of the
 * call's own refresh, as `machines.refusal` decides. An API is the origin and path of a URL. The
 * oldest API leaves first once the record holds `refusalsLimit`. A refusal also covers the later
 * access tokens of the same Tempo ID session, until the refused access token expires.
 */
export function refusals() {
  const actors = new Map<string, machines.refusal.Actor>()
  const digestOf = (token: string) =>
    Hash.sha256(Bytes.fromString(token), { as: 'Hex' })
  return {
    /**
     * Records that the API answered `options.token` with a success. `options.current` is whether the
     * session holds the token.
     */
    accepted(api: string, options: { current: boolean; token: string }) {
      const { current, token } = options
      actors.get(api)?.send({
        current,
        digest: digestOf(token),
        sessionId: sessionId(token),
        type: 'token.accepted',
      })
    },
    /**
     * Starts the check of the API's refusal of `options.token`, the token of the call's own refresh,
     * and returns the function that ends it with whether the API refused the token.
     * `options.expiresAt` is the token's expiry, in milliseconds since the epoch.
     */
    check(api: string, options: { expiresAt: number; token: string }) {
      const { expiresAt, token } = options
      const actor = actors.get(api) ?? createActor(machines.refusal).start()
      // The API moves to the end, so the oldest API leaves first.
      actors.delete(api)
      actors.set(api, actor)
      const oldest = actors.keys().next().value
      if (actors.size > refusalsLimit && oldest !== undefined) {
        actors.get(oldest)?.stop()
        actors.delete(oldest)
      }
      const check = Symbol()
      actor.send({
        check,
        digest: digestOf(token),
        expiresAt,
        sessionId: sessionId(token),
        type: 'check.start',
      })
      return (refused: boolean) =>
        actor.send({ check, type: refused ? 'check.refused' : 'check.ended' })
    },
    /**
     * Returns whether the API refused `token`, or an earlier token of its Tempo ID session that has not
     * expired yet, after a refresh, with no success since.
     */
    refuses(api: string, token: string) {
      const actor = actors.get(api)
      return (
        actor !== undefined &&
        machines.refuses(actor.getSnapshot(), {
          digest: digestOf(token),
          now: Date.now(),
          sessionId: sessionId(token),
        })
      )
    },
  }
}

export namespace machines {
  /**
   * The record of one API's refusal of the access token of a refresh. An API that refuses the token
   * of a refresh refuses each token of the session, such as an API of another audience, so
   * `session.fetch` refreshes no more for that API until the refused token expires. Another API's
   * refusal, or another tab, can replace the token before that, and the refusal covers the new token
   * too. Otherwise, two such APIs would refresh at each call in turn. The check of a refusal
   * reads the body after the call returns, so a success of the API with its token or with the
   * session's current token, or a check of another token, ends it unrecorded. Checks of one token run
   * together, and any of them that finds the refusal records it. A check of a refused token, such as
   * of a call that shared the refresh, keeps the refusal.
   *
   * | State      | A refusal of the token                                       |
   * | ---------- | ------------------------------------------------------------ |
   * | `idle`     | Refreshes.                                                   |
   * | `checking` | Refreshes.                                                   |
   * | `refused`  | Refreshes only once {@link refuses} returns `false` for it.   |
   */
  export const refusal = setup({
    actions: {
      /** Holds the check and the digest of its token, in place of the checks of another token. */
      start: assign((args) => {
        assertEvent(args.event, 'check.start')
        return {
          checks: [args.event.check],
          digest: args.event.digest,
          expiresAt: args.event.expiresAt,
          sessionId: args.event.sessionId,
        }
      }),
      /** Adds the check to the checks of its token. */
      join: assign((args) => {
        assertEvent(args.event, 'check.start')
        return { checks: [...args.context.checks, args.event.check] }
      }),
      /** Removes the check that ended. */
      leave: assign((args) => {
        assertEvent(args.event, 'check.ended')
        const ended = args.event.check
        return {
          checks: args.context.checks.filter((check) => check !== ended),
        }
      }),
      /** Clears the checks, once one of them recorded the refusal. */
      settle: assign(() => ({ checks: [] })),
      /** Clears the checks and the token. */
      clear: assign(() => ({
        checks: [],
        digest: undefined,
        expiresAt: undefined,
        sessionId: undefined,
      })),
    },
    guards: {
      /**
       * The API accepted the token of the check or of the refusal, another token of its Tempo ID
       * session, or the session's current token.
       */
      accepted: (args) =>
        args.event.type === 'token.accepted' &&
        (args.event.current ||
          args.event.digest === args.context.digest ||
          (args.event.sessionId !== undefined &&
            args.event.sessionId === args.context.sessionId)),
      /** The event names a check in progress. */
      current: (args) =>
        'check' in args.event && args.context.checks.includes(args.event.check),
      /** The event names the last check in progress. */
      last: (args) =>
        'check' in args.event &&
        args.context.checks.length === 1 &&
        args.context.checks[0] === args.event.check,
      /** The event names the token of the check or of the refusal. */
      token: (args) =>
        'digest' in args.event && args.event.digest === args.context.digest,
    },
    types: {
      context: {} as refusal.Context,
      events: {} as refusal.Event,
    },
  }).createMachine({
    context: {
      checks: [],
      digest: undefined,
      expiresAt: undefined,
      sessionId: undefined,
    },
    id: 'refusal',
    initial: 'idle',
    states: {
      checking: {
        on: {
          'check.ended': [
            { actions: 'clear', guard: 'last', target: 'idle' },
            { actions: 'leave', guard: 'current' },
          ],
          'check.refused': {
            actions: 'settle',
            guard: 'current',
            target: 'refused',
          },
          'check.start': [
            { actions: 'join', guard: 'token' },
            { actions: 'start', reenter: true, target: 'checking' },
          ],
          'token.accepted': {
            actions: 'clear',
            guard: 'accepted',
            target: 'idle',
          },
        },
      },
      idle: {
        on: { 'check.start': { actions: 'start', target: 'checking' } },
      },
      refused: {
        on: {
          'check.start': {
            actions: 'start',
            guard: not('token'),
            target: 'checking',
          },
          'token.accepted': {
            actions: 'clear',
            guard: 'accepted',
            target: 'idle',
          },
        },
      },
    },
  })

  /**
   * Returns whether the API refused the token of `options.digest`, or an earlier token of the same
   * Tempo ID session that has not expired at `options.now`.
   */
  export function refuses(
    snapshot: refusal.Snapshot,
    options: refuses.Options,
  ): boolean {
    if (!snapshot.matches('refused')) return false
    const { digest, expiresAt, sessionId } = snapshot.context
    if (digest === options.digest) return true
    // A token without a session ID shares no Tempo ID session with another token.
    if (sessionId === undefined || sessionId !== options.sessionId) return false
    return expiresAt !== undefined && options.now < expiresAt
  }

  export declare namespace refuses {
    type Options = {
      /** The SHA-256 digest of the token. */
      digest: string
      /** The current time, in milliseconds since the epoch. */
      now: number
      /** The ID of the token's Tempo ID session, or `undefined` for a token without one. */
      sessionId: string | undefined
    }
  }

  /** The types of {@link refusal}. */
  export namespace refusal {
    /** The context of the record. */
    export type Context = {
      /** The checks in progress of the token of `digest`. */
      checks: readonly symbol[]
      /** The SHA-256 digest of the token of the check or of the refusal. */
      digest: string | undefined
      /** The expiry of that token, in milliseconds since the epoch. */
      expiresAt: number | undefined
      /** The ID of that token's Tempo ID session. Also `undefined` for a token without one. */
      sessionId: string | undefined
    }

    /** An event of the record. */
    export type Event =
      /** A call started the check of the API's refusal of the token of its own refresh. */
      | {
          /** The check. */
          check: symbol
          /** The SHA-256 digest of the token. */
          digest: string
          /** The token's expiry, in milliseconds since the epoch. */
          expiresAt: number
          /** The ID of the token's Tempo ID session, or `undefined` for a token without one. */
          sessionId: string | undefined
          type: 'check.start'
        }
      /** The check found that the API refused the token, which the session still holds. */
      | {
          /** The check. */
          check: symbol
          type: 'check.refused'
        }
      /** The check found no refusal, or the session replaced the token. */
      | {
          /** The check. */
          check: symbol
          type: 'check.ended'
        }
      /** The API answered a token with a success that did not follow a redirect. */
      | {
          /** Whether the session holds the token. */
          current: boolean
          /** The SHA-256 digest of the token. */
          digest: string
          /** The ID of the token's Tempo ID session, or `undefined` for a token without one. */
          sessionId: string | undefined
          type: 'token.accepted'
        }

    /** A running record. */
    export type Actor = ActorRefFrom<typeof refusal>

    /** A snapshot of the record. */
    export type Snapshot = SnapshotFrom<typeof refusal>
  }
}
