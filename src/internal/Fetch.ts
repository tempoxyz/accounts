/**
 * The action `fetch`, which `Actions.fetch` exports: a request with an access token, such as to the
 * app's API. The module loads no code of a sign-in, so `session.fetch` loads it with the instance.
 * @module
 */
import type { Config } from '../Accounts.js'
import * as Api from './Api.js'

/**
 * Sends a request with an access token, such as to the app's API. A DPoP token goes with the `DPoP`
 * scheme and a new proof of the instance's `dpop` key for the request's method and URL. Any other
 * token goes as a Bearer token. Calls the instance's `fetch`. Throws `invalid_dpop_proof`, and
 * sends no request, for a DPoP token that the instance's key does not bind, or without a key.
 * A redirect to another origin drops the access token, also in a runtime whose `fetch` keeps it,
 * and no later request of the chain sends it. Outside a page, a redirect to the same origin sends a
 * new proof for its URL and method, with the nonce that the redirect names if the API requires one.
 * In a page, the browser follows each redirect with the first proof, which an API at another URL
 * refuses, so send the request to the final URL.
 *
 * If a 401 response has a `DPoP` challenge with `use_dpop_nonce` and a `DPoP-Nonce` header
 * (RFC 9449 §9), the call sends the request once more with a proof of that nonce.
 * The challenge still applies if the response body fails to decode. A stream body
 * reads once, so the call returns the refusal. With `nonces`, the next call to the API sends the
 * nonce in its first proof, so it needs no second request. A cross-origin API must list `DPoP-Nonce` and
 * `WWW-Authenticate` in `Access-Control-Expose-Headers`.
 *
 * @example
 * ```ts
 * const response = await Actions.fetch(auth, {
 *   accessToken: tokens.accessToken,
 *   url: 'https://api.example.com/me',
 * })
 * ```
 */
export async function fetch(
  auth: Config,
  options: fetch.Options,
): Promise<Response> {
  const { accessToken, init = {}, nonces } = options
  // A relative URL resolves against the document's base URL, as `fetch` resolves it, so the proof
  // names the URL that the request reaches. Only a relative URL reads `location`, whose getter
  // throws in Deno without `--location`.
  const url = (() => {
    // Outside a page, such as in React Native or Node, no URL resolves a relative one. The check
    // reads the scheme before `location` and before any parse, since React Native's own `URL`
    // accepts a relative URL. As the URL parser does, it drops every tab and newline, and skips
    // leading C0 controls and spaces.
    const text = String(options.url).replace(/[\t\n\r]/g, '')
    let index = 0
    while (text.charCodeAt(index) <= 0x20) index++
    if (!/^[a-z][a-z\d+.-]*:/i.test(text.slice(index))) {
      const base = baseUrl()
      // The message never names the URL: its userinfo, query, or fragment can hold a token, and an
      // app shows or logs the message.
      if (base === undefined)
        throw new TypeError(
          'Invalid URL: the URL is relative, and no page resolves it. Pass an absolute URL.',
        )
      return new URL(options.url, base)
    }
    try {
      return new URL(options.url)
    } catch {
      // Outside a page, a malformed URL with a scheme throws its own error. The parse error holds
      // the whole URL in `input`, so the error replaces it and never names the URL.
      const base = baseUrl()
      if (base === undefined)
        throw new TypeError(
          'Invalid URL: the URL is malformed. Pass a valid absolute URL.',
        )
      return new URL(options.url, base)
    }
  })()
  const method = (init.method ?? 'GET').toUpperCase()
  const send = async (nonce: string | undefined) => {
    const tokenHeaders = await Api.tokenHeaders(auth, {
      accessToken,
      method,
      nonce,
      url,
    })
    options.onSend?.()
    const headers = Api.requestHeaders(init.headers, { tokenHeaders })
    const proved = 'dpop' in tokenHeaders
    // The nonce of the next proof after a redirect. A redirect can name a new nonce (RFC 9449 §8.2).
    let current = nonce
    const sent = await Api.tokenFetch(auth.fetch ?? globalThis.fetch, {
      init: { ...init, headers, method },
      // A redirect to the same origin names another URL, and can change the method, so its request
      // sends a new proof. Only an API that requires a nonce gets the nonce of the redirect, which
      // the next call to the origin then sends too.
      sign: proved
        ? (next) => {
            if (current !== undefined && next.nonce !== undefined) {
              current = next.nonce
              nonces?.set(next.url.origin, next.nonce)
            }
            return Api.tokenHeaders(auth, {
              accessToken,
              method: next.method,
              nonce: current,
              url: next.url,
            })
          }
        : undefined,
      url,
    })
    // Only an API that refused a proof with `use_dpop_nonce` requires a nonce. An API that sends
    // `DPoP-Nonce` without that refusal can refuse the nonce once it expires, so the proofs to it
    // hold none. After the refusal, each `DPoP-Nonce` header names the next nonce (RFC 9449 §8.2).
    // After a redirect to another origin, the header names no nonce of the API.
    const { response } = sent
    const answered = proved && sent.answered
    const next = answered ? response.headers.get('dpop-nonce') : null
    if (
      next &&
      (nonces?.get(url.origin) !== undefined || Api.dpopNonce(response))
    )
      nonces?.set(url.origin, next)
    return { answered, response }
  }

  const { answered, response } = await send(nonces?.get(url.origin))
  // An API that requires a DPoP nonce refuses a proof without its current one, and names it in
  // `DPoP-Nonce` (RFC 9449 §9). Only that refusal sends the request again, once.
  const nonce = answered ? Api.dpopNonce(response) : undefined
  if (nonce === undefined || !Api.resendable(init.body)) return response
  void response.body?.cancel().catch(() => undefined)
  return (await send(nonce)).response
}

export declare namespace fetch {
  type Options = Parameters & {
    /** The access token, from any sign-in or refresh. */
    accessToken: string
    /**
     * The DPoP nonce of each API, by origin. The first proof holds the nonce of the URL's origin.
     * A `use_dpop_nonce` refusal sets the nonce, and then each `DPoP-Nonce` header of a DPoP
     * request replaces it. A response of another origin changes no nonce, except in a page or with a
     * `fetch` that follows redirects itself. Absent, each call starts without a nonce.
     */
    nonces?: Pick<Map<string, string>, 'get' | 'set'> | undefined
    /**
     * Runs right before each request that carries the access token, so a caller tells a failed
     * request from a failure before it. Absent, the call reports none.
     */
    onSend?: (() => void) | undefined
  }

  type Parameters = {
    /**
     * The request's other options, such as `method` and `body`. It keeps its other headers, and
     * its `Authorization` and `DPoP` headers are replaced.
     */
    init?: RequestInit | undefined
    /**
     * The request's URL. A relative URL resolves against the document's base URL, such as of
     * `<base href="/">`, as `fetch` resolves it. A base URL of another origin does not apply, so
     * the access token stays at the page's origin.
     * Outside a page, such as in React Native, a relative URL throws a `TypeError`.
     */
    url: string | URL
  }
}

/**
 * Returns the URL that a relative URL resolves against: the document's base URL, such as of
 * `<base href="/">`, or the page's URL in a worker. Returns the page's URL for a base URL of another
 * origin, such as of a CDN, so a relative URL never sends the access token there. Returns it too for
 * a page whose scheme has no origin, such as `app:`. Returns `undefined` outside a page. A `location`
 * getter that throws, as in Deno without `--location`, counts as no page.
 */
export function baseUrl(): string | undefined {
  try {
    const page = globalThis.location?.href
    const base = globalThis.document?.baseURI
    // An element named `baseURI`, such as an image, hides the property of the document.
    if (page === undefined || typeof base !== 'string') return page
    const { origin } = new URL(page)
    // Each URL whose scheme has no origin, such as of a native shell, serializes it as `null`.
    return origin !== 'null' && new URL(base).origin === origin ? base : page
  } catch {
    return undefined
  }
}
