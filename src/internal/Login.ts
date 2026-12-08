/**
 * The sign-in of a first-party app's page on Tempo ID's site, such as `wallet.tempo.xyz` for
 * `id.tempo.xyz`. A signed-out page leaves for the site proxy's sign-in page, such as
 * `tempo.com/login`, with the state of a session handoff. After the sign-in, Tempo ID returns to the
 * page, which authorizes through the session with no code to redeem.
 *
 * A server starts the handoff itself: it keeps the state in a cookie on the page's own host, and sends
 * its digest to the sign-in page. So the browser loads the site's sign-in page with no redirect
 * through Tempo ID. Tempo ID's finish keeps the session pending, and the page's authorization sends
 * the state to take it. A page's script starts at Tempo ID's handoff instead, which sets the state on
 * its own origin. Tempo ID returns only to a page of an enabled first-party app's origin.
 * @module
 */
import { Base64, Bytes, Hash } from 'ox'
import * as BackendCookie from './BackendCookie.js'

/** The Tempo ID that a call without `url` signs in at. */
const defaultUrl = 'https://id.tempo.xyz'

/** The site proxy's sign-in page of each Tempo ID that has one, by the Tempo ID's host and port. */
const sites: Readonly<Record<string, string>> = {
  'id.tempo.xyz': 'https://tempo.com/login',
}

/** Seconds that a handoff's state lasts, as Tempo ID's own state does. */
const stateLifetime = 60 * 60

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
 * and `undefined` for any other request. For a Tempo ID with a site proxy, such as `id.tempo.xyz`,
 * the response goes straight to the site's sign-in page with the digest of a new state, and keeps
 * the state in `__Host-tempo-id-login.<slot>`, a cookie of the page's own host. Tempo ID keeps the
 * session pending until the page's authorization sends the state. A host holds at most eight such
 * cookies. A `returnTo` on another host could not send the state, so it goes through the handoff on
 * Tempo ID's origin instead. A server returns it in place of a signed-out page, so the browser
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
  // Tempo ID's finish returns to the page from another origin, with a pending session that the
  // page's authorization takes with its state. A typed URL or the app's own link starts a new
  // handoff, so an unfinished or stale state never keeps a page signed out.
  // Only a Tempo ID with a site takes the state, as `header` sends it to no other.
  const site = Object.hasOwn(sites, issuer.host)
    ? sites[issuer.host]
    : undefined
  const fetched = request.headers.get('sec-fetch-site')
  if (
    site &&
    (fetched === 'cross-site' || fetched === 'same-site') &&
    states(cookie).length > 0
  )
    return undefined

  const returnTo = options.returnTo ?? request.url
  // Only the page's own host reads the state, so a page on another host returns through the
  // handoff on Tempo ID's origin, which keeps the state there.
  if (!site || URL.parse(returnTo)?.origin !== page.origin)
    return new Response(null, {
      headers: {
        'cache-control': 'no-store',
        location: url({ returnTo, url: options.url }),
      },
      status: 302,
    })

  // Each state takes one of a few cookie slots, picked by its digest, so concurrent sign-ins, such
  // as one per tab, rarely overwrite another's, and the cookies stay bounded.
  const state = Base64.fromBytes(crypto.getRandomValues(new Uint8Array(32)), {
    pad: false,
    url: true,
  })
  const digest = Hash.sha256(Bytes.fromString(state), { as: 'Hex' }).slice(2)
  const location = new URL(site)
  location.searchParams.set('return_to', returnTo)
  // The page carries the state's digest, never the state itself.
  location.searchParams.set('handoff', digest)
  return new Response(null, {
    headers: {
      'cache-control': 'no-store',
      location: location.href,
      'set-cookie': `${BackendCookie.login}.${Number.parseInt(digest.slice(0, 2), 16) % BackendCookie.loginSlots}=${state}; Path=/; Max-Age=${stateLifetime}; Secure; SameSite=Lax`,
    },
    status: 302,
  })
}

export declare namespace redirect {
  type Options = {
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
    return Object.hasOwn(sites, new URL(url).host)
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

/** The most sign-ins that a tab starts for one page within {@link loopWindow}. */
const loopLimit = 3

/** Milliseconds within which a sign-in past {@link loopLimit} for one page marks a loop. */
const loopWindow = 60_000

/**
 * Records a page's start of the sign-in that returns to `returnTo` in the tab's `sessionStorage`.
 * Returns `false`, and records nothing, if the tab started {@link loopLimit} sign-ins for the same
 * page within {@link loopWindow} milliseconds. A page that finds no account after each return loops
 * so. The page's origin and path name the page. A tab that cannot use `sessionStorage`, or a
 * `returnTo` that does not parse, records nothing, and returns `true`.
 *
 * @example
 * ```ts
 * if (!Login.start({ returnTo: location.href })) showError()
 * ```
 */
export function start(options: start.Options) {
  try {
    // `new URL`, since `URL.parse` is missing from Safari before 18.
    const page = new URL(options.returnTo)
    const key = `tempo-id:login:${JSON.stringify([
      new URL(options.url ?? defaultUrl).origin,
      `${page.origin}${page.pathname}`,
    ])}`
    const now = Date.now()
    const starts = (() => {
      try {
        const value: unknown = JSON.parse(sessionStorage.getItem(key) ?? '[]')
        return Array.isArray(value) ? value : []
      } catch {
        return []
      }
    })().filter(
      (at): at is number => typeof at === 'number' && now - at < loopWindow,
    )
    if (starts.length >= loopLimit) return false
    sessionStorage.setItem(key, JSON.stringify([...starts, now]))
    return true
  } catch {
    return true
  }
}

export declare namespace start {
  type Options = {
    /** The absolute URL that the sign-in returns to. */
    returnTo: string
    /** Tempo ID's URL, as `url` of `Accounts.create` names it. Defaults to `https://id.tempo.xyz`. */
    url?: string | undefined
  }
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
  value.searchParams.set('return_to', options.returnTo)
  return value.href
}

export declare namespace url {
  type Options = {
    /** The absolute URL that Tempo ID returns to after the sign-in, on an enabled first-party app's origin. */
    returnTo: string
    /** Tempo ID's URL, as `url` of `Accounts.create` names it. Defaults to `https://id.tempo.xyz`. */
    url?: string | undefined
  }
}
