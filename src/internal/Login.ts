/**
 * The sign-in of a first-party app's page on Tempo ID's site, such as `wallet.tempo.xyz` for
 * `id.tempo.xyz`. A signed-out page leaves for the site proxy's sign-in page, such as
 * `tempo.com/login`, with the state of a session handoff. After the sign-in, Tempo ID returns to the
 * page with its session and its hint cookies, so the page authorizes through the session with no code
 * to redeem.
 *
 * A server starts the handoff itself: it keeps the state in a cookie on Tempo ID's account hint domain,
 * which the handoff's finish on Tempo ID's origin reads. So the browser loads the site's sign-in page
 * with no redirect through Tempo ID. A page's script starts at Tempo ID's handoff instead, which sets
 * the state on its own origin. Tempo ID returns only to a page of an enabled first-party app's origin.
 * The module imports only cookie names and hashing, so a server's entry adds no code of the instance.
 * @module
 */
import { Base64, Bytes, Hash } from 'ox'
import * as BackendCookie from './BackendCookie.js'

/** The Tempo ID that a call without `url` signs in at. */
const defaultUrl = 'https://id.tempo.xyz'

/** The site proxy's sign-in page of each Tempo ID that has one, by the Tempo ID's host. */
const sites: Readonly<Record<string, string>> = {
  'id.tempo.xyz': 'https://tempo.com/login',
}

/** Seconds that a handoff's state lasts, as Tempo ID's own state does. */
const stateLifetime = 60 * 60

/** The number of state cookies that a browser holds at most. */
const stateSlots = 8

/** The most states that the page's own state cookie keeps. A start past it drops the oldest. */
const loginLimit = 4

/**
 * The response header that names the page on Tempo ID where a session that the authorization took
 * continues, such as a new user's wallet step. The page navigates there.
 */
export const continueHeader = 'tempo-id-continue'

/** The request header in which a page sends the states of its own state cookie to Tempo ID. */
export const loginHeader = 'tempo-id-login'

/** The path of Tempo ID's handoff finish, the only path that receives a state cookie. */
const finishPath = '/i/session/handoff/finish'

/**
 * Returns whether a cookie string, such as `document.cookie` or a request's `Cookie` header, holds
 * one of Tempo ID's hint cookies, `tempo-id-signed-in` and `tempo-id-account`, which mark a browser
 * with a Tempo ID session. An entry without `=` names no cookie, and an empty value marks no session.
 *
 * @example
 * ```ts
 * import { Login } from 'accounts/hint'
 *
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
 * the response goes straight to the site's sign-in page and sets a state cookie of the handoff,
 * `__Secure-tempo-id-handoff.<slot>`, on Tempo ID's account hint domain, for the handoff's finish
 * only. A browser holds at most eight such cookies. Any host under that domain can set such a cookie,
 * so Tempo ID keeps the session pending until the page's authorization sends the state from
 * `__Host-tempo-id-login`, a cookie of the page's own host. A server returns it in place of a
 * signed-out page, so the
 * browser loads no page that only leaves. The hint cookies, `tempo-id-signed-in` and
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
 * import { Login } from 'accounts/hint'
 *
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
  // request passes, and the page leaves with `Actions.redirect.login` instead.
  if (
    request.headers.get('sec-fetch-dest') !== 'document' ||
    request.headers.get('sec-fetch-mode') !== 'navigate'
  )
    return undefined
  if (hinted(request.headers.get('cookie') ?? '')) return undefined

  const returnTo = options.returnTo ?? request.url
  const site = sites[issuer.hostname]
  if (!site)
    return new Response(null, {
      headers: {
        'cache-control': 'no-store',
        location: url({ returnTo, url: options.url }),
      },
      status: 302,
    })

  // Each state takes one of a few cookie slots, picked by its digest, so concurrent sign-ins, such
  // as one per tab, rarely overwrite another's, and the cookies stay bounded. Only the handoff's
  // finish receives them. A finish without its state starts the sign-in again.
  const now = Math.floor(Date.now() / 1000)
  const state = Base64.fromBytes(crypto.getRandomValues(new Uint8Array(32)), {
    pad: false,
    url: true,
  })
  const digest = Hash.sha256(Bytes.fromString(state), { as: 'Hex' }).slice(2)
  const location = new URL(site)
  location.searchParams.set('return_to', returnTo)
  // The page carries the state's digest, never the state itself.
  location.searchParams.set('handoff', digest)
  const domain = issuer.hostname.split('.').slice(1).join('.')
  // Any host under the domain can set the finish's cookie, so the finish keeps the session pending.
  // The page proves the state from a cookie of its own host, which the page's script reads.
  const kept = [...states(request.headers.get('cookie') ?? ''), state]
  const headers = new Headers({
    'cache-control': 'no-store',
    location: location.href,
  })
  headers.append(
    'set-cookie',
    `${BackendCookie.handoff}.${Number.parseInt(digest.slice(0, 2), 16) % stateSlots}=${state}~${now}; Domain=${domain}; Path=${finishPath}; Max-Age=${stateLifetime}; HttpOnly; Secure; SameSite=Lax`,
  )
  headers.append(
    'set-cookie',
    `${BackendCookie.login}=${kept.slice(-loginLimit).join('.')}; Path=/; Max-Age=${stateLifetime}; Secure; SameSite=Lax`,
  )
  return new Response(null, { headers, status: 302 })
}

/**
 * Returns the header of an authorization from the page with the states of the page's own state
 * cookie, in {@link loginHeader}, or no header. Tempo ID's finish keeps the session of a handoff
 * that `redirect` started pending, and the authorization with the handoff's state takes it.
 */
export function header(): Record<string, string> {
  if (typeof document === 'undefined') return {}
  const cookie = (() => {
    try {
      return document.cookie
    } catch {
      return ''
    }
  })()
  const kept = states(cookie)
  return kept.length > 0 ? { [loginHeader]: kept.join('.') } : {}
}

/**
 * Returns the states of the page's own state cookie in a cookie string, such as `document.cookie`,
 * oldest first. An authorization from the page sends them in {@link loginHeader}.
 */
export function states(cookie: string) {
  const entry = cookie
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${BackendCookie.login}=`))
  return (entry?.slice(BackendCookie.login.length + 1) ?? '')
    .split('.')
    .filter((value) => /^[\w-]{43}$/.test(value))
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
 * Returns the URL of Tempo ID's sign-in that returns to `returnTo`: the session handoff, which loads
 * the site proxy's sign-in page, or Tempo ID's own sign-in page for a Tempo ID without a site proxy.
 * The site's page shows the sign-in form, so call it only for a browser without a Tempo ID session.
 *
 * @example
 * ```ts
 * import { Login } from 'accounts/hint'
 *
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
