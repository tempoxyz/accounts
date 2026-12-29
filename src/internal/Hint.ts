/**
 * The session hint: a cookie that marks a browser whose instance holds a session. A page reads it
 * synchronously at startup, since IndexedDB has no synchronous read, and loads the instance only for
 * a returning visitor. The cookie holds no token. The module imports nothing, so the `accounts/hint`
 * entry adds no code of the instance to a page's first bundle.
 * @module
 */

/** The cookie's name when `hint.cookie` of `Accounts.create` is `true`. */
export const cookie = 'tempo_session'

/** The seconds that the cookie lives after each sign-in or restore: Tempo ID's default refresh token lifetime. */
const maxAge = 30 * 24 * 60 * 60

/** The seconds that the cookie of a sign-in that left the page lives: the lifetime of the sign-in. */
const pendingMaxAge = 60 * 60

/** Returns the name of the cookie that {@link serialize} sets. */
function nameOf(options: serialize.Options) {
  const name = options.cookie ?? cookie
  return options.pending === undefined
    ? name
    : `${pendingPrefix(name)}${options.pending}`
}

/**
 * Returns the start of the name of each cookie that marks a sign-in that left the page. Its dot keeps
 * it apart from the hint of another instance, such as one named `app_pending` beside `app`.
 */
function pendingPrefix(name: string) {
  return `${name}_pending.`
}

/**
 * Returns the `document.cookie` assignment that removes the session hint.
 *
 * @example
 * ```ts
 * import { Hint } from 'accounts/hint'
 *
 * document.cookie = Hint.expire()
 * ```
 */
export function expire(options: expire.Options = {}) {
  return `${nameOf(options)}=; Max-Age=0; Path=/; SameSite=Lax`
}

export declare namespace expire {
  type Options = {
    /** The cookie's name, as `hint.cookie` of `Accounts.create` names it. Defaults to `tempo_session`. */
    cookie?: string | undefined
    /**
     * The ID of a sign-in that left the page, which the cookie marks in place of a session. The
     * cookie's name ends with `_pending.` and the ID, so each sign-in has a cookie of its own, and
     * `has` reads each. Absent, the cookie marks a session.
     */
    pending?: string | undefined
  }
}

/**
 * Returns whether a cookie string, such as `document.cookie` or a request's `Cookie` header, holds
 * the session hint that `Accounts.create` with `hint.cookie` sets. A hint is a guess: the session
 * can end in another context, such as through an expired refresh token. The instance then expires
 * the cookie when it reads no session. A sign-in that left the page counts too, for an hour at most,
 * since only the instance completes it at the return.
 *
 * @example
 * ```ts
 * import { Hint } from 'accounts/hint'
 *
 * if (Hint.has(document.cookie)) {
 *   const { accounts } = await import('./tempo.config.js')
 *   await accounts.session.get()
 * }
 * ```
 */
export function has(value: string, options: has.Options = {}) {
  const name = options.cookie ?? cookie
  return value
    .split(/;\s*/)
    .some(
      (entry) =>
        entry === `${name}=1` ||
        (entry.startsWith(pendingPrefix(name)) && entry.endsWith('=1')),
    )
}

export declare namespace has {
  type Options = Pick<expire.Options, 'cookie'>
}

/**
 * Returns the `document.cookie` assignment that sets the session hint for 30 days, on every path
 * of the origin. With `pending`, it lasts an hour.
 *
 * @example
 * ```ts
 * import { Hint } from 'accounts/hint'
 *
 * document.cookie = Hint.serialize()
 * ```
 */
export function serialize(options: serialize.Options = {}) {
  return `${nameOf(options)}=1; Max-Age=${options.pending === undefined ? maxAge : pendingMaxAge}; Path=/; SameSite=Lax`
}

export declare namespace serialize {
  type Options = expire.Options
}
