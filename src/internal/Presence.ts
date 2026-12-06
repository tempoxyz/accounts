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

/**
 * Returns what the page reads of the browser's Tempo ID session: `present` with a hint cookie,
 * `absent` without one, and `undefined` where the page cannot read the hint cookies. Those are a page
 * outside a browser, a page outside Tempo ID's account hint domain, and a page or a Tempo ID on `http:`,
 * since Tempo ID sets the cookies with `Secure`.
 */
export function read(auth: Config): 'absent' | 'present' | undefined {
  if (typeof document === 'undefined' || typeof location === 'undefined')
    return undefined
  const issuer = URL.parse(auth.url)
  if (
    !issuer ||
    issuer.protocol !== 'https:' ||
    location.protocol !== 'https:' ||
    !BackendCookie.readsHints({
      host: location.hostname,
      issuer: issuer.hostname,
    })
  )
    return undefined

  const names = document.cookie
    .split(';')
    .map((entry) => entry.slice(0, entry.indexOf('=')).trim())
  return BackendCookie.hints.some((name) => names.includes(name))
    ? 'present'
    : 'absent'
}
