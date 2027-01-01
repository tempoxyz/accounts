/**
 * The sign-in routes of the `backend` plugin: a redirect sign-in that stores the session on the
 * server, the same sign-in in the dialog, a sign-out, and a read of the signed-in user. With the
 * `siwe` plugin, also a sign-in with a signed message. The browser holds only the session ID, in an
 * `HttpOnly` cookie, so no token reaches it.
 * @module
 */
import { Address, Hex } from 'ox'
import { PendingNotFoundError, RequestError } from '../../Accounts.js'
import type { backend } from '../../plugins/backend.js'
import type { InvalidError, siwe } from '../../plugins/siwe.js'
import type { ErrorBody } from '../Api.js'
import * as BackendCookie from '../BackendCookie.js'
import * as BackendOperations from '../BackendOperations.js'
import * as BackendSessions from '../BackendSessions.js'
import * as Handler from '../Handler.js'
import * as LogoutToken from '../../LogoutToken.js'
import * as SignIn from '../SignIn.js'
import * as StoreValue from '../StoreValue.js'
import type { User } from '../User.js'

/** The session that the page reads, without tokens: a Tempo ID session, or a SIWE session. */
export type PageSession = PageSession.Siwe | PageSession.TempoId

export declare namespace PageSession {
  /** A SIWE session, as the page reads it. */
  type Siwe = {
    /** The account that signed in. */
    account: Address.Address
    /** How the user signed in: with a signed message. */
    method: 'siwe'
  }

  /** A Tempo ID session, as the page reads it: the user and the Tempo Account. */
  type TempoId = {
    /** The Tempo Account of the session's access key. `null` for a session without an access key. */
    account: Address.Address | null
    /** How the user signed in: through Tempo ID. */
    method: 'tempo-id'
    /** The signed-in user. */
    user: User
  }
}

/**
 * The result of a callback's redemption for one sign-in in progress: a {@link Redemption}, or `stale`
 * for a sign-in that the store no longer holds.
 */
type Completion = Redemption | { stale: true }

/** The result of the sign-in that a callback's `state` names. */
type Redemption =
  | { id: string; session: backend.Session.TempoId }
  | { refusal: RequestError }

/** A sign-in in progress, as its cookie holds it. */
type Pending = {
  /**
   * Whether the sign-in is a check of a live session after a switch of Tempo ID session, which
   * `handler.authenticate` started. Absent for any other sign-in.
   */
  check?: true | undefined
  /**
   * Whether the dialog started the sign-in, so only `POST /callback` redeems it. For an entry of an
   * earlier release, the dialog cookie says.
   */
  dialog: boolean
  /** The session ID of the sign-in. */
  id: string
  /**
   * The organization that a silent sign-in names, so its refusal marks only that organization's
   * pages. Absent otherwise.
   */
  organization?: string | undefined
  /**
   * The app's path to return to after a refused silent sign-in, when it differs from `returnTo`,
   * such as the login page of a sign-in whose `returnTo` names the page after it. Absent otherwise.
   */
  refusedTo?: string | undefined
  /** The app's path to return to after the sign-in. Absent for a sign-in in the dialog. */
  returnTo?: string | undefined
  /**
   * The sign-in's state, which `backend.start` sealed with the plugin's `secret`. Absent, the store
   * holds it.
   */
  sealed?: string | undefined
  /**
   * Whether `handler.authenticate` started the sign-in with `prompt=none`, so a refused callback
   * returns to the page without `error`, and marks the browser checked.
   */
  silent?: true | undefined
  /**
   * When the sign-in started, in seconds. The entry leaves the cookie {@link pendingMaxAge} later,
   * as the store drops its pending state. Absent in an entry of an earlier release.
   */
  startedAt?: number | undefined
}

/** How long a sign-in in progress lasts, in seconds, as the plugin keeps its pending state. */
const pendingMaxAge = 10 * 60

/** How long a silent sign-in that found no Tempo ID session keeps the browser checked, in seconds. */
const checkedMaxAge = 60 * 60

/** How long a silent sign-in that failed for another reason keeps the browser checked, in seconds. */
const retryMaxAge = 60

/** How long a refused sign-in keeps `authenticate` from redirecting from its page, in seconds. */
const failedMaxAge = 5 * 60

/** The lifetime of a session cookie whose session has no expiry, in seconds: 400 days, a browser's limit. */
const sessionMaxAge = 400 * 24 * 60 * 60

/**
 * How many sign-ins in progress the browser holds, newest first. Each tab of a browser can start
 * one, so each callback finds its own sign-in by its `state`.
 */
const pendingLimit = 3

/**
 * The most bytes of the values of the sign-ins' cookies together. A browser refuses a cookie above
 * 4096 bytes and keeps the previous one, so older sign-ins leave first, and the newest one always
 * stays.
 */
const pendingBytes = 3072

/**
 * How many SIWE sign-ins in progress the browser holds, newest first. A user can start a sign-in
 * again, or in another tab, while the verification of an earlier one runs.
 */
const challengeLimit = 5

/**
<<<<<<< b83fe6d8ff1120e6fd932abd4130c3e264961d89
 * How many of the newest SIWE sign-ins that a request's cookies hold one request ends in the store.
 * The browser chooses how many cookies it sends, so an older sign-in only loses its cookie.
 */
const challengeCalls = 10

/**
=======
>>>>>>> 841bc5a06273cc10f9e8e5ec36c8e279a609f84a
 * The largest body of `POST /backchannel-logout` that the route reads, in bytes. A logout token is a
 * JWT of about 1 KiB. Any server can post to the route, so the route stops at the chunk that crosses it.
 */
const maxLogoutBodySize = 64 * 1_024

/** The largest JSON body that `POST /callback` and the SIWE routes read: 64 KiB. */
const maxJsonBodySize = 64 * 1_024

/**
 * The script of the page that `GET /callback` returns to a popup of the dialog. It posts the callback
 * URL on the channel that the dialog's page listens on, as `Actions.dialog.callback` does, and closes
 * the popup. It reads the URL itself, so the page embeds no request value. A tab that no script
 * opened stays open, so it returns to `/` with `error`, as a refused redirect sign-in does.
 */
const relayScript = `(() => {
  const url = new URL(location.href)
  const state = url.searchParams.getAll('state').at(-1)
  if (state) {
    const channel = new BroadcastChannel('tempo-id:dialog:' + state)
    channel.postMessage({ url: url.href })
    channel.close()
  }
  window.close()
  setTimeout(() => location.replace('/?error=invalid_request'), 500)
})()`

/**
 * Creates the handler of the `backend` plugin's routes, under `basePath`. `accounts.handler` serves
 * them under `/auth` of its own `basePath`, so as `GET /api/auth/login` by default.
 *
 * | Route | Serves |
 * | --- | --- |
 * | `POST /backchannel-logout` | Verifies the logout token that Tempo ID posts at the end of a Tempo ID session, ends each session of its `sid` that Tempo ID issued no later than the token, without a revocation, and answers 200. Answers 413 to a body above 64 KiB |
 * | `GET /login` | Starts a sign-in, sets a `__Host-tempo-id.pending.` cookie of its own for 10 minutes, and redirects to Tempo ID. Passes the `loginHint` and `organization` query parameters, and `prompt=login`, to `backend.start`. Answers 503 `temporarily_unavailable`, and sets no cookie, when the store fails |
 * | `POST /login` | Starts a sign-in in the dialog, sets a `__Host-tempo-id.pending.` cookie of its own for 10 minutes, and returns `{ url }`. Answers 503 `temporarily_unavailable`, and sets no cookie, when the store fails |
 * | `GET /callback` | Completes the sign-in, sets `__Host-tempo-id.sid`, deletes the session that the cookie named before without a revocation, and redirects to `returnTo`. A silent sign-in of the user of the cookie's session keeps that session, and ends the new one. Answers 503 `temporarily_unavailable`, and keeps the pending cookies, when a store or Durable Object call fails before the sign-in is spent |
 * | `POST /callback` | Completes the dialog's sign-in from `{ url }`, sets `__Host-tempo-id.sid`, deletes the session that the cookie named before without a revocation, and returns `{ session: { account, method, user } }`. Answers 413 to a body above 64 KiB, and 503 `temporarily_unavailable`, keeping the pending cookies, when a store or Durable Object call fails before the sign-in is spent |
 * | `POST /logout` | Ends the session and each sign-in in progress, also a SIWE sign-in, deletes their cookies, and sets `__Host-tempo-id.signed-out`, so `authenticate` signs nobody in again without a new sign-in |
 * | `GET /session` | Returns `{ session: { account, method, user } }`, `{ session: { account, method: 'siwe' } }` for a SIWE session, or `{ session: null }`. Deletes a cookie whose session ended, except while a sign-in is in progress, which replaces the cookie. If the session store fails, answers 503 `temporarily_unavailable` and keeps the cookie |
 * | `POST /siwe/challenge` | With `siwe`, starts a SIWE sign-in from an optional `{ address }`, sets `__Host-tempo-id.siwe` and a `__Host-tempo-id.siwe.` cookie of its own for 10 minutes, and returns `{ message }`. Answers 503 `temporarily_unavailable`, and sets no cookie, when the store fails |
 * | `POST /siwe`, `POST /siwe/verify` | With `siwe`, verifies `{ address, message, signature }`, sets `__Host-tempo-id.sid`, deletes the session that the cookie named before without a revocation, and returns `{ session: { account, method } }` |
 *
 * Any other method on these paths receives 405. `POST /login`, `POST /callback`, `POST /logout`,
 * and the SIWE routes compare the request's `Origin` with its URL's origin, and refuse another
 * origin with 403. `POST /callback` and the SIWE routes answer 413 to a body above 64 KiB, and
 * stop reading at the chunk that crosses it.
 *
 * With `siwe({ token: true })`, the SIWE routes set no cookie. `POST /siwe/challenge` returns
 * `{ id, message }`, and both verify routes take `id` in the body and return `{ session, token }`.
 * `GET /session` and `POST /logout` read the token from `Authorization: Bearer`. These routes also
 * accept the plugin's `origin`, answer it with `Access-Control-Allow-Origin`, and answer its
 * preflight. Tempo ID posts to `POST /backchannel-logout` from its server, so the route
 * checks the token's signature in place of the origin. The app registers the route's URL as its
 * back-channel logout URI.
 *
 * A page with `dialog({ backend })` signs in through the `POST` routes, in the dialog's frame or
 * popup. The backend keeps the PKCE verifier, so the code that passes through the page redeems
 * only at the backend.
 *
 * ```mermaid
 * sequenceDiagram
 *   participant P as Page
 *   participant B as Backend
 *   participant ID as Tempo ID
 *   P->>B: 1. POST /login
 *   B-->>P: { url }, Set-Cookie: __Host-tempo-id.pending.<id>
 *   P->>ID: 2. The frame or the popup shows url
 *   ID-->>P: 3. The callback URL, with code and state
 *   P->>B: 4. POST /callback { url }
 *   B->>ID: POST /oauth2/token
 *   B-->>P: { session }, Set-Cookie: __Host-tempo-id.sid
 * ```
 *
 * @example
 * ```ts
 * import { Accounts } from 'accounts'
 * import { Sessions } from 'accounts/cloudflare'
 * import { backend } from 'accounts/plugins'
 *
 * const accounts = Accounts.create({
 *   clientId,
 *   plugins: [backend({ sessions: Sessions.durableObject(env.SESSIONS) })],
 * })
 *
 * app.all('/api/*', (c) => accounts.handler.fetch(c.req.raw))
 * ```
 */
export function create(options: create.Options): create.ReturnType {
  const { backend, siwe } = options
  const operations = backend[BackendOperations.key]
  const scope = operations.cookie
  const base = (options.basePath ?? '').replace(/\/+$/, '')
  const settings = (siwe as Record<symbol, unknown> | undefined)?.[
    BackendOperations.siwe
  ] as create.SiweSettings | undefined
  // In the `siwe` plugin's token mode, the page holds a SIWE session's ID as a bearer token, and may
  // sit on one of the plugin's `origin`, apart from the routes.
  const token = settings?.token === true
  const pageOrigins = token ? settings?.origins : undefined

  /** Returns the session ID in the request's bearer token, in the `siwe` plugin's token mode. */
  function bearer(request: Request) {
    return token ? BackendCookie.bearer(request) : undefined
  }

  /**
   * Returns whether `request` shows a sign-in in progress, whose response sets a new session cookie. A
   * deletion of the session cookie names no value, so a late one would delete the new cookie. A
   * fetch with a session grant can run beside a page that exchanges it.
   */
  function signingIn(request: Request) {
    return (
      pendings(request, { scope }).length > 0 ||
      BackendCookie.get(request, { name: BackendCookie.names.siwe, scope }) !==
        undefined ||
      (!navigation(request) && grantOf(request) !== undefined)
    )
  }

  /** Returns the redirect URI of the sign-in that `request` starts. */
  function redirectUri(request: Request) {
    return (
      options.redirectUri ?? `${new URL(request.url).origin}${base}/callback`
    )
  }

  /**
   * Starts a sign-in under a new session ID, and redirects to Tempo ID's pages. The `returnTo`
   * query parameter, as in `GET /login?returnTo=/notes`, names the app's path to return to after
   * the callback. `loginHint` fills the email field of Tempo ID's sign-in page, `organization` names
   * the organization whose member signs in, and `prompt=login`
   * requests a new sign-in, as `GET /login?prompt=login` does for a switch to another account. The
   * route drops any other `prompt`. A refusal of Tempo ID answers with its error body and status, or 503
   * `temporarily_unavailable` for a push without a response, a 408, a 429, a 5xx, or a response below 400
   * without a valid body. A failed store answers 503 too. It sets no cookie and redirects nowhere, so a page that sends a
   * signed-out user to this route does not loop. A fault of the instance, such as an expired
   * `accessKey.expiry`, throws, since its message states the fix.
   */
  async function login(request: Request) {
    const url = new URL(request.url)
    return redirect(request, {
      loginHint: url.searchParams.get('loginHint') || undefined,
      organization: url.searchParams.get('organization') || undefined,
      prompt: url.searchParams.get('prompt') === 'login' ? 'login' : undefined,
      returnTo: url.searchParams.get('returnTo'),
    })
  }

  /**
   * Starts a redirect sign-in under a new session ID, sets its pending cookies, and returns the
   * redirect to Tempo ID, or the response to a refused start, as `GET /login` describes.
   */
  async function redirect(
    request: Request,
    options: {
      accessKey?: backend.start.Parameters['accessKey']
      loginHint?: string | undefined
      organization?: string | undefined
      par?: boolean | undefined
      prompt?: 'login' | 'none' | undefined
      /**
       * The check of a live session after a switch of Tempo ID session: whether the page requires an
       * access key. Absent for any other sign-in.
       */
      check?: { keyed: boolean } | undefined
      refusedTo?: string | undefined
      returnTo: string | null
      silent?: true | undefined
    },
  ) {
    const url = new URL(request.url)
    const started = await backend
      .start({
        ...(options.accessKey === undefined
          ? {}
          : { accessKey: options.accessKey }),
        loginHint: options.loginHint,
        organization: options.organization,
        par: options.par,
        prompt: options.prompt,
        redirectUri: redirectUri(request),
      })
      .catch((error: unknown) => {
        if (error instanceof RequestError && answered(error)) return error
        throw error
      })
    if (started instanceof RequestError) return refusedStart(started)
    // A store of an earlier release drops `prompt`, and its redirect would show Tempo ID's page, so a
    // silent start that neither returns `prompt` nor names it in its URL answers 503, which
    // `authenticate` renders signed out. A custom `sessions` may return only `id` and `url`.
    if (
      options.prompt === 'none' &&
      started.prompt !== 'none' &&
      !new URL(started.url).searchParams
        .getAll('prompt')
        .some((prompt) => prompt.split(' ').includes('none'))
    )
      return new Response(null, {
        headers: { 'cache-control': 'no-store' },
        status: 503,
      })

    const { id, url: location } = started
    const headers = new Headers({ 'cache-control': 'no-store', location })
    for (const cookie of pendingCookies(request, {
      entries: [
        {
          ...(options.check ? { check: true } : {}),
          dialog: false,
          id,
          ...(options.silent && options.organization
            ? { organization: options.organization }
            : {}),
          ...(options.refusedTo === undefined
            ? {}
            : { refusedTo: options.refusedTo }),
          returnTo: returnTo(options.returnTo, { origin: url.origin }),
          ...(started.sealed ? { sealed: started.sealed } : {}),
          ...(options.silent ? { silent: true } : {}),
          startedAt: now(),
        },
        ...pendings(request, { scope }),
      ],
      scope,
    }))
      headers.append('set-cookie', cookie)
    // The newest `prompt=none` sign-in names itself, so the callback of an earlier one replaces no
    // session after a check, and extends no mark that a later start saved.
    if (options.silent)
      headers.append(
        'set-cookie',
        BackendCookie.serialize({
          maxAge: pendingMaxAge,
          name: BackendCookie.names.switch,
          scope,
          value: `${id}${options.check?.keyed ? '!' : ''}`,
        }),
      )
    return new Response(null, { headers, status: 302 })
  }

  /**
   * Returns the session of the request's cookie, or else signs the browser in, as
   * {@link authenticate} of the module describes.
   */
  async function authenticate(
    request: Request,
    options: authenticate.Options = {},
  ): Promise<authenticate.ReturnType> {
    const { hint = true, mode = 'required', organization } = options
    // A function resolves once, so each check below and the sign-in agree on whether the page
    // requests an access key.
    const accessKey =
      (typeof options.accessKey === 'function'
        ? options.accessKey()
        : options.accessKey) ?? false
    const par = options.par ?? (accessKey ? undefined : false)

    const url = new URL(request.url)
    // The handler's own routes, such as `GET /callback`, run without a session. A redirect from them
    // would start a new sign-in before the callback redeems its code, so they pass.
    if (Object.hasOwn(routes, url.pathname)) return { type: 'signedOut' }

    const id = BackendCookie.get(request, {
      name: BackendCookie.names.session,
      scope,
    })
    const read = id
      ? await backend.get({ id }).catch((error: unknown) => {
          if (error instanceof RequestError) return error
          if (error instanceof BackendSessions.StoreReadError)
            return 'unavailable' as const
          throw error
        })
      : undefined
    // A failed store read says nothing about the session, so its cookie stays. A
    // silent page with `organization` answers 503 too, since a later read of the route could succeed,
    // and return a session of another organization.
    if (read === 'unavailable')
      return mode === 'silent' && organization === undefined
        ? { type: 'signedOut' }
        : { response: unavailable(), type: 'response' }
    const page = `${url.pathname}${url.search}`
    /** Returns the `Set-Cookie` value that deletes the session cookie. */
    const deletion = () =>
      BackendCookie.serialize({ name: BackendCookie.names.session, scope })
    // Only a cookie that names no session goes. A refused read, such as one with `invalid_dpop_proof`,
    // can come from the configuration of the app, so its session and cookie stay for a later read.
    const ended = id !== undefined && read === undefined && !signingIn(request)
    // A session of another organization, or of none, is no member's session, so the request signs in
    // for `organization` as a browser without a session does, and the new session replaces it.
    const member =
      organization === undefined ||
      (read !== undefined &&
        !(read instanceof RequestError) &&
        read.method === 'tempo-id' &&
        read.user.organization?.id === organization)
    // A Tempo ID session without an access key, such as of a silent sign-in, cannot pay on a page that
    // requires one, so the request signs in for the access key, and the new session replaces it.
    const keyless =
      mode === 'required' &&
      Boolean(accessKey) &&
      read !== undefined &&
      !(read instanceof RequestError) &&
      read.method === 'tempo-id' &&
      !read.accessKey
    // The sign-in that replaces a session without an access key keeps the session's organization.
    const target =
      organization ??
      (keyless &&
      read &&
      !(read instanceof RequestError) &&
      read.method === 'tempo-id'
        ? read.user.organization?.id
        : undefined)
    // A presence mark that differs from the one that the app saw shows that the browser switched
    // to another Tempo ID session, such as another user's. A session without an access key runs the
    // check of the switch only if its sign-in would name the session's own organization, so the new
    // user's sign-in never names the earlier user's organization.
    const presence = presenceOf(request)
    const switched =
      navigation(request) &&
      presence !== undefined &&
      presence !==
        BackendCookie.get(request, {
          name: BackendCookie.names.presence,
          scope,
        })
    if (
      read &&
      !(read instanceof RequestError) &&
      member &&
      (!keyless ||
        (switched && organization === undefined && target !== undefined))
    ) {
      // A silent sign-in follows the browser's Tempo ID session. The start saves the mark, so a
      // check runs once for each mark. A start that fails returns to the page once, which then
      // renders the session, and checks again a minute later.
      if (read.method !== 'tempo-id' || !switched)
        return { session: read, type: 'session' }
      // The check names no organization, so a switch to a user who is no member replaces the
      // session, as any switch does. The next request then signs that user in for `organization`.
      const response = await redirect(request, {
        accessKey: false,
        check: { keyed: mode === 'required' && Boolean(accessKey) },
        par: false,
        prompt: 'none',
        returnTo: page,
        silent: true,
      }).catch(() => undefined)
      // The mark lasts as long as the check, so an abandoned check runs again. Its callback keeps it.
      if (response?.status === 302) {
        response.headers.append(
          'set-cookie',
          presenceCookie({ maxAge: pendingMaxAge, scope, value: presence }),
        )
        return { response, type: 'response' }
      }
      const answer = new Response(null, {
        headers: {
          'cache-control': 'no-store',
          location: returnTo(page, { origin: url.origin }),
        },
        status: 302,
      })
      answer.headers.append(
        'set-cookie',
        presenceCookie({ maxAge: retryMaxAge, scope, value: presence }),
      )
      // An earlier check observed another mark, so its callback must not extend this one.
      if (
        BackendCookie.get(request, { name: BackendCookie.names.switch, scope })
      )
        answer.headers.append(
          'set-cookie',
          BackendCookie.serialize({ name: BackendCookie.names.switch, scope }),
        )
      return { response: answer, type: 'response' }
    }
    // A refusal that can pass at the next request keeps the session, so a page that requires one
    // answers 503, and signs nobody in again over it.
    if (
      read instanceof RequestError &&
      BackendSessions.keeps(read) &&
      BackendSessions.transient(read)
    )
      return mode === 'silent'
        ? { type: 'signedOut' }
        : {
            response: Response.json(
              { error: 'temporarily_unavailable' },
              { headers: { 'cache-control': 'no-store' }, status: 503 },
            ),
            type: 'response',
          }

    // A refused sign-in returns to the page with `error` and marks the browser, so a page never
    // redirects again from it. An `error` without the mark, such as one in a typed URL, counts not.
    // A browser that sends no cookie completes no sign-in, so its `error` stops the redirect too.
    const failed =
      url.searchParams.has('error') &&
      (!request.headers.has('cookie') ||
        BackendCookie.get(request, {
          name: BackendCookie.names.failed,
          scope,
        }) !== undefined)

    // A browser with Tempo ID's session grant signs in on this request, with no redirect. A refusal,
    // such as a grant of an ended session, falls back to the redirect.
    // A refused sign-in's callback keeps its refusal, so the grant overrides no denial.
    // A silent page that a refused check marked waits for the mark's end, as its own check does.
    // A mark that lists organizations, which refused silent sign-ins for them write, checks only
    // their pages.
    const mark = BackendCookie.get(request, {
      name: BackendCookie.names.checked,
      scope,
    })
    const checked =
      mark !== undefined &&
      (!mark.startsWith('org_') ||
        (organization !== undefined && mark.split('.').includes(organization)))
    const throttled = mode === 'silent' && checked
    const grant =
      options.sessionGrant &&
      navigation(request) &&
      !failed &&
      !signedOut(request, { scope }) &&
      !throttled
        ? grantOf(request)
        : undefined
    if (grant) {
      const exchanged = await backend
        .exchange({
          accessKey: mode === 'required' ? accessKey : false,
          grant,
          organization: target,
          userIp: options.userIp,
        })
        .catch((error: unknown) => {
          if (error instanceof RequestError) return undefined
          throw error
        })
      if (exchanged) {
        // A cookie whose read the store refused names a session that the grant replaces, as a callback does.
        await replace(request, { id: exchanged.session.id })
        // The response sets a live session cookie, so no shared cache keeps it.
        const headers = new Headers({ 'cache-control': 'private, no-store' })
        headers.append(
          'set-cookie',
          sessionCookie(exchanged.session, { scope }),
        )
        // The grant names the current Tempo ID session, so the next page runs no check of it.
        const presence = presenceOf(request)
        if (presence)
          headers.append(
            'set-cookie',
            presenceCookie({ scope, value: presence }),
          )
        for (const cookie of signedInCookies(request, { scope, silent: true }))
          headers.append('set-cookie', cookie)
        // A silent check in progress in another tab counts as superseded, so its callback replaces
        // no session that the grant signed in.
        headers.append(
          'set-cookie',
          BackendCookie.serialize({ name: BackendCookie.names.switch, scope }),
        )
        return { headers, session: exchanged.session, type: 'session' }
      }
    }

    // A request that the handler leaves signed out reaches the route, where `session.get(request)`
    // reads the cookie's session. A session of another organization ends first, and the request
    // repeats at its own path without its cookie, so the route never reads a refused session.
    const leaveSignedOut = async (): Promise<authenticate.ReturnType> => {
      if (ended)
        return {
          // No shared cache keeps the page, since it would delete the cookies of other browsers.
          headers: new Headers({
            'cache-control': 'private, no-store',
            'set-cookie': deletion(),
          }),
          type: 'signedOut',
        }
      if (!id || read === undefined || read instanceof RequestError || member)
        return { type: 'signedOut' }
      await backend.end({ id }).catch(() => undefined)
      // A 307 repeats the request with its method and body, such as a bearer POST. A relative path
      // stays on the origin that the browser sees, also behind a proxy. `/.` keeps a `//` path on it.
      const response = new Response(null, {
        headers: {
          'cache-control': 'no-store',
          location: `${url.pathname.startsWith('//') ? '/.' : ''}${page}`,
        },
        status: 307,
      })
      response.headers.append(
        'set-cookie',
        BackendCookie.serialize({ name: BackendCookie.names.session, scope }),
      )
      return { response, type: 'response' }
    }

    const returnPath =
      options.returnTo === undefined
        ? page
        : returnTo(options.returnTo, { origin: url.origin })
    if (mode === 'silent') {
      if (
        !navigation(request) ||
        failed ||
        signedOut(request, { scope }) ||
        checked ||
        (hint &&
          !BackendCookie.hints.some((name) =>
            BackendCookie.get(request, { name, scope }),
          ))
      )
        return leaveSignedOut()
      const response = await redirect(request, {
        accessKey: false,
        organization,
        par: false,
        prompt: 'none',
        // A refused silent sign-in renders the page signed out, also with a `returnTo` elsewhere.
        ...(returnPath === page ? {} : { refusedTo: page }),
        returnTo: returnPath,
        silent: true,
      })
      // A refused start shows no error on a page that requires no sign-in.
      if (response.status !== 302) return leaveSignedOut()
      // The sign-in reads the current Tempo ID session, as a check does, so it saves the mark too.
      const presence = presenceOf(request)
      if (presence)
        response.headers.append(
          'set-cookie',
          presenceCookie({ maxAge: pendingMaxAge, scope, value: presence }),
        )
      return { response, type: 'response' }
    }

    // A request with its own credentials, such as a bearer access token, reaches the route, which
    // reads it with `session.get(request)`.
    if (!navigation(request) && request.headers.has('authorization'))
      return leaveSignedOut()
    if (!navigation(request)) {
      const headers = new Headers({ 'cache-control': 'no-store' })
      if (ended) headers.set('set-cookie', deletion())
      return {
        response: Response.json(
          {
            error: 'login_required',
            error_description:
              'Missing session: the request names no session of the app. Sign in, then send the request again.',
          },
          { headers, status: 401 },
        ),
        type: 'response',
      }
    }
    // A page that requires a session never renders without one, so a refused sign-in receives a
    // page of its own, which starts no new sign-in and so never loops.
    if (failed) return { response: retry(url), type: 'response' }
    return {
      response: await redirect(request, {
        accessKey,
        organization: target,
        par,
        prompt: signedOut(request, { scope }) ? 'login' : undefined,
        returnTo: returnPath,
      }),
      type: 'response',
    }
  }

  /**
   * Starts a sign-in in the dialog under a new session ID, and returns its URL, which the dialog
   * shows in its frame or its popup. The request asks for the popup's compact screens, which the
   * frame drops. It is never pushed, since the frame takes the request's own parameters. An app
   * that [requires pushed requests](https://github.com/tempoxyz/id/blob/main/docs/pushed-authorization-requests.md#required-pushed-requests)
   * signs in through `GET /login` instead.
   */
  async function dialogLogin(request: Request) {
    const refusal = foreign(request)
    if (refusal) return refusal

    const started = await backend
      .start({
        display: 'popup',
        par: false,
        redirectUri: redirectUri(request),
      })
      .catch((error: unknown) => {
        if (BackendSessions.unspent(error)) return undefined
        throw error
      })
    if (!started) return unavailable()
    const { id, sealed, url } = started
    const headers = new Headers({ 'cache-control': 'no-store' })
    for (const cookie of pendingCookies(request, {
      entries: [
        { dialog: true, id, ...(sealed ? { sealed } : {}), startedAt: now() },
        ...pendings(request, { scope }),
      ],
      scope,
    }))
      headers.append('set-cookie', cookie)
    return Response.json({ url }, { headers })
  }

  /**
   * Redeems the callback for the pending session ID, and sets it as the session's cookie. A denial
   * returns to `returnTo` with `error`, such as `/notes?error=access_denied`, so the page shows it,
   * and with `reason` for a refusal that has one, such as `/notes?error=invalid_request&reason=rate_limited`,
   * and sets no session cookie. An expired sign-in, which the store no longer holds, matches no
   * entry, and receives the page of a callback of the dialog, so a tab returns to
   * `/?error=invalid_request`.
   *
   * A callback of the dialog returns a page that posts it to the dialog's page instead, and redeems
   * nothing, since only a popup whose page severed its opener reaches it, such as with the page's
   * `Cross-Origin-Opener-Policy`. That is a callback of `POST /login`, or one that no redirect
   * sign-in of this browser started, such as a signed message's of `dialog.signMessage`. The
   * pending sign-ins stay.
   */
  async function callback(request: Request) {
    const entries = pendings(request, { scope })
    const redirects = entries.filter((entry) => !entry.dialog)
    if (redirects.length === 0) return relay({ scope })

    const url = new URL(request.url)
    // A silent sign-in over a session compares the two users, so the read runs beside the redemption.
    // A read that fails and keeps the session, such as a rate-limited refresh, is `unknown`, which
    // never counts as another user. A refusal that ends the session counts as no session.
    const previous = BackendCookie.get(request, {
      name: BackendCookie.names.session,
      scope,
    })
    const [held, redemption] = await Promise.all([
      previous && redirects.some((entry) => entry.silent)
        ? backend
            .get({ id: previous })
            .catch((error: unknown) =>
              error instanceof RequestError &&
              !(
                BackendSessions.keeps(error) && BackendSessions.transient(error)
              )
                ? undefined
                : ('unknown' as const),
            )
        : undefined,
      redeem(request, { entries: redirects, url }).catch((error: unknown) => {
        if (BackendSessions.unspent(error)) return undefined
        throw error
      }),
    ])
    // A store or Durable Object call that failed before the sign-in was spent answers 503, and keeps
    // the pending cookies, so a reload of the callback redeems it once the store answers again.
    if (!redemption) return unavailable()
    const { match, stale } = redemption
    // The newest check after a switch of Tempo ID session, and whether its page requires an access key.
    const check = (() => {
      const value = BackendCookie.get(request, {
        name: BackendCookie.names.switch,
        scope,
      })
      if (value === undefined) return { id: undefined, keyed: false }
      return { id: value.replace(/!$/, ''), keyed: value.endsWith('!') }
    })()
    // Another `state` names a sign-in that this browser's redirect did not start, such as a signed
    // message's in the dialog's popup. The check runs before the pending sign-in is spent. The
    // sign-ins that the store no longer holds leave the cookie, so they keep no slot from a live one.
    if (!match) {
      const response = relay({ scope })
      if (stale.length > 0)
        for (const cookie of cleared(request, {
          ended: stale,
          entries,
          scope,
        }).getSetCookie())
          response.headers.append('set-cookie', cookie)
      return response
    }

    const { entry, result } = match
    const path = returnTo(entry.returnTo, { origin: url.origin })
    const headers = cleared(request, {
      ended: [entry.id, ...stale],
      entries,
      scope,
    })
    // A refused silent sign-in returns to its page signed out, with no `error`, and checks the
    // browser, so the page never loops. An answer that a silent sign-in cannot pass, such as
    // `login_required`, checks it for an hour. A fault, such as a failed token exchange, for a minute.
    if ('refusal' in result && entry.silent) {
      headers.set(
        'location',
        entry.refusedTo === undefined
          ? path
          : returnTo(entry.refusedTo, { origin: url.origin }),
      )
      const maxAge = SignIn.interactive(result.refusal)
        ? checkedMaxAge
        : retryMaxAge
      // A refused check keeps the session, and checks again as a silent sign-in does, through its
      // own mark. The browser stays unchecked, so a silent sign-in after the session ends still runs.
      const saved = BackendCookie.get(request, {
        name: BackendCookie.names.presence,
        scope,
      })
      if (!entry.check)
        headers.append(
          'set-cookie',
          BackendCookie.serialize({
            maxAge,
            name: BackendCookie.names.checked,
            scope,
            // A refusal for an organization marks only its pages, so other pages still sign in.
            value: refusedMark(request, {
              organization: entry.organization,
              scope,
            }),
          }),
        )
      else if (check.id === entry.id && saved)
        headers.append(
          'set-cookie',
          presenceCookie({ maxAge, scope, value: saved }),
        )
      return new Response(null, { headers, status: 302 })
    }
    // A sign-out after the silent start wins, so the redeemed session ends, and the marks stay.
    if (entry.silent && 'session' in result && signedOut(request, { scope })) {
      await backend.end({ id: result.id }).catch(() => undefined)
      headers.set(
        'location',
        entry.refusedTo === undefined
          ? path
          : returnTo(entry.refusedTo, { origin: url.origin }),
      )
      return new Response(null, { headers, status: 302 })
    }
    if ('refusal' in result) {
      headers.set(
        'location',
        withError(path, {
          error: result.refusal.code,
          origin: url.origin,
          reason: result.refusal.reason,
        }),
      )
      headers.append(
        'set-cookie',
        BackendCookie.serialize({
          maxAge: failedMaxAge,
          name: BackendCookie.names.failed,
          scope,
          value: '1',
        }),
      )
      return new Response(null, { headers, status: 302 })
    }

    // A silent sign-in over a session keeps the session, and ends the new one, if a later check
    // superseded it, if a sign-out ended the held session, if the read of the held session failed,
    // or for the session's own user, whose
    // session keeps its access keys. A failed read checks again a minute later. Another user's
    // session replaces the app's, unless the page requires an access key. Then both end, and the
    // next sign-in requests the access key.
    const saved = entry.silent
      ? BackendCookie.get(request, {
          name: BackendCookie.names.presence,
          scope,
        })
      : undefined
    // Only the newest `prompt=none` sign-in observed the saved mark.
    const newest = entry.silent && check.id === entry.id
    // A later `prompt=none` sign-in, or an interactive one, supersedes an earlier silent one over a
    // session, whose callback then replaces no session. Without a session, the earlier one signs in,
    // but extends no mark.
    if (entry.silent && (previous || entry.check)) {
      const outcome = (() => {
        if (!newest) return 'superseded'
        if (entry.check && held === 'unknown') return 'unknown'
        // A sign-out in another tab, or a check of a page with an access key, ended the held session.
        if (entry.check && (held === undefined || !previous)) return 'ended'
        // A sign-in for another organization replaces the user's session. The switch check names no
        // organization, so the user's session of any organization stays.
        if (
          held !== 'unknown' &&
          held?.method === 'tempo-id' &&
          held.user.id === result.session.user.id &&
          (entry.check ||
            held.user.organization?.id === result.session.user.organization?.id)
        )
          return 'same'
        if (check.id === entry.id && check.keyed) return 'keyed'
        return 'other'
      })()
      if (outcome !== 'other') {
        await backend.end({ id: result.id }).catch(() => undefined)
        headers.set('location', path)
      }
      // The resolved sign-in keeps its mark for as long as a session cookie.
      if (saved && newest && outcome !== 'superseded' && outcome !== 'unknown')
        headers.append('set-cookie', presenceCookie({ scope, value: saved }))
      // The sign-in that the switch cookie names ends here, so the cookie names no finished one.
      if (newest)
        headers.append(
          'set-cookie',
          BackendCookie.serialize({ name: BackendCookie.names.switch, scope }),
        )
      if (outcome === 'superseded' || outcome === 'ended')
        return new Response(null, { headers, status: 302 })
      if (outcome === 'unknown') {
        if (saved)
          headers.append(
            'set-cookie',
            presenceCookie({ maxAge: retryMaxAge, scope, value: saved }),
          )
        return new Response(null, { headers, status: 302 })
      }
      if (outcome === 'same') {
        for (const cookie of signedInCookies(request, {
          scope,
          silent: entry.silent,
        }))
          headers.append('set-cookie', cookie)
        return new Response(null, { headers, status: 302 })
      }
      await replace(request, { id: result.id })
      if (outcome === 'keyed') {
        headers.append(
          'set-cookie',
          BackendCookie.serialize({ name: BackendCookie.names.session, scope }),
        )
        return new Response(null, { headers, status: 302 })
      }
    }
    headers.set('location', path)
    headers.append('set-cookie', sessionCookie(result.session, { scope }))
    if (newest && !(previous || entry.check)) {
      if (saved)
        headers.append('set-cookie', presenceCookie({ scope, value: saved }))
      headers.append(
        'set-cookie',
        BackendCookie.serialize({ name: BackendCookie.names.switch, scope }),
      )
    }
    // A later start saved the mark of another Tempo ID session, so the next page checks this one.
    if (entry.silent && !newest && saved)
      headers.append(
        'set-cookie',
        BackendCookie.serialize({ name: BackendCookie.names.presence, scope }),
      )
    for (const cookie of signedInCookies(request, {
      scope,
      silent: entry.silent,
    }))
      headers.append('set-cookie', cookie)
    return new Response(null, { headers, status: 302 })
  }

  /**
   * Redeems the callback URL that the dialog posts for the pending session ID, sets it as the
   * session's cookie, and returns the session. The callback's `state` must match the pending
   * sign-in that this browser's cookie names, so another site's callback signs no one in. A refusal
   * answers with its OAuth error body and its status, or 503 for an exchange without a response, so
   * the page's `Accounts.RequestError` keeps its `reason` and description. The body holds the
   * refusal's `error`, such as `access_denied`, `error_description`, `field`, `reason`, and
   * `signed_in` for a refusal after the user signed in, such as a refused code exchange. The
   * route deletes the cookies of the sign-in, also for a refused callback, such as a denial or a
   * forged `state`.
   */
  async function dialogCallback(request: Request) {
    const refusal = foreign(request)
    if (refusal) return refusal

    const json = await readJson(request)
    if (json === tooLarge) return refuseTooLarge()
    const body = json as { url?: unknown } | undefined
    const url = typeof body?.url === 'string' ? URL.parse(body.url) : null
    if (!url)
      return Response.json(
        {
          error: 'invalid_request',
          error_description:
            'Invalid body: `url` is not a URL. Send the callback URL of the sign-in as `url`.',
        },
        { status: 400 },
      )

    const entries = pendings(request, { scope })
    const dialogs = entries.filter((entry) => entry.dialog !== false)
    const redemption = await redeem(request, {
      entries: dialogs,
      url,
    }).catch((error: unknown) => {
      if (BackendSessions.unspent(error)) return undefined
      throw error
    })
    // A store or Durable Object call that failed before the sign-in was spent answers 503, and keeps
    // the pending cookies, so the page can post the callback again.
    if (!redemption) return unavailable()
    const { match, refusal: mismatch, stale } = redemption
    // A forged callback ends the dialog's sign-ins, and keeps the redirect sign-ins of other tabs.
    if (!match)
      return refused(mismatch ?? missing(), {
        headers: cleared(request, {
          ended: dialogs.map((entry) => entry.id),
          entries,
          scope,
        }),
      })

    const { entry, result } = match
    const headers = cleared(request, {
      ended: [entry.id, ...stale],
      entries,
      scope,
    })
    if ('refusal' in result) return refused(result.refusal, { headers })

    headers.append('set-cookie', sessionCookie(result.session, { scope }))
    for (const cookie of signedInCookies(request, { scope }))
      headers.append('set-cookie', cookie)
    return Response.json({ session: pageSession(result.session) }, { headers })
  }

  /**
   * Redeems `url` for the sign-in in progress whose `state` it names, of the sign-ins' cookies
   * `entries`. A sign-in of another `state`, or one that the store no longer holds, spends nothing,
   * so every entry is tried at once, and only the one of the callback's `state` redeems a code. Returns
   * the sign-in and its result as `match`, absent when no sign-in matches, and the session IDs that
   * the store no longer holds as `stale`. Without a match, `refusal` is the refusal of the callback's
   * `state`, absent when the store holds no entry. A failure of another entry, such as of its store read,
   * never discards the result of the callback's entry.
   */
  async function redeem(
    request: Request,
    options: { entries: readonly Pending[]; url: URL },
  ): Promise<{
    match?: { entry: Pending; result: Redemption } | undefined
    refusal?: RequestError | undefined
    stale: readonly string[]
  }> {
    const { entries, url } = options
    const settled = await Promise.allSettled(
      entries.map(async (entry) => ({
        entry,
        result: await complete(request, {
          id: entry.id,
          sealed: entry.sealed,
          silent: entry.silent,
          url,
        }),
      })),
    )
    const results = settled.flatMap((item) =>
      item.status === 'fulfilled' ? [item.value] : [],
    )
    const stale = results
      .filter((item) => 'stale' in item.result)
      .map((item) => item.entry.id)

    const match = results.find(
      (item) =>
        !('stale' in item.result) &&
        !('refusal' in item.result && item.result.refusal.field === 'state'),
    ) as { entry: Pending; result: Redemption } | undefined
    if (match) return { match, stale }
    // Without a match, the failed entry can be the callback's own, so its failure surfaces.
    const failed = settled.find((item) => item.status === 'rejected')
    if (failed) throw failed.reason
    // A sign-in that the store no longer holds can be another tab's, so it never answers a callback
    // that can be a dialog popup's.
    const refusal = results
      .map((item) => item.result)
      .find((result) => 'refusal' in result)?.refusal
    return { refusal, stale }
  }

  /**
   * Redeems `url` for the pending session ID `id`, and deletes the session that the cookie named
   * before, without a revocation, beside the index write of the new session's `sid`. A silent
   * sign-in deletes nothing, since its callback compares the users first. Returns the
   * session ID and the session, the refusal, or `stale` for a sign-in that the store no longer holds.
   */
  async function complete(
    request: Request,
    options: {
      id: string
      sealed?: string | undefined
      silent?: true | undefined
      url: URL
    },
  ): Promise<Completion> {
    const { id } = options

    const session = await (async () => {
      try {
        return await operations.complete({
          id,
          // The callback of a silent sign-in decides whether the new session replaces the old one.
          ...(options.silent
            ? {}
            : { replace: () => replace(request, { id }) }),
          sealed: options.sealed,
          url: options.url,
        })
      } catch (error) {
        if (error instanceof PendingNotFoundError)
          return { stale: true } as const
        // A failed store call is no refusal of the sign-in, so it never counts as the match.
        if (BackendSessions.unspent(error)) throw error
        if (error instanceof RequestError) return { refusal: error }
        throw error
      }
    })()
    if ('refusal' in session || 'stale' in session) return session
    return { id, session }
  }

  /**
   * Deletes the session that the request's cookie names, unless it is `id`, since a sign-in over a
   * session replaces it. The deletion sends no revocation, as `save` does. Nothing holds the
   * replaced refresh token any more. If Tempo ID ended that session, such as at a sign-out of Tempo
   * ID, a revocation reads as reuse, and revokes the new session's refresh token too. A Durable
   * Object of an earlier release has no deletion without a revocation, so the call throws a
   * `TypeError`, and the session ends with a revocation, as before. Any other failed deletion sends
   * no revocation, and leaves a session that no cookie names.
   */
  async function replace(request: Request, options: { id: string }) {
    const previous = BackendCookie.get(request, {
      name: BackendCookie.names.session,
      scope,
    })
    if (previous && previous !== options.id)
      await backend
        .end({ id: previous, revoke: false })
        // Workers RPC throws a `TypeError` only for a method that the object lacks. Any other failure
        // sends no revocation, since the replaced token can be one that Tempo ID revoked.
        .catch((error: unknown) =>
          error instanceof TypeError
            ? backend.end({ id: previous })
            : undefined,
        )
        .catch(() => undefined)
  }

  /**
   * Starts a SIWE sign-in under a new session ID, sets the ID as the pending cookie, and returns
   * the message. The sign-in also receives a cookie of its own, so a sign-out ends it after a newer
   * one replaced the pending cookie. Each sign-in in progress past the newest {@link challengeLimit}
   * ends. In the token mode, returns `{ id, message }` without a cookie. A body may name the
   * account that signs as `address`, and the chain that the message names as `chainId`. A chain that
   * is outside the plugin's `chains` receives 400. A request from another origin than the plugin's
   * `origin` receives 403.
   */
  async function siweChallenge(request: Request, actions: create.Siwe) {
    const refusal = foreign(request, { origins: pageOrigins })
    if (refusal) return refusal

    // The body is optional, so a request without one starts the sign-in of an unknown account.
    const json = await readJson(request)
    if (json === tooLarge) return refuseTooLarge()
    const body = json as
      | { address?: unknown; chainId?: unknown }
      | null
      | undefined
    const address = body?.address
    const chainId = body?.chainId
    if (
      address !== undefined &&
      (typeof address !== 'string' ||
        !Address.validate(address, { strict: false }))
    )
      return Response.json(
        {
          error: 'invalid_request',
          error_description:
            'Invalid body: `address` is not an address. Send the address of the account that signs, or no `address`.',
        },
        { status: 400 },
      )
    if (
      chainId !== undefined &&
      (typeof chainId !== 'number' || !Number.isSafeInteger(chainId))
    )
      return Response.json(
        {
          error: 'invalid_request',
          error_description:
            'Invalid body: `chainId` is not a chain ID. Send the ID of the chain to sign in on, or no `chainId`.',
        },
        { status: 400 },
      )

    const started = await actions
      .start({ address, chainId, request })
      .catch((error: unknown) => {
        if (invalid(error)) return error
        if (BackendSessions.unspent(error)) return undefined
        throw error
      })
    if (!started) return unavailable()
    if ('reason' in started) {
      if (started.reason === 'chain')
        return Response.json(
          { error: 'invalid_request', error_description: started.message },
          { status: 400 },
        )
      // The plugin's `origin` refuses a request from another origin, as `foreign` does.
      return Response.json(
        { error: 'forbidden', error_description: started.message },
        { status: 403 },
      )
    }
    const { id, message } = started
    const headers = new Headers({ 'cache-control': 'no-store' })
    // The page of the token mode holds the session ID, which the verify route takes in its body.
    if (token) return Response.json({ id, message }, { headers })
    headers.append(
      'set-cookie',
      BackendCookie.serialize({
        maxAge: pendingMaxAge,
        name: BackendCookie.names.siwe,
        scope,
        value: id,
      }),
    )
    headers.append(
      'set-cookie',
      BackendCookie.serialize({
        maxAge: pendingMaxAge,
        name: `${BackendCookie.siwePrefix}${crypto.randomUUID()}`,
        scope,
        value: id,
      }),
    )
    // The browser forgets an older sign-in only once it ended without a session. Otherwise its cookie
    // stays, so a sign-out still ends it, and the next challenge tries again. The new challenge exists,
<<<<<<< b83fe6d8ff1120e6fd932abd4130c3e264961d89
    // so a failure changes nothing else. A sign-in past the newest {@link challengeCalls} only loses
    // its cookie, without a store call.
    const held = challenges(request, { scope })
    await Promise.all(
      held.slice(0, 1 - challengeLimit).map(async (older, index) => {
        if (index >= held.length - challengeCalls)
=======
    // so a failure changes nothing else.
    await Promise.all(
      challenges(request, { scope })
        .slice(0, 1 - challengeLimit)
        .map(async (older) => {
>>>>>>> 841bc5a06273cc10f9e8e5ec36c8e279a609f84a
          try {
            if (!(await operations.cancel?.({ id: older.id }))) return
          } catch {
            return
          }
<<<<<<< b83fe6d8ff1120e6fd932abd4130c3e264961d89
        headers.append(
          'set-cookie',
          BackendCookie.serialize({ name: older.name, scope }),
        )
      }),
=======
          headers.append(
            'set-cookie',
            BackendCookie.serialize({ name: older.name, scope }),
          )
        }),
>>>>>>> 841bc5a06273cc10f9e8e5ec36c8e279a609f84a
    )
    return Response.json({ message }, { headers })
  }

  /**
   * Verifies the signed message of the SIWE sign-in that the pending cookie names, sets its session
   * ID as the session's cookie, deletes the session that the cookie named before without a
   * revocation, and returns the session. A sign-in with an access key sends `keyAuthorization` in
   * place of `signature`, with its access token in the request's headers. In the token mode,
   * verifies the sign-in of the body's `id`,
   * and returns `{ session, token }` without a cookie. A refused sign-in deletes the pending cookie, since its
   * challenge is spent. It keeps the sign-in's own cookie, since another request can have spent the
   * challenge and still verify it, and a sign-out then ends the sign-in. A malformed body, a request
   * without a challenge, and a message other than the challenge receive 400 `invalid_request`. A
   * signature that is not the account's receives 403 `access_denied`.
   */
  async function siweVerify(request: Request, actions: create.Siwe) {
    const refusal = foreign(request, { origins: pageOrigins })
    if (refusal) return refusal

    const json = await readJson(request)
    if (json === tooLarge) return refuseTooLarge()
    const body = json as
      | {
          address?: unknown
          id?: unknown
          keyAuthorization?: unknown
          message?: unknown
          signature?: unknown
        }
      | null
      | undefined
    const { address, keyAuthorization, message, signature } = body ?? {}
    // A sign-in with an access key sends the signed key authorization in place of the signature,
    // which the plugin checks with the access token of the request.
    const proof = (() => {
      if (typeof signature === 'string' && Hex.validate(signature))
        return { signature }
      if (
        typeof keyAuthorization === 'object' &&
        keyAuthorization !== null &&
        !Array.isArray(keyAuthorization)
      )
        return {
          keyAuthorization:
            keyAuthorization as siwe.complete.Parameters['keyAuthorization'],
          request,
        }
      return undefined
    })()
    if (
      (token && typeof body?.id !== 'string') ||
      typeof address !== 'string' ||
      typeof message !== 'string' ||
      !proof ||
      !Address.validate(address, { strict: false })
    )
      return Response.json(
        {
          error: 'invalid_request',
          error_description: token
            ? 'Invalid body: send the challenge’s `id`, the signed message as `message`, its signature as `signature` or the key authorization that binds it as `keyAuthorization`, and the address of the account that signed as `address`.'
            : 'Invalid body: send the signed message as `message`, its signature as `signature` or the key authorization that binds it as `keyAuthorization`, and the address of the account that signed as `address`.',
        },
        { status: 400 },
      )

    const headers = new Headers({ 'cache-control': 'no-store' })
    const id = token
      ? (body?.id as string)
      : BackendCookie.get(request, { name: BackendCookie.names.siwe, scope })
    if (!token)
      headers.append(
        'set-cookie',
        BackendCookie.serialize({ name: BackendCookie.names.siwe, scope }),
      )
    const session = await (async () => {
      if (!id) return undefined
      try {
        return await actions.complete({ address, id, message, ...proof })
      } catch (error) {
        if (invalid(error)) return error
        throw error
      }
    })()
    if (!session || 'reason' in session) {
      const signer = session?.reason === 'signer'
      return Response.json(
        {
          error: signer ? 'access_denied' : 'invalid_request',
          error_description:
            session?.message ??
            'Missing challenge: no SIWE sign-in is in progress in this browser. Request a new challenge.',
        },
        { headers, status: signer ? 403 : 400 },
      )
    }

    // The page of the token mode holds the session ID as its token, and the browser no cookie.
    if (token)
      return Response.json(
        { session: pageSession(session), token: session.id },
        { headers },
      )
    await replace(request, { id: session.id })
    for (const item of challenges(request, { scope }))
      if (item.id === session.id)
        headers.append(
          'set-cookie',
          BackendCookie.serialize({ name: item.name, scope }),
        )
    headers.append('set-cookie', sessionCookie(session, { scope }))
    for (const cookie of signedInCookies(request, { scope }))
      headers.append('set-cookie', cookie)
    return Response.json({ session: pageSession(session) }, { headers })
  }

  /**
   * Ends the cookie's session, deletes the cookie, and answers 204. Only a request from the app's own
   * origin may sign out, since the browser sends the cookie with a cross-site form post.
   *
   * In the token mode, ends the session of the bearer token without a cookie, also for a request from
   * the plugin's `origin`. A request with both the cookie and a bearer token ends the cookie's
   * session, and needs the app's own origin.
   *
   * The route also ends each sign-in in progress, also a SIWE sign-in, and deletes its cookie. Thus
   * no callback or SIWE verification of a sign-in that started before the sign-out signs the browser
   * in again.
   *
   * If a revocation or the store fails for any session or sign-in that the route ends, the route
   * answers 503 `temporarily_unavailable`. It deletes the cookies anyway.
   */
  async function logout(request: Request) {
    const cookie = BackendCookie.get(request, {
      name: BackendCookie.names.session,
      scope,
    })
    // The browser never adds a bearer token to a cross-site request, so the page's origin may send it.
    // A request with the cookie ends the cookie's session, so it needs the app's own origin.
    const held = cookie ? undefined : bearer(request)
    const refusal = foreign(request, {
      origins: held ? pageOrigins : undefined,
    })
    if (refusal) return refusal

    const id = cookie ?? held
    const headers = new Headers({
      'set-cookie': BackendCookie.serialize({
        name: BackendCookie.names.session,
        scope,
      }),
    })
    // The next sign-in saves the presence mark of its own Tempo ID session.
    if (
      BackendCookie.get(request, { name: BackendCookie.names.presence, scope })
    )
      headers.append(
        'set-cookie',
        BackendCookie.serialize({ name: BackendCookie.names.presence, scope }),
      )
    // The browser keeps its Tempo ID session, so the next sign-in of this browser asks for a new
    // one, and no silent sign-in signs the user in again. A page of the token mode holds no cookie.
    if (!held)
      headers.append(
        'set-cookie',
        BackendCookie.serialize({
          maxAge: sessionMaxAge,
          name: BackendCookie.names.signedOut,
          scope,
          value: '1',
        }),
      )
    // A sign-in that started before the sign-out completes no session after it. A callback that the
    // sign-out overtook can already have stored its session, so the session of each sign-in ends too.
    const entries = pendings(request, { scope })
    if (entries.length > 0)
      for (const cookie of pendingCookies(request, { entries: [], scope }))
        headers.append('set-cookie', cookie)
    // Each SIWE sign-in in progress ends too, also one whose verification runs while a newer challenge
    // holds the pending cookie. The end of its ID deletes the sign-in, so a verification during or
<<<<<<< b83fe6d8ff1120e6fd932abd4130c3e264961d89
    // after the sign-out stores no session, also on another process that shares the store. A SIWE
    // sign-in past the newest {@link challengeCalls} only loses its cookie.
=======
    // after the sign-out stores no session, also on another process that shares the store.
>>>>>>> 841bc5a06273cc10f9e8e5ec36c8e279a609f84a
    const earlier = challenges(request, { scope })
    for (const item of earlier)
      headers.append(
        'set-cookie',
        BackendCookie.serialize({ name: item.name, scope }),
      )
    const challenge = BackendCookie.get(request, {
      name: BackendCookie.names.siwe,
      scope,
    })
    if (challenge)
      headers.append(
        'set-cookie',
        BackendCookie.serialize({ name: BackendCookie.names.siwe, scope }),
      )
    // The cookies go either way. A failed revocation, store, or Durable Object call keeps a session
    // in the store until it expires, and the 503 reports it, also for the session of a sign-in that
    // a callback the sign-out overtook stored.
    // A concurrent callback can leave the legacy pending cookie with the session's own ID.
<<<<<<< b83fe6d8ff1120e6fd932abd4130c3e264961d89
    const ids = new Set(
      [...entries, ...earlier.slice(-challengeCalls)].map((item) => item.id),
    )
=======
    const ids = new Set([...entries, ...earlier].map((item) => item.id))
>>>>>>> 841bc5a06273cc10f9e8e5ec36c8e279a609f84a
    if (id) ids.add(id)
    if (challenge) ids.add(challenge)
    // A custom adapter's synchronous throw fails the end as a rejection does, so the cookies go.
    const ended = await Promise.all(
      Array.from(ids, async (session) => {
        try {
          await backend.end({ id: session })
          return true
        } catch {
          return false
        }
      }),
    )
    if (ended.includes(false))
      return Response.json(
        { error: 'temporarily_unavailable' },
        { headers, status: 503 },
      )
    return new Response(null, { headers, status: 204 })
  }

  /**
   * Ends the sessions of the logout token in the request's form body, and answers 200. A body above
   * 64 KiB receives 413 `invalid_request`, and the route stops at the chunk that crosses 64 KiB. A token that
   * does not verify receives 400 `invalid_request`. A key set that cannot be fetched, or a failed
   * store or Durable Object call, receives 503 `temporarily_unavailable`, so Tempo ID sends the
   * token again.
   */
  async function backchannelLogout(request: Request) {
    const headers = { 'cache-control': 'no-store' }
    // Tempo ID posts the token as `application/x-www-form-urlencoded` (Back-Channel Logout §2.5).
    const body = await read(request, { limit: maxLogoutBodySize }).catch(
      () => '',
    )
    if (body === undefined)
      return Response.json(
        {
          error: 'invalid_request',
          error_description:
            'Request too large: the body exceeds 64 KiB. Send only the logout token as a form field.',
        },
        { headers, status: 413 },
      )
    const logoutToken = new URLSearchParams(body).get('logout_token')
    if (!logoutToken)
      return Response.json(
        {
          error: 'invalid_request',
          error_description:
            'Invalid body: `logout_token` is missing. Send the logout token as a form field.',
        },
        { headers, status: 400 },
      )

    // Any rejection fails the route, also one with a falsy reason.
    const result = await backend.logout({ logoutToken }).then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ error, ok: false as const }),
    )
    if (!result.ok && result.error instanceof LogoutToken.InvalidError)
      return Response.json(
        { error: 'invalid_request', error_description: result.error.message },
        { headers, status: 400 },
      )
    if (!result.ok)
      return Response.json(
        { error: 'temporarily_unavailable' },
        { headers, status: 503 },
      )
    return new Response(null, { headers, status: 200 })
  }

  /**
   * Returns the cookie's user and Tempo Account, or `null`, and deletes a cookie whose session
   * ended. In the token mode, a request without the cookie reads the SIWE session of its bearer
   * token. A refresh with a 408 or 429 status, or a refused redirect, keeps the session, so the route
   * answers 503 `temporarily_unavailable` and keeps the cookie for the next request. A refresh
   * without a response, or with a 5xx status, goes again after one and three more seconds. If none is
   * answered, the session ends, so the route returns `null` and deletes the cookie. Any other
   * refusal, such as `invalid_dpop_proof`, repeats at each read, so the route ends the session as
   * `POST /logout` does, returns `null`, and deletes the cookie. While a sign-in is in progress, such as
   * in another tab, the route keeps the cookie, which that sign-in replaces.
   */
  async function session(request: Request) {
    const cookie = BackendCookie.get(request, {
      name: BackendCookie.names.session,
      scope,
    })
    const held = cookie ? undefined : bearer(request)
    const id = cookie ?? held
    const read = id
      ? await backend.get({ id }).catch((error: unknown) => {
          if (error instanceof RequestError) return error
          // A stored value that holds no valid JSON fails at each read, so it reaches the host.
          if (error instanceof StoreValue.InvalidValueError) throw error
          return unavailable()
        })
      : undefined
    if (read instanceof Response) return read

    // A bearer token names only a SIWE session, as `session.get(request)` reads it.
    const current =
      held && (read instanceof RequestError || read?.method !== 'siwe')
        ? undefined
        : read
    const headers = new Headers({ 'cache-control': 'no-store' })
    // A refresh that ended the session, such as one without a response, leaves nothing for the next
    // request to read, so only a refusal that keeps the session answers 503.
    const kept =
      current instanceof RequestError && BackendSessions.keeps(current)
    if (kept && BackendSessions.transient(current)) return unavailable()
    // The store keeps a session that Tempo ID refused, so the route ends it, which revokes its refresh
    // token. The cookie goes either way, so the page signs in again. A failed end leaves a session
    // that no cookie names, as `/logout` does. A sign-in in progress replaces the cookie instead.
    if (cookie && kept) await backend.end({ id: cookie }).catch(() => undefined)
    if (
      cookie &&
      (!current || current instanceof RequestError) &&
      !signingIn(request)
    )
      headers.set(
        'set-cookie',
        BackendCookie.serialize({ name: BackendCookie.names.session, scope }),
      )
    return Response.json(
      {
        session:
          current && !(current instanceof RequestError)
            ? pageSession(current)
            : null,
      },
      { headers },
    )
  }

  const routes: Record<
    string,
    Partial<Record<'GET' | 'POST', (request: Request) => Promise<Response>>>
  > = {
    [`${base}/backchannel-logout`]: { POST: backchannelLogout },
    [`${base}/callback`]: { GET: callback, POST: dialogCallback },
    [`${base}/login`]: { GET: login, POST: dialogLogin },
    [`${base}/logout`]: { POST: logout },
    [`${base}/session`]: { GET: session },
    ...(siwe
      ? {
          // `siwe({ auth: '/api/auth/siwe' })` on the page posts its signature to the challenge
          // route's parent. `/siwe/verify` serves `dialog({ backend: true })` and earlier releases.
          [`${base}/siwe`]: {
            POST: (request: Request) => siweVerify(request, siwe),
          },
          [`${base}/siwe/challenge`]: {
            POST: (request: Request) => siweChallenge(request, siwe),
          },
          [`${base}/siwe/verify`]: {
            POST: (request: Request) => siweVerify(request, siwe),
          },
        }
      : {}),
  }

  // The routes that the page of the token mode calls from the plugin's `origin`.
  const shared = new Set(
    ['/logout', '/session', '/siwe', '/siwe/challenge', '/siwe/verify'].map(
      (path) => `${base}${path}`,
    ),
  )

  const handler = Handler.from({
    async fetch(request) {
      const { pathname } = new URL(request.url)
      const route = routes[pathname]
      if (!route) return Response.json({ error: 'not_found' }, { status: 404 })
      // The page of the token mode sends no cookie, so its origin reads the responses, and sends
      // its bearer token and JSON bodies after a preflight.
      const origin = request.headers.get('origin')
      const cors =
        origin && pageOrigins?.includes(origin) && shared.has(pathname)
          ? { 'access-control-allow-origin': origin, vary: 'origin' }
          : undefined
      if (cors && request.method === 'OPTIONS')
        return new Response(null, {
          headers: {
            ...cors,
            'access-control-allow-headers': 'authorization, content-type, dpop',
            'access-control-allow-methods': Object.keys(route).join(', '),
            'access-control-max-age': '600',
          },
          status: 204,
        })
      const fn = route[request.method as 'GET' | 'POST']
      if (!fn)
        return Response.json(
          { error: 'method_not_allowed' },
          { headers: { allow: Object.keys(route).join(', ') }, status: 405 },
        )
      const response = await fn(request)
      if (cors)
        for (const [name, value] of Object.entries(cors))
          response.headers.set(name, value)
      return response
    },
  })
  return { ...handler, authenticate }
}

/**
 * The types of `handler.authenticate`, which reads the session of a request, or else signs the
 * browser in through Tempo ID's redirect.
 *
 * | Request | `required` | `silent` |
 * | --- | --- | --- |
 * | The cookie names a live session | `session` | `session` |
 * | With `sessionGrant`, a navigation without a session, with Tempo ID's session grant (`__Secure-tempo-id-grant`) | `session`, with `headers` that set the app's cookie | The same, without an access key, unless a refused check marked the browser in the last hour |
 * | A navigation with a live session of Tempo ID, after the browser switched Tempo ID sessions | `response`: a 302 to Tempo ID with `prompt=none` | The same |
 * | A request with a Tempo ID session without an access key, on a page with `accessKey` | As without a session, for the session's organization if the page names none | `session` |
 * | A navigation without a session | `response`: a 302 to Tempo ID | `response`: a 302 to Tempo ID with `prompt=none`, if a hint cookie is present, else `signedOut` |
 * | Any other request without a session | `response`: a 401 `login_required` | `signedOut` |
 * | Any other request with an `Authorization` header, such as a bearer access token | `signedOut` | `signedOut` |
 * | A request whose session the store fails to read | `response`: a 503 `temporarily_unavailable` | `signedOut`, or the 503 with `organization` |
 * | A request to the handler's own routes, such as `GET /callback` | `signedOut` | `signedOut` |
 * | A page that a refused sign-in returned to, with `error`, in the next 5 minutes, or with any `error` without a cookie | `response`: a 401 page that links to a new sign-in | `signedOut` |
 * | After a sign-out from the app | `response`: a 302 to Tempo ID with `prompt=login` | `signedOut` |
 *
 * Tempo ID's presence mark (`tempo-id-signed-in`) holds a digest of the browser's Tempo ID session.
 * Each check saves it in `__Host-tempo-id.presence`, so the first page after a sign-in checks once. If the two differ, the browser switched Tempo
 * ID sessions, so the silent sign-in checks who is signed in. Another user's session replaces the
 * app's, or ends it on a `required` page with `accessKey`, whose next sign-in requests the access
 * key. The same user keeps the app's session, with its access keys. A refused or failed check keeps
 * it too, and checks again after an hour for an answer that needs a Tempo ID page, else a minute.
 * Without one presence mark, as for an app on another domain, no check runs.
 *
 * Tempo ID's session grant reaches only the servers of first-party apps under its parent domain, such
 * as `tempo.xyz`, with backend sign-in. With `sessionGrant`, such a server exchanges it at the first navigation, so the
 * page renders signed in, with no redirect and no Tempo ID page. A `required` page's `accessKey` must
 * fit the headless ceiling, or the exchange fails, and the redirect follows. A sign-out from the app
 * stops the exchange, as it stops a silent sign-in.
 */
export declare namespace authenticate {
  type Options = {
    /**
     * The access key that a `required` sign-in requests. A request with an access key opens the
     * approval page, also for a signed-in first-party user. A Tempo ID session without an access key,
     * such as of a `silent` sign-in, signs in again, and the new session replaces it. A SIWE session
     * holds no access key, and stays. A function runs once for each request. A `silent` sign-in
     * requests none, also the check after a switch of Tempo ID session, so another user's session
     * holds no access key. Defaults to `false`.
     */
    accessKey?: backend.start.Parameters['accessKey']
    /**
     * Whether a `silent` sign-in runs only with a hint cookie of Tempo ID, `tempo-id-signed-in` or
     * `tempo-id-account`. Tempo ID sets them only on its account hint domain, such as `tempo.xyz`.
     * With `false`, each browser is checked once an hour. Defaults to `true`.
     */
    hint?: boolean | undefined
    /**
     * `required` sends a browser without a session to Tempo ID. `silent` signs it in only if it holds
     * a Tempo ID session, and shows no Tempo ID page. Defaults to `required`.
     */
    mode?: 'required' | 'silent' | undefined
    /**
     * The organization ID, `org_` and 24 base62 characters, whose member signs in. The session grant
     * exchange, the redirect, and each `prompt=none` sign-in name it, as `backend.start` describes.
     * A refused exchange, such as with `sso_required`, falls back to the redirect. Absent, the
     * sign-in names no organization.
     *
     * A session that the cookie names returns only if it names `organization`. Otherwise it signs
     * in again, and the new session replaces it. The check after a switch of the Tempo ID session
     * names no organization.
     *
     * A bearer request or a fetch on a silent page would otherwise reach the route signed out. For
     * these, the session ends, and a 307 repeats the request without its cookie. `session.get`
     * then never reads the refused session.
     *
     * A store of an earlier release, such as a Durable Object not yet deployed, drops
     * `organization` from the redirect. Deploy the store before a page passes it.
     */
    organization?: string | undefined
    /**
     * Whether a `required` sign-in goes to `POST /oauth2/par` first. An app that requires pushed
     * requests sets `true`. Defaults to `false` without `accessKey`, which saves a round, and to
     * the instance's `par` with one. A `silent` sign-in is never pushed.
     */
    par?: boolean | undefined
    /**
     * The app's path to return to after the sign-in, such as `/dashboard` from a login page. A path
     * on another origin returns to `/`. A refused `silent` sign-in still returns to the page.
     * Defaults to the page's path and query.
     */
    returnTo?: string | undefined
    /**
     * Whether a navigation without a session exchanges Tempo ID's session grant, and returns the
     * session with `headers` that set the app's cookie. The app appends `headers` to its response.
     * Otherwise, each navigation exchanges the grant again. Defaults to `false`.
     */
    sessionGrant?: boolean | undefined
    /**
     * The end user's IP address, which Tempo ID counts for the session grant in place of the app
     * server's. Absent, a client that sends forged grants spends the app's quota.
     */
    userIp?: string | undefined
  }

  /**
   * The request's session, a response to return as it is, such as a 302 to Tempo ID, or
   * `signedOut` for a page that renders without a session.
   */
  type ReturnType =
    | {
        /**
         * The headers of a session that the browser's session grant signed in on this request: its
         * `Set-Cookie` values, and `Cache-Control: private, no-store`. Append them to the page's
         * response. Absent for the session of the request's cookie.
         */
        headers?: Headers | undefined
        /** The session that the request's cookie names, or that the session grant signed in. */
        session: backend.Session.Cookie
        /** The request has a session. */
        type: 'session'
      }
    | {
        /** The redirect to Tempo ID, a refusal of the start, or a 401 or 503. */
        response: Response
        /** Return the response as it is. */
        type: 'response'
      }
    | {
        /**
         * The `Set-Cookie` value that deletes the cookie of an ended session, so the next request
         * reads no session, and the `Cache-Control` value that keeps the page out of shared caches. Set
         * them on the page's response. Absent without such a cookie, and during a sign-in, which
         * replaces the cookie.
         */
        headers?: Headers | undefined
        /** The page renders without a session. */
        type: 'signedOut'
      }
}

export declare namespace create {
  type Options = {
    /** The `backend` plugin's actions. */
    backend: Actions
    /** The path that the routes sit under, such as `/api`. Defaults to the root. */
    basePath?: string | undefined
    /**
     * The registered redirect URI that Tempo ID returns to. Defaults to `/callback` under `basePath`,
     * at the request's origin.
     */
    redirectUri?: string | undefined
    /** The `siwe` plugin's actions, which serve the SIWE routes. Absent without the plugin. */
    siwe?: Siwe | undefined
  }

  /** The routes' handler, and {@link authenticate} on the same cookies. */
  type ReturnType = Handler.Handler & {
    /** Returns the request's session, or else signs the browser in, as {@link authenticate} describes. */
    authenticate: (
      request: Request,
      options?: authenticate.Options,
    ) => Promise<authenticate.ReturnType>
  }

  /** The `backend` plugin's actions that the routes call. */
  type Actions = {
    /** The plugin's operations, which it keeps off the namespace's enumerable members. */
    [BackendOperations.key]: backend.Operations
    end: (parameters: backend.end.Parameters) => Promise<void>
    exchange: (
      parameters: backend.exchange.Parameters,
    ) => Promise<backend.exchange.ReturnType>
    get: (parameters: {
      id: string
    }) => Promise<backend.Session.Cookie | undefined>
    logout: (
      parameters: backend.logout.Parameters,
    ) => Promise<backend.logout.ReturnType>
    start: (
      parameters?: backend.start.Parameters,
    ) => Promise<backend.start.ReturnType>
  }

  /** The `siwe` plugin's settings that the routes read. */
  type SiweSettings = siwe.Settings

  /** The `siwe` plugin's actions that the routes call. */
  type Siwe = {
    complete: (
      parameters: siwe.complete.Parameters,
    ) => Promise<backend.Session.Siwe>
    start: (
      parameters: siwe.start.Parameters,
    ) => Promise<{ id: string; message: string }>
  }
}

/**
 * Returns headers that delete the cookies of the sign-ins in progress `ended`. The other sign-ins of
 * `entries`, which other tabs started, keep their cookies.
 */
function cleared(request: Request, options: cleared.Options) {
  const { ended, entries, scope } = options
  const headers = new Headers({ 'cache-control': 'no-store' })
  const rest = entries.filter((entry) => !ended.includes(entry.id))
  for (const cookie of pendingCookies(request, { entries: rest, scope }))
    headers.append('set-cookie', cookie)
  return headers
}

declare namespace cleared {
  type Options = {
    /** The session IDs of the sign-ins that end: the callback's, and those the store no longer holds. */
    ended: readonly string[]
    /** The sign-ins in progress that the request's cookies hold. */
    entries: readonly Pending[]
    /** The scope of the app's cookies. */
    scope: BackendCookie.Scope
  }
}

/**
 * Returns the sign-ins in progress that the request's cookies hold, newest first, without those
 * older than {@link pendingMaxAge}. Each sign-in's own cookie holds it with its flow and path. A
 * sign-in that an earlier release started is in the list cookie, or only in the pending cookie,
 * with its path in the return cookie and its flow in the dialog cookie, as that release writes
 * them.
 */
function pendings(
  request: Request,
  options: { scope: BackendCookie.Scope },
): readonly Pending[] {
  const { scope } = options
  const own = BackendCookie.list(request, {
    prefix: BackendCookie.pendingPrefix,
    scope,
  })
    .flatMap(([name, value]) =>
      entry({ id: name.slice(BackendCookie.pendingPrefix.length), value }),
    )
    // A browser sends cookies of one path oldest first (RFC 6265 §5.4), so the reverse order keeps
    // the newest first among sign-ins that started in the same second.
    .reverse()
  const listed = parse(
    BackendCookie.get(request, { name: BackendCookie.names.pendings, scope }),
  )
  const id = BackendCookie.get(request, {
    name: BackendCookie.names.pending,
    scope,
  })
  const legacy = ((): Pending[] => {
    if (!id || !sessionId.test(id)) return []
    if (
      BackendCookie.get(request, {
        name: BackendCookie.names.dialog,
        scope,
      }) !== undefined
    )
      return [{ dialog: true, id }]
    return [
      {
        dialog: false,
        id,
        returnTo: decode(
          BackendCookie.get(request, {
            name: BackendCookie.names.return,
            scope,
          }),
        ),
      },
    ]
  })()

  // Each sign-in counts once. A sign-in of the earliest release holds no start, and its pending
  // cookie names the newest sign-in, so it comes first.
  const seen = new Set<string>()
  return [...own, ...listed, ...legacy]
    .filter((item) => !seen.has(item.id) && !!seen.add(item.id))
    .sort(
      (a, b) =>
        (b.startedAt ?? Number.MAX_SAFE_INTEGER) -
        (a.startedAt ?? Number.MAX_SAFE_INTEGER),
    )
    .slice(0, pendingLimit)
}

/**
 * Returns the SIWE sign-ins in progress that the request's own cookies of each hold, with the names
 * of the cookies, oldest first, since a browser sends the cookies of one path in the order of their
 * creation (RFC 6265 §5.4). Concurrent challenges can leave more than {@link challengeLimit}. An earlier
 * release sets no such cookie.
 */
function challenges(
  request: Request,
  options: { scope: BackendCookie.Scope },
): readonly { id: string; name: BackendCookie.Name }[] {
  return BackendCookie.list(request, {
    prefix: BackendCookie.siwePrefix,
    scope: options.scope,
  })
    .map(([name, id]) => ({ id, name }))
    .filter((item) => sessionId.test(item.id))
}

/** Returns the sign-ins that the list cookie of an earlier release holds. */
function parse(value: string | undefined): Pending[] {
  if (!value) return []
  // The cookie is the browser's input, so a crafted one names no more sign-ins than a written one.
  return value
    .split('|')
    .slice(0, pendingLimit)
    .flatMap((part) => {
      const index = part.indexOf('.')
      if (index < 0) return []
      return entry({ id: part.slice(0, index), value: part.slice(index + 1) })
    })
}

/**
 * Returns the sign-in `id` that a cookie's `value` holds, as {@link pendingCookies} writes it, or
 * none for a malformed value or a sign-in older than {@link pendingMaxAge}.
 */
function entry(options: { id: string; value: string }): Pending[] {
  const { id, value } = options
  const parts = value.split(':')
  const [head = ''] = parts
  const dialog = head.endsWith('!')
  // A dialog's sign-in holds only its sealed state after the start. A redirect's holds its path, its
  // refusal path, and its sealed state.
  const [path, refused, sealed] = dialog
    ? [undefined, undefined, parts[1]]
    : [parts[1], parts[2], parts[3]]
  // A silent sign-in's start ends with `~`, and a check's with `~~`, which an earlier release's
  // `parseInt` stops at.
  const silent = path !== undefined && head.endsWith('~')
  const check = silent && head.endsWith('~~')
  const started = head.replace(/(?:!|~~?)$/, '')
  // A silent sign-in's organization comes fifth, which an earlier release ignores.
  const organization =
    silent && organizationId.test(parts[4] ?? '') ? parts[4] : undefined
  if (!sessionId.test(id) || !started) return []

  const startedAt = parseInt(started, 36)
  if (!(startedAt + pendingMaxAge > now())) return []
  if (dialog) return [{ dialog, id, ...(sealed ? { sealed } : {}), startedAt }]
  if (path === undefined) return []
  return [
    {
      ...(check ? { check } : {}),
      dialog,
      id,
      ...(organization ? { organization } : {}),
      ...(silent && refused ? { refusedTo: decode(refused) } : {}),
      returnTo: decode(path),
      ...(sealed ? { sealed } : {}),
      ...(silent ? { silent } : {}),
      startedAt,
    },
  ]
}

/** Returns the time in seconds. */
function now() {
  return Math.floor(Date.now() / 1000)
}

/**
 * Returns the `Set-Cookie` value of `session`'s cookie, which lasts as long as the store keeps the
 * session, so a browser that restarts still names it. A session that the store keeps without an
 * expiry keeps its cookie for {@link sessionMaxAge}.
 */
function sessionCookie(
  session: backend.Session.Cookie,
  options: { scope: BackendCookie.Scope },
) {
  const { scope } = options
  const expiresAt = BackendSessions.expiresAt(session)
  return BackendCookie.serialize({
    maxAge:
      expiresAt === undefined
        ? sessionMaxAge
        : Math.max(Math.ceil((expiresAt - Date.now()) / 1000), 0),
    name: BackendCookie.names.session,
    scope,
    value: session.id,
  })
}

/**
 * Returns the `checked` mark after a refused silent sign-in for `organization`. A mark of every page,
 * such as `1`, stays. A list of organizations gains `organization`, and keeps its newest
 * {@link markedOrganizations}. Without `organization`, the mark covers every page.
 */
function refusedMark(
  request: Request,
  options: { organization?: string | undefined; scope: BackendCookie.Scope },
) {
  const { organization, scope } = options
  const mark = BackendCookie.get(request, {
    name: BackendCookie.names.checked,
    scope,
  })
  if (!organization || (mark !== undefined && !mark.startsWith('org_')))
    return '1'
  const listed = (mark?.split('.') ?? []).filter(
    (item) => organizationId.test(item) && item !== organization,
  )
  // A cookie value holds no comma (RFC 6265 §4.1.1), so `.` separates the organizations.
  return [...listed, organization].slice(-markedOrganizations).join('.')
}

/** The most organizations that the `checked` mark lists. */
const markedOrganizations = 10

/** An organization ID in a sign-in's cookie: `org_` and 24 base62 characters. */
const organizationId = /^org_[A-Za-z\d]{24}$/

/** A session ID in a sign-in's cookie: URL-safe Base64, as `backend.start` writes it. */
const sessionId = /^[\w-]{1,128}$/

/**
 * Returns the `Set-Cookie` values that keep the sign-ins in progress `entries`, newest first, and
 * delete the cookie of each other sign-in that `request` holds. Each sign-in has a cookie of its
 * own, under `BackendCookie.pendingPrefix` and its session ID, so concurrent requests of several
 * tabs never replace another tab's sign-in. The value is the sign-in's start in base 36, then `!`
 * for a dialog's, or `:` and the path for a redirect's. Each path is percent-encoded, so it holds no
 * separator. The newest {@link pendingLimit} sign-ins stay while their values fit in
 * {@link pendingBytes}, and a path that alone exceeds it returns to `/`. Only a sign-in without a
 * cookie in `request` receives one, so a response never restores a sign-in that another tab ended.
 *
 * The pending and return cookies hold the newest sign-in as the earliest release writes it, so that
 * release completes it while a deployment runs both. The list cookie of the release before goes,
 * since each of its sign-ins receives a cookie of its own. Each cookie lasts until
 * {@link pendingMaxAge} after its sign-in's start.
 */
function pendingCookies(
  request: Request,
  options: { entries: readonly Pending[]; scope: BackendCookie.Scope },
) {
  const { scope } = options
  const kept = options.entries.slice(0, pendingLimit).map((entry) => ({
    ...entry,
    // A sign-in of the earliest release holds no start, so it starts again here.
    startedAt: entry.startedAt ?? now(),
  }))
  const path = (entry: Pending) => {
    const path = encodeURIComponent(entry.returnTo ?? '/')
    return path.length > pendingBytes ? encodeURIComponent('/') : path
  }
  // A sealed state is URL-safe Base64, which holds no `:`, so it comes last, after `:`.
  const sealed = (entry: Pending) => (entry.sealed ? `:${entry.sealed}` : '')
  /** Returns the value of `entry`'s cookie, with its return and refusal paths. */
  const serialize = (entry: (typeof kept)[number]) => {
    const head = entry.startedAt.toString(36)
    if (entry.dialog) return `${head}!${sealed(entry)}`
    // An earlier release reads the first two parts, so a silent sign-in's refusal path comes third.
    const refused =
      entry.silent && entry.refusedTo !== undefined
        ? `:${encodeURIComponent(entry.refusedTo)}`
        : ''
    // An entry with a sealed state holds the refusal path's part, empty for none.
    const third = refused || (entry.sealed ? ':' : '')
    const mark = (() => {
      if (!entry.silent) return ''
      return entry.check ? '~~' : '~'
    })()
    const path = `${head}${mark}:${encodeURIComponent(entry.returnTo ?? '/')}`
    // A silent sign-in's organization comes fifth, after empty parts for a missing refusal path or
    // sealed state.
    if (entry.silent && entry.organization)
      return `${path}${refused || ':'}${sealed(entry) || ':'}:${entry.organization}`
    return `${path}${third}${sealed(entry)}`
  }
  // A value above the budget, which a browser refuses, returns to `/`: first at a refusal, then
  // also after the sign-in.
  const values = kept.map((entry) =>
    [
      entry,
      {
        ...entry,
        ...(entry.refusedTo === undefined ? {} : { refusedTo: '/' }),
      },
      { ...entry, refusedTo: entry.refusedTo && '/', returnTo: '/' },
    ]
      .map(serialize)
      .reduce((value, fallback) =>
        value.length > pendingBytes ? fallback : value,
      ),
  )
  // The newest entries stay, so an entry that does not fit drops every older one too.
  const overflow = values.findIndex(
    (_, index) =>
      index > 0 && values.slice(0, index + 1).join('').length > pendingBytes,
  )
  const live = overflow === -1 ? kept : kept.slice(0, overflow)
  const maxAge = (entry: { startedAt: number }) =>
    Math.max(entry.startedAt + pendingMaxAge - now(), 0)
  const name = (entry: Pending) =>
    `${BackendCookie.pendingPrefix}${entry.id}` as const

  const present = BackendCookie.list(request, {
    prefix: BackendCookie.pendingPrefix,
    scope,
  }).map(([item]) => item)
  const own = [
    ...live.flatMap((entry, index) =>
      present.includes(name(entry))
        ? []
        : [
            BackendCookie.serialize({
              maxAge: maxAge(entry),
              name: name(entry),
              scope,
              value: values[index]!,
            }),
          ],
    ),
    ...present
      .filter((item) => !live.some((entry) => name(entry) === item))
      .map((item) => BackendCookie.serialize({ name: item, scope })),
    ...(BackendCookie.get(request, {
      name: BackendCookie.names.pendings,
      scope,
    }) === undefined
      ? []
      : [
          BackendCookie.serialize({
            name: BackendCookie.names.pendings,
            scope,
          }),
        ]),
  ]

  const newest = live[0]
  if (!newest)
    return [
      ...own,
      ...[
        BackendCookie.names.dialog,
        BackendCookie.names.pending,
        BackendCookie.names.return,
      ].map((item) => BackendCookie.serialize({ name: item, scope })),
    ]
  return [
    ...own,
    BackendCookie.serialize({
      maxAge: maxAge(newest),
      name: BackendCookie.names.pending,
      scope,
      value: newest.id,
    }),
    newest.dialog
      ? BackendCookie.serialize({ name: BackendCookie.names.return, scope })
      : BackendCookie.serialize({
          maxAge: maxAge(newest),
          name: BackendCookie.names.return,
          scope,
          value: path(newest),
        }),
    // The earliest release takes the newest sign-in for the dialog's while this cookie is present.
    newest.dialog
      ? BackendCookie.serialize({
          maxAge: maxAge(newest),
          name: BackendCookie.names.dialog,
          scope,
          value: '1',
        })
      : BackendCookie.serialize({ name: BackendCookie.names.dialog, scope }),
  ]
}

/** Returns a cookie's percent-decoded value, or `undefined` for a malformed one. */
function decode(value: string | undefined) {
  if (value === undefined) return undefined
  try {
    return decodeURIComponent(value)
  } catch {
    return undefined
  }
}

/**
 * Returns the 403 response to a request from another origin, or `undefined` for the app's own, or
 * for one of `options.origins`, the page's origins of the `siwe` plugin's token mode. The browser sends the
 * cookies with a cross-site form post, so each route that changes them checks. Behind a proxy that
 * changes the URL, the proxy keeps the public origin.
 */
function foreign(
  request: Request,
  options: { origins?: readonly string[] | undefined } = {},
) {
  const origin = request.headers.get('origin')
  if (origin === new URL(request.url).origin) return undefined
  if (origin && options.origins?.includes(origin)) return undefined
  return Response.json(
    {
      error: 'forbidden',
      error_description:
        'Invalid origin: only a request from the app’s own origin can call this route. Send the request from the app’s page.',
    },
    { status: 403 },
  )
}

/**
 * Returns the status of a refused callback: the issuer's own 4xx, 503 for a server fault or an
 * exchange without an answer of the issuer, such as a refused redirect, or 400 for any other refusal, such as a denial, which the callback
 * URL carries.
 *
 * @example
 * ```ts
 * Backend.callbackStatus(new RequestError({ code: 'invalid_grant', message, status: 400 })) // 400
 * ```
 */
export function callbackStatus(refusal: RequestError) {
  if (refusal.status >= 400 && refusal.status < 500) return refusal.status
  // A response accepts no status above 599, so every status from 500 answers as unavailable.
  if (refusal.status >= 500) return 503
  // Only the code exchange and the read of its response mark the user signed in. A status below
  // 400 then means no answer of the issuer, such as no response or a refused redirect, or an answer
  // that does not parse. A denial that the callback URL carries, such as `error=server_error`, has no
  // sign-in, and answers 400.
  if (refusal.signedIn) return 503
  return 400
}

/** Returns the response of `POST /callback` for `refusal`: its error body, at {@link callbackStatus}. */
function refused(refusal: RequestError, options: { headers: Headers }) {
  return Response.json(
    {
      error: refusal.code,
      error_description: refusal.message,
      error_uri: refusal.uri,
      field: refusal.field,
      meta: refusal.meta,
      reason: refusal.reason,
      // The page's `Accounts.RequestError` keeps `signedIn`, such as for a refused code exchange.
      signed_in: refusal.signedIn || undefined,
    } satisfies ErrorBody,
    { headers: options.headers, status: callbackStatus(refusal) },
  )
}

/** Returns the refusal of a callback without a sign-in in progress in this browser. */
function missing() {
  return new RequestError({
    code: 'invalid_request',
    message:
      'Missing sign-in: no sign-in is in progress in this browser, or it expired. Start sign-in again.',
    status: 400,
  })
}

/** Returns whether `error` is the `siwe` plugin's refusal of a sign-in. */
function invalid(error: unknown): error is InvalidError {
  // The routes import no module of the plugin, so the name identifies the class.
  return error instanceof Error && error.name === 'Plugins.siwe.InvalidError'
}

/** Returns the session that the page reads, without tokens. */
function pageSession(session: backend.Session.TempoId): PageSession.TempoId
function pageSession(session: backend.Session.Cookie): PageSession
function pageSession(session: backend.Session.Cookie): PageSession {
  if (session.method === 'siwe')
    return { account: session.address, method: 'siwe' }
  return {
    account: session.accessKey?.account ?? null,
    method: 'tempo-id',
    user: session.user,
  }
}

/**
 * Returns the 401 page of a page that requires a session after a refused sign-in. Its link returns to
 * the page without the callback's `error`, so a click starts a new sign-in.
 */
function retry(url: URL) {
  const target = new URL(url)
  for (const name of ['error', 'error_description', 'field', 'reason'])
    target.searchParams.delete(name)
  // A path such as `//evil.example/` names another host, so the link goes through `returnTo`.
  const href = returnTo(`${target.pathname}${target.search}`, {
    origin: target.origin,
  }).replace(/[&"<>]/g, (character) => `&#${character.charCodeAt(0)};`)
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>Sign-in</title><p>The sign-in did not finish.</p><p><a href="${href}">Sign in again</a></p>`,
    {
      headers: {
        'cache-control': 'no-store',
        'content-security-policy': "default-src 'none'",
        'content-type': 'text/html; charset=utf-8',
        'referrer-policy': 'no-referrer',
      },
      status: 401,
    },
  )
}

/**
 * Returns the page that posts a popup's callback to the dialog's page. The callback URL holds the
 * code, so the page sends no referrer, and its policy runs only its own script.
 */
function relay(options: { scope: BackendCookie.Scope }) {
  const { scope } = options
  const nonce = crypto.randomUUID()
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>Sign-in</title><p>Return to the app’s window to continue.</p><script nonce="${nonce}">${relayScript}</script>`,
    {
      headers: {
        'cache-control': 'no-store',
        'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'`,
        'content-type': 'text/html; charset=utf-8',
        'referrer-policy': 'no-referrer',
        // A tab that no script opened returns to `/` with `error`, which `authenticate` then renders.
        'set-cookie': BackendCookie.serialize({
          maxAge: failedMaxAge,
          name: BackendCookie.names.failed,
          scope,
          value: '1',
        }),
      },
    },
  )
}

/**
 * Returns `value` as a path on the app's own origin, with its query and fragment, or `/` for any
 * other value, such as `//evil.example` or `https://evil.example`. A path that starts with `//`,
 * such as of `//app.example.com//evil.example`, returns `/` too, since a `Location` header reads
 * it as another host.
 */
function returnTo(
  value: string | null | undefined,
  options: { origin: string },
) {
  if (!value?.startsWith('/')) return '/'
  const url = (() => {
    try {
      return new URL(value, options.origin)
    } catch {
      return undefined
    }
  })()
  if (url?.origin !== options.origin || url.pathname.startsWith('//'))
    return '/'
  return `${url.pathname}${url.search}${url.hash}`
}

/**
 * Returns whether Tempo ID answered the request that `error` refuses, or the request received no
 * response. A fault of the instance's own options, such as `expiry_passed`, sends no request, and has
 * status 0 with a `reason` or another code, such as `redirect_refused` for a wrong `url`.
 */
function answered(error: RequestError) {
  if (error.status !== 0) return true
  return error.code === 'server_error' && error.reason === undefined
}

/**
 * Returns the status of a refused start of `GET /login`: the issuer's own 4xx, or 503 for a refusal that
 * can pass at a later request, or for a response below 400 without a valid body, such as a proxy's
 * page, which refuses nothing.
 *
 * @example
 * ```ts
 * Backend.loginStatus(new RequestError({ code: 'server_error', message, status: 0 })) // 503
 * ```
 */
export function loginStatus(refusal: RequestError) {
  if (BackendSessions.transient(refusal) || refusal.status < 400) return 503
  return refusal.status
}

/** Returns the 503 `temporarily_unavailable` response of a failed store or Durable Object call. */
function unavailable() {
  return Response.json(
    { error: 'temporarily_unavailable' },
    { headers: { 'cache-control': 'no-store' }, status: 503 },
  )
}

/** Returns the response to a refused start of a redirect sign-in, as `GET /login` describes. */
function refusedStart(refusal: RequestError) {
  const headers = { 'cache-control': 'no-store' }
  const status = loginStatus(refusal)
  if (status === 503)
    return Response.json(
      { error: 'temporarily_unavailable' },
      { headers, status: 503 },
    )
  return Response.json(
    {
      error: refusal.code,
      error_description: refusal.message,
      error_uri: refusal.uri,
      field: refusal.field,
      meta: refusal.meta,
      reason: refusal.reason,
    },
    { headers, status },
  )
}

/**
 * Returns whether `request` is a browser's navigation of a top-level document. A browser without
 * `Sec-Fetch-Mode` counts if the request is a `GET` that accepts HTML.
 */
function navigation(request: Request) {
  if (request.method !== 'GET') return false
  const mode = request.headers.get('sec-fetch-mode')
  if (mode === null)
    return request.headers.get('accept')?.includes('text/html') ?? false
  const destination = request.headers.get('sec-fetch-dest')
  return (
    mode === 'navigate' && (destination === null || destination === 'document')
  )
}

/**
 * Returns the `Set-Cookie` value that saves Tempo ID's presence mark `value` as the app's, for
 * `maxAge` seconds. A saved mark that expires checks the session again. Defaults to the lifetime of a
 * session cookie.
 */
function presenceCookie(options: {
  maxAge?: number | undefined
  scope: BackendCookie.Scope
  value: string
}) {
  const { scope } = options
  return BackendCookie.serialize({
    maxAge: options.maxAge ?? sessionMaxAge,
    name: BackendCookie.names.presence,
    scope,
    value: options.value,
  })
}

/**
 * Returns Tempo ID's presence mark of `request`, or `undefined` without one. A request with several
 * cookies of its name, such as one scoped to a path, holds no mark, since each path would read
 * another value and check again. A value that no Tempo ID writes, such as one too long to save under
 * the app's name, holds none either.
 */
function presenceOf(request: Request) {
  const values = (request.headers.get('cookie') ?? '')
    .split(';')
    .filter((part) => part.trim().startsWith(`${BackendCookie.hints[0]}=`))
  if (values.length !== 1) return undefined
  const value = BackendCookie.get(request, { name: BackendCookie.hints[0] })
  return value && presenceValue.test(value) ? value : undefined
}

/**
 * Returns Tempo ID's session grant of `request`, or `undefined` without one. A request with several
 * cookies of its name holds none, since one of them can come from another host under the domain.
 */
function grantOf(request: Request) {
  const values = (request.headers.get('cookie') ?? '')
    .split(';')
    .filter((part) => part.trim().startsWith(`${BackendCookie.grant}=`))
  if (values.length !== 1) return undefined
  return BackendCookie.get(request, { name: BackendCookie.grant })
}

/** A presence mark that Tempo ID writes: a digest of 22 URL-safe Base64 characters, or `1` of an earlier release. */
const presenceValue = /^[\w-]{1,64}$/

/**
 * Returns the `Set-Cookie` values that delete the marks of a sign-out, of a refused sign-in, and of a
 * silent check, which a sign-in ends. An interactive sign-in also deletes the saved presence mark and
 * the switch cookie. A pending check then counts as superseded, so its delayed callback replaces no
 * later sign-in. A request without a mark receives no deletion of it, but an interactive sign-in
 * always deletes the switch cookie, since a check can start after the request left.
 *
 * Only the start of a `prompt=none` sign-in saves the presence mark, since that sign-in reads the
 * current Tempo ID session. An interactive sign-in can end under another session than the mark on its
 * callback names, so it deletes the mark, and the first page after it checks the session once.
 */
function signedInCookies(
  request: Request,
  options: { scope: BackendCookie.Scope; silent?: boolean | undefined },
) {
  const { scope } = options
  return [
    BackendCookie.names.checked,
    BackendCookie.names.failed,
    BackendCookie.names.signedOut,
    ...(options.silent ? [] : [BackendCookie.names.presence]),
  ]
    .filter((name) => BackendCookie.get(request, { name, scope }) !== undefined)
    .map((name) => BackendCookie.serialize({ name, scope }))
    .concat(
      // A check can start after the request left, so an interactive sign-in deletes its cookie anyway.
      options.silent
        ? []
        : [
            BackendCookie.serialize({
              name: BackendCookie.names.switch,
              scope,
            }),
          ],
    )
}

/** Returns whether the browser signed out of the app since its last sign-in. */
function signedOut(request: Request, options: { scope: BackendCookie.Scope }) {
  const { scope } = options
  return (
    BackendCookie.get(request, {
      name: BackendCookie.names.signedOut,
      scope,
    }) !== undefined
  )
}

/**
 * Returns the app's path `path` with the callback's `error` in its query, and its `reason`, if the
 * refusal has one, so the page can branch on it, as on `Accounts.RequestError.reason`. The callback
 * owns both parameters: it replaces an `error` or a `reason` that `path` holds, and removes its
 * `reason` for a refusal without one, so the page never reads a `reason` of another refusal.
 */
function withError(
  path: string,
  options: { error: string; origin: string; reason?: string | undefined },
) {
  const url = new URL(path, options.origin)
  url.searchParams.set('error', options.error)
  if (options.reason) url.searchParams.set('reason', options.reason)
  else url.searchParams.delete('reason')
  return `${url.pathname}${url.search}${url.hash}`
}

/**
 * Reads the body of `request` once, as UTF-8 text. Returns `undefined` once the declared or the
 * streamed size exceeds `limit`, in bytes, and cancels the rest of the body. The runtime sets the
 * size of each chunk, so the route reads `limit` bytes and at most the one chunk that crosses it.
 */
/** The result of {@link readJson} for a body above its limit. */
const tooLarge = Symbol('tooLarge')

/**
 * Returns the JSON body of the request, read up to 64 KiB, so that a route stops at the chunk that
 * crosses it. Returns `tooLarge` for a larger body, and `undefined` for a body that is not JSON.
 */
async function readJson(request: Request): Promise<unknown> {
  const text = await read(request, { limit: maxJsonBodySize }).catch(() => '')
  if (text === undefined) return tooLarge
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

/** Answers 413 `invalid_request` to a JSON body above 64 KiB. */
function refuseTooLarge() {
  return Response.json(
    {
      error: 'invalid_request',
      error_description:
        'Request too large: the body exceeds 64 KiB. Send only the fields that the route reads.',
    },
    { status: 413 },
  )
}

async function read(request: Request, options: { limit: number }) {
  const { limit } = options
  if (Number(request.headers.get('content-length')) > limit) {
    // The refusal does not wait for the cancel, which can settle only once the body ends.
    void request.body?.cancel().catch(() => undefined)
    return undefined
  }
  if (!request.body) return ''

  const decoder = new TextDecoder()
  const reader = request.body.getReader()
  let size = 0
  let text = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return text + decoder.decode()
    size += value.byteLength
    if (size > limit) {
      // As above, the refusal does not wait for the cancel.
      void reader.cancel().catch(() => undefined)
      return undefined
    }
    text += decoder.decode(value, { stream: true })
  }
}
