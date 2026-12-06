/**
 * The entry of the session hint and of the sign-in of a first-party app's page, which import only
 * cookie names. A page reads the hint at startup, and loads `accounts` only for a returning visitor.
 * A server answers a signed-out page request with `Login.redirect`.
 *
 * @example
 * ```ts
 * import { Hint } from 'accounts/hint'
 *
 * if (Hint.has(document.cookie)) await import('./tempo.config.js')
 * ```
 * @module
 */
export * as Hint from '../internal/Hint.js'
export * as Login from '../internal/Login.js'
