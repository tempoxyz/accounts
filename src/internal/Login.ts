/**
 * The sign-in of a first-party app's page on Tempo ID's site, such as `wallet.tempo.xyz` for
 * `id.tempo.xyz`. A signed-out page leaves for Tempo ID's session handoff, which loads the site
 * proxy's sign-in page, such as `tempo.com/login`. After the sign-in, Tempo ID returns to the page with
 * its session and its hint cookies, so the page authorizes through the session with no code to redeem.
 *
 * The handoff is the first step of the site's sign-in page, so a page that starts there saves the
 * site's own redirect to it. Tempo ID returns only to a page of an enabled first-party app's origin.
 * The module imports only cookie names, so a server's entry adds no code of the instance.
 * @module
 */
import * as BackendCookie from './BackendCookie.js'

/** The Tempo ID that a call without `url` signs in at. */
const defaultUrl = 'https://id.tempo.xyz'

/**
 * Returns a `302` response to Tempo ID's sign-in for a page request without Tempo ID's hint cookies,
 * and `undefined` for any other request. A server returns it in place of a signed-out page, so the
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
  const destination = request.headers.get('sec-fetch-dest')
  if (destination !== null && destination !== 'document') return undefined
  const mode = request.headers.get('sec-fetch-mode')
  if (mode !== null && mode !== 'navigate') return undefined
  // A browser without fetch metadata, such as Safari before 16.4, marks a page request by `Accept`.
  if (mode === null && !html(request.headers.get('accept') ?? ''))
    return undefined
  if (BackendCookie.hinted(request.headers.get('cookie') ?? ''))
    return undefined

  return new Response(null, {
    headers: {
      'cache-control': 'no-store',
      location: url({
        returnTo: options.returnTo ?? request.url,
        url: options.url,
      }),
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

/**
 * Returns whether an `Accept` header offers HTML: a `text/html` range, in any case, without
 * `q=0`.
 */
function html(accept: string) {
  return accept.split(',').some((range) => {
    const [type, ...parameters] = range
      .split(';')
      .map((part) => part.trim().toLowerCase())
    if (type !== 'text/html') return false
    const quality = parameters.find((part) => part.startsWith('q='))
    return quality === undefined || Number(quality.slice(2)) > 0
  })
}
