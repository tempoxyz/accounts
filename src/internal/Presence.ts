/**
 * Tempo ID's hint cookies as a page under Tempo ID's account hint domain reads them. While the
 * browser holds a Tempo ID session, Tempo ID sets the presence mark and the account hint on that
 * domain, such as `tempo.xyz` for `id.tempo.xyz`. A page under it, such as `wallet.tempo.xyz`, then
 * reads in `document.cookie` whether a headless authorization can succeed, with no request. The
 * cookies authorize nothing. Tempo ID's return from a sign-in sets them before the page loads.
 * @module
 */
import type { Config } from '../Accounts.js'
import * as Api from './Api.js'
import * as BackendCookie from './BackendCookie.js'
import * as Login from './Login.js'

/**
 * The host of Tempo's Tempo ID. Its account hint domain, `tempo.xyz`, takes cookies. The parent of
 * another Tempo ID's host can be a public suffix, such as `vercel.app`, which takes none.
 */
const tempo = 'id.tempo.xyz'

/**
 * Reads `GET /v1/auth/session` with the browser's session cookie, and returns whether the browser
 * holds a Tempo ID session. The request follows no redirect, since a redirect would send the
 * cookie's request to another origin. A timer of `Api.sessionTimeout` aborts the request and its
 * body.
 *
 * @throws {Accounts.RequestError} With `server_error` and status 0, when the check receives no
 *   response, such as offline, or the timer aborts it.
 * @throws {Accounts.RequestError} When Tempo ID refuses the check.
 *
 * @example
 * ```ts
 * const signedIn = await Presence.check(auth)
 * ```
 */
export async function check(auth: Config): Promise<boolean> {
  const answered = Api.answered(auth, {
    message:
      'The authorization received no response. Check the connection, then authorize again.',
  })
  // React Native's `AbortSignal` has no `timeout`, so a timer aborts the controller.
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Api.sessionTimeout)
  try {
    const session = await Api.json<{ user: unknown }>(
      await answered.fetch!(new URL('/v1/auth/session', auth.url), {
        credentials: 'include',
        redirect: 'manual',
        signal: controller.signal,
      }),
    )
    return Boolean(session.user)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Returns what the page reads of the browser's Tempo ID session: `present` with a hint cookie,
 * `absent` without one, and `undefined` where the page cannot read the hint cookies. Those are a page
 * outside a browser, a page outside Tempo ID's account hint domain, a page or a Tempo ID on `http:`
 * (Tempo ID sets the cookies with `Secure`), and a page whose cookies throw on read, such as a
 * sandboxed frame. It also returns `undefined` with `hint: false`.
 */
export function read(
  auth: Config,
  options: read.Options = {},
): 'absent' | 'present' | undefined {
  if (
    options.hint === false ||
    typeof document === 'undefined' ||
    typeof location === 'undefined' ||
    location.protocol !== 'https:'
  )
    return undefined
  // `new URL`, since `URL.parse` is missing from Safari before 18.
  const issuer = (() => {
    try {
      return new URL(auth.url)
    } catch {
      return undefined
    }
  })()
  if (
    !issuer ||
    !(options.hint ?? issuer.hostname === tempo) ||
    issuer.protocol !== 'https:' ||
    !BackendCookie.readsHints({
      host: location.hostname,
      issuer: issuer.hostname,
    })
  )
    return undefined

  const cookie = (() => {
    try {
      return document.cookie
    } catch {
      return undefined
    }
  })()
  if (cookie === undefined) return undefined
  // A handoff's state of the page's own host may hold a pending session, which the authorization
  // takes.
  return Login.hinted(cookie) || Login.states(cookie).length > 0
    ? 'present'
    : 'absent'
}

export declare namespace read {
  type Options = {
    /**
     * Whether the page reads the hint cookies. Defaults to `true` for Tempo's Tempo ID at
     * `id.tempo.xyz`, and `false` for another.
     */
    hint?: boolean | undefined
  }
}
