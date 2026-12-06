/**
 * Tempo ID's hint cookies as a page under Tempo ID's account hint domain reads them. While the
 * browser holds a Tempo ID session, Tempo ID sets the presence mark and the account hint on that
 * domain, such as `tempo.xyz` for `id.tempo.xyz`. A page under it, such as `wallet.tempo.xyz`, then
 * reads in `document.cookie` whether a headless authorization can succeed, with no request. The
 * cookies authorize nothing. Tempo ID's return from a sign-in sets them before the page loads.
 * @module
 */
import type { Config } from '../Accounts.js'
import * as BackendCookie from './BackendCookie.js'
import * as Login from './Login.js'

/**
 * The host of Tempo's Tempo ID. Its account hint domain, `tempo.xyz`, takes cookies. The parent of
 * another Tempo ID's host can be a public suffix, such as `vercel.app`, which takes none.
 */
const tempo = 'id.tempo.xyz'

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
