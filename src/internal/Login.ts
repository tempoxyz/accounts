/**
 * The sign-in of a first-party app's page on Tempo ID's site, such as `wallet.tempo.xyz` for
 * `id.tempo.xyz`. A signed-out page leaves for the session handoff on Tempo ID's origin, which keeps
 * the handoff's state and loads the site proxy's sign-in page, such as `tempo.com/login`. After the
 * sign-in, Tempo ID's finish opens a step that waits, such as a wallet upgrade, then returns to the
 * page, which authorizes through the session with no code to redeem.
 *
 * A server also keeps a state in a cookie on the page's own host, which marks the sign-in that the
 * page started. The page's authorization sends it, and takes a session that Tempo ID's finish kept
 * pending for that state. Tempo ID returns only to a page of an enabled first-party app's origin.
 * @module
 */
import { Base64, Bytes, Hash } from 'ox'
import * as BackendCookie from './BackendCookie.js'

/** The Tempo ID that a call without `url` signs in at. */
const defaultUrl = 'https://id.tempo.xyz'

/** Seconds that the page's state cookie lasts, as Tempo ID's own handoff state does. */
const stateLifetime = 60 * 60

/** The host and port of each Tempo ID with a site proxy, whose sign-in runs on the site's page. */
const sites: ReadonlySet<string> = new Set(['id.tempo.xyz'])

/**
 * The response header that names the page on Tempo ID where a session that the authorization took
 * continues, such as a new user's wallet step. The page navigates there.
 */
export const continueHeader = 'tempo-id-continue'

/** The request header in which a page sends the states of its own state cookie to Tempo ID. */
export const loginHeader = 'tempo-id-login'

/**
 * Returns whether a cookie string, such as `document.cookie` or a request's `Cookie` header, holds
 * one of Tempo ID's hint cookies, `tempo-id-signed-in` and `tempo-id-account`, which mark a browser
 * with a Tempo ID session. An entry without `=` names no cookie, and an empty value marks no session.
 *
 * @example
 * ```ts
 * if (!Login.hinted(document.cookie)) location.replace(Login.url({ returnTo: location.href }))
 * ```
 */
export function hinted(cookie: string) {
  return cookie.split(';').some((part) => {
    const index = part.indexOf('=')
    return (
      index > 0 &&
      part.slice(index + 1).trim() !== '' &&
      (BackendCookie.hints as readonly string[]).includes(
        part.slice(0, index).trim(),
      )
    )
  })
}

/**
 * Returns a `302` response to Tempo ID's sign-in for a page request without Tempo ID's hint cookies,
 * and `undefined` for any other request. The response goes to the session handoff on Tempo ID's
 * origin, which keeps the handoff's state there and loads the site proxy's sign-in page, such as
 * `tempo.com/login`. After the sign-in, Tempo ID's finish opens a step that waits, such as a wallet
 * upgrade, then returns to the page with a session. For a Tempo ID with a site proxy, it also sets
 * `__Host-tempo-id-login.<slot>`, a cookie of the page's own host, which marks the sign-in that the
 * page started, so the page's restore authorizes past an earlier sign-out of the app. A host holds
 * at most eight such cookies. A server returns it in place of a signed-out page, so the browser
 * loads no page that only leaves. The hint cookies, `tempo-id-signed-in` and
 * `tempo-id-account`, mark a browser with a Tempo ID session, and Tempo ID sets them on its account
 * hint domain, such as `tempo.xyz`. So only a server under that domain calls it.
 *
 * A request on `http:` or outside Tempo ID's account hint domain passes, since it carries no hint
 * cookie. Call it only where that domain takes cookies, unlike a public suffix such as `vercel.app`. Only
 * a top-level `GET` of a document counts as a page request. A frame, a fetch, and a request that
 * a browser marks as another destination pass, so an app's dialog and a page's API calls never leave.
 * The response is never cached, since the next request of the same URL carries the hint cookies.
 *
 * @example
 * ```ts
 * app.get('/activity', (c) => Login.redirect(c.req.raw) ?? render(c))
 * ```
 */
export function redirect(request: Request, options: redirect.Options = {}) {
  if (request.method !== 'GET') return undefined
  // A host on another site, such as `localhost`, reads no hint cookie, so each request would leave.
  // Tempo ID sets the hint cookies with `Secure`, so a page on `http:` never receives them.
  const page = new URL(request.url)
  const issuer = new URL(options.url ?? defaultUrl)
  if (
    page.protocol !== 'https:' ||
    issuer.protocol !== 'https:' ||
    !BackendCookie.readsHints({ host: page.hostname, issuer: issuer.hostname })
  )
    return undefined
  // Without fetch metadata, such as from Safari before 16.4, a frame looks like a page, so the
  // request passes, and the page leaves with `redirect.login` instead.
  if (
    request.headers.get('sec-fetch-dest') !== 'document' ||
    request.headers.get('sec-fetch-mode') !== 'navigate'
  )
    return undefined
  const cookie = request.headers.get('cookie') ?? ''
  if (hinted(cookie)) return undefined
  // Tempo ID's finish returns to the page from another origin, signed in, or with a pending session
  // that the page's authorization takes with its state. A typed URL or the app's own link starts a
  // new handoff, so an unfinished or stale state never keeps a page signed out.
  // Only a Tempo ID with a site takes the state, as `header` sends it to no other.
  const site = sites.has(issuer.host)
  const fetched = request.headers.get('sec-fetch-site')
  if (
    site &&
    (fetched === 'cross-site' || fetched === 'same-site') &&
    states(cookie).length > 0
  )
    return undefined

  // The handoff starts on Tempo ID's origin, which keeps its state there. Tempo ID's finish then
  // proves the browser itself, so it opens a step that waits, such as a wallet upgrade, before the
  // page loads.
  const returnTo = options.returnTo ?? request.url
  const location = url({ chain: options.chain, returnTo, url: options.url })
  // The page's own state cookie marks the sign-in that the page started, as the page's call clears
  // the signed-out mark. So the page's restore authorizes past an earlier sign-out of the app, and
  // a stale return without a hint cookie renders the page instead of a loop. Only the page's own
  // host reads it.
  if (!site || URL.parse(returnTo)?.origin !== page.origin)
    return new Response(null, {
      headers: { 'cache-control': 'no-store', location },
      status: 302,
    })

  // Each state takes one of a few cookie slots, picked by its digest, so concurrent sign-ins, such
  // as one per tab, rarely overwrite another's, and the cookies stay bounded.
  const state = Base64.fromBytes(crypto.getRandomValues(new Uint8Array(32)), {
    pad: false,
    url: true,
  })
  const digest = Hash.sha256(Bytes.fromString(state), { as: 'Hex' }).slice(2)
  return new Response(null, {
    headers: {
      'cache-control': 'no-store',
      location,
      'set-cookie': `${BackendCookie.login}.${Number.parseInt(digest.slice(0, 2), 16) % BackendCookie.loginSlots}=${state}; Path=/; Max-Age=${stateLifetime}; Secure; SameSite=Lax`,
    },
    status: 302,
  })
}

export declare namespace redirect {
  type Options = {
    /**
     * The name of the chain that the sign-in creates an account on, such as `testnet`, which the
     * page uses. Tempo ID offers a root account on that chain the upgrade to a configurable account.
     * Defaults to none.
     */
    chain?: string | undefined
    /**
     * The absolute URL that Tempo ID returns to after the sign-in, on an enabled first-party app's
     * origin. Defaults to the request's URL.
     */
    returnTo?: string | undefined
    /** Tempo ID's URL, as `url` of `Accounts.create` names it. Defaults to `https://id.tempo.xyz`. */
    url?: string | undefined
  }
}

/**
 * Returns the header of an authorization from the page to the Tempo ID at `url`, with the states of
 * the page's own state cookies, in {@link loginHeader}, or no header. Tempo ID's finish keeps the
 * session of a handoff that `redirect` started pending, and the authorization with the handoff's
 * state takes it. Only a Tempo ID with a site proxy, whose handoff `redirect` starts, receives them.
 */
export function header(url: string): Record<string, string> {
  if (typeof document === 'undefined' || !sited(url)) return {}
  const kept = states(read())
  return kept.length > 0 ? { [loginHeader]: kept.join('.') } : {}
}

/**
 * Deletes the page's own state cookies after an authorization that the Tempo ID at `url` answered
 * with tokens. Only a Tempo ID with a site received them.
 * The browser then holds a live session, which Tempo ID keeps over any other pending one, so no
 * state of another tab's handoff still matters.
 */
export function forget(url: string, options: forget.Options) {
  const { sent } = options
  if (!sited(url) || sent.length === 0) return
  for (const { name, value } of BackendCookie.logins(read()))
    // A state that `redirect` set during the request stays, for its own handoff.
    if (sent.includes(value))
      document.cookie = `${name}=; Path=/; Max-Age=0; Secure; SameSite=Lax`
}

export declare namespace forget {
  type Options = {
    /** The states that the authorization sent, from {@link states}. */
    sent: readonly string[]
  }
}

/**
 * Returns whether the Tempo ID at `url` has a site. It parses with `new URL`, since `URL.parse` is
 * missing from Safari before 18, and this runs in every authorization.
 */
function sited(url: string) {
  try {
    return sites.has(new URL(url).host)
  } catch {
    return false
  }
}

/** Returns `document.cookie`, or an empty string where reading it throws, such as a sandboxed frame. */
export function read() {
  try {
    return document.cookie
  } catch {
    return ''
  }
}

/**
 * Returns the states of the page's own state cookies in a cookie string, such as `document.cookie`.
 * An authorization from the page sends them in {@link loginHeader}.
 */
export function states(cookie: string) {
  return BackendCookie.logins(cookie).map((entry) => entry.value)
}

/**
 * Returns the URL of Tempo ID's sign-in that returns to `returnTo`: the session handoff, which loads
 * the site proxy's sign-in page, or Tempo ID's own sign-in page for a Tempo ID without a site proxy.
 * The site's page shows the sign-in form, so call it only for a browser without a Tempo ID session.
 *
 * @example
 * ```ts
 * location.replace(Login.url({ returnTo: location.href }))
 * ```
 */
export function url(options: url.Options) {
  const value = new URL('/i/session/handoff', options.url ?? defaultUrl)
  if (options.chain) value.searchParams.set('chain', options.chain)
  value.searchParams.set('return_to', options.returnTo)
  return value.href
}

export declare namespace url {
  type Options = {
    /**
     * The name of the chain that the sign-in creates an account on, such as `testnet`, which the
     * page uses. Tempo ID offers a root account on that chain the upgrade to a configurable account.
     * Defaults to none.
     */
    chain?: string | undefined
    /** The absolute URL that Tempo ID returns to after the sign-in, on an enabled first-party app's origin. */
    returnTo: string
    /** Tempo ID's URL, as `url` of `Accounts.create` names it. Defaults to `https://id.tempo.xyz`. */
    url?: string | undefined
  }
}

/**
 * Returns `value` if it names the site proxy's sign-in page of a handoff that a logout started: an
 * `https` or `http` URL of a `/login` page with `handoff`, whose `return_to` is on `origin`.
 * With `chain`, the returned URL names that chain. Returns `undefined` for any other value, such as
 * a `javascript:` URL.
 */
export function signInUrl(
  value: string | undefined,
  options: signInUrl.Options,
) {
  if (!value) return undefined
  // `new URL`, not `URL.parse`, which Safari before 18 lacks.
  const parse = (input: string) => {
    try {
      return new URL(input)
    } catch {
      return undefined
    }
  }
  const url = parse(value)
  if (url?.protocol !== 'https:' && url?.protocol !== 'http:') return undefined
  if (url.pathname !== '/login' || !url.searchParams.get('handoff'))
    return undefined
  const returnTo = parse(url.searchParams.get('return_to') ?? '')
  if (returnTo?.origin !== options.origin) return undefined

  if (options.chain) url.searchParams.set('chain', options.chain)
  return url.href
}

export declare namespace signInUrl {
  type Options = {
    /**
     * The name of the chain that the sign-in creates an account on, such as `testnet`. It replaces
     * the chain that `value` names. Without it, the URL keeps the chain of `value`, if any.
     */
    chain?: string | undefined
    /** The origin of the page that the sign-in returns to. */
    origin: string
  }
}
