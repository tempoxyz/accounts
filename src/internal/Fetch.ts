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
 * A redirect to another origin drops the access token, also in a runtime whose `fetch` keeps it.
 *
 * Outside a page, a redirect to the same origin sends a new proof for the next request's method and
 * URL and the nonce that the redirect names. A refusal after a redirect never resends the original
 * request. In a page, the browser follows the redirect with the first proof.
 *
 * If the API refuses a DPoP proof with status 401, `use_dpop_nonce`, and a `DPoP-Nonce` header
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
  return send(auth, options)
}

/** Sends a token request and records the authenticated redirect hop for session recovery. */
export async function send(
  auth: Config,
  options: fetch.Options,
  redirects?: Api.tokenFetch.Redirects,
): Promise<Response> {
  const { accessToken, init = {}, nonces } = options
  // A relative URL resolves against the page, as `fetch` resolves it, so the proof names the URL
  // that the request reaches. Only a relative URL reads `location`, whose getter throws in Deno
  // without `--location`.
  const url = (() => {
    // Outside a page, such as in React Native or Node, no URL resolves a relative one. The check
    // reads the scheme before `location` and before any parse, since React Native's own `URL`
    // accepts a relative URL. As the URL parser does, it drops every tab and newline, and skips
    // leading C0 controls and spaces.
    const text = String(options.url).replace(/[\t\n\r]/g, '')
    let index = 0
    while (text.charCodeAt(index) <= 0x20) index++
    if (!/^[a-z][a-z\d+.-]*:/i.test(text.slice(index))) {
      const base = page()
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
      const base = page()
      if (base === undefined)
        throw new TypeError(
          'Invalid URL: the URL is malformed. Pass a valid absolute URL.',
        )
      return new URL(options.url, base)
    }
  })()
  const method = (init.method ?? 'GET').toUpperCase()
  const send = async (nonce: string | undefined) => {
    let current = nonce
    const tokenHeaders = await Api.tokenHeaders(auth, {
      accessToken,
      method,
      nonce,
      url,
    })
    const headers = Api.requestHeaders(init.headers, { tokenHeaders })
    const proved = 'dpop' in tokenHeaders
    const response = await Api.tokenFetch(auth.fetch ?? globalThis.fetch, {
      init: { ...init, headers, method },
      redirects,
      // A request after a redirect to the same origin needs a proof of its own method and URL.
      sign: proved
        ? (request) => {
            current = request.nonce ?? current
            if (
              request.nonce &&
              (request.refused || nonces?.get(request.url.origin) !== undefined)
            )
              nonces?.set(request.url.origin, request.nonce)
            return Api.tokenHeaders(auth, {
              accessToken,
              method: request.method,
              nonce: current,
              url: request.url,
            })
          }
        : undefined,
      url,
    })
    // Only an API that refused a proof with `use_dpop_nonce` requires a nonce. An API that sends
    // `DPoP-Nonce` without that refusal can refuse the nonce once it expires, so the proofs to it
    // hold none. After the refusal, each `DPoP-Nonce` header names the next nonce (RFC 9449 §8.2).
    const sameOrigin =
      !response.redirected ||
      (response.url && new URL(response.url).origin === url.origin)
    const next =
      proved && sameOrigin ? response.headers.get('dpop-nonce') : null
    if (
      next &&
      (nonces?.get(url.origin) !== undefined || Api.dpopNonce(response))
    )
      nonces?.set(url.origin, next)
    return { proved, response }
  }

  const { proved, response } = await send(nonces?.get(url.origin))
  // An API that requires a DPoP nonce refuses a proof without its current one, and names it in
  // `DPoP-Nonce` (RFC 9449 §9). Only that refusal sends the request again, once.
  const nonce = proved ? Api.dpopNonce(response) : undefined
  if (response.redirected || nonce === undefined || !Api.resendable(init.body))
    return response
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
     * request replaces it. Absent, each call starts without a nonce.
     */
    nonces?: Pick<Map<string, string>, 'get' | 'set'> | undefined
  }

  type Parameters = {
    /**
     * The request's other options, such as `method` and `body`. It keeps its other headers, and
     * its `Authorization` and `DPoP` headers are replaced.
     */
    init?: RequestInit | undefined
    /**
     * The request's URL. A relative URL resolves against the page's URL, as `fetch` resolves it.
     * Outside a page, such as in React Native, a relative URL throws a `TypeError`.
     */
    url: string | URL
  }
}

/**
 * Returns the page's URL, or `undefined` outside a page. A `location` getter that throws, as in
 * Deno without `--location`, counts as no page.
 */
function page(): string | undefined {
  try {
    return globalThis.location?.href
  } catch {
    return undefined
  }
}
