/**
 * The cookies of the `backend` and `siwe` plugins' routes, and the session ID of the `siwe` plugin's
 * token mode in the `Authorization` header: the session ID, the session ID of a
 * sign-in in progress, the path to return to after it, the mark of a sign-in in the dialog, and the
 * marks of a sign-out, of a refused sign-in, and of a silent check, and the presence mark that the
 * app last saw. It also reads the hint cookies of Tempo ID. Each is `HttpOnly`, `Secure`, and `SameSite=Lax`,
 * with the `__Host-` prefix, so a sibling host cannot set one. A {@link Scope} renames the cookies,
 * for an app that shares its origin with other apps.
 * @module
 */

/** The name of each cookie. The `__Host-` prefix needs `Secure`, `Path=/`, and no `Domain`. */
export const names = {
  /**
   * Present after a refused silent sign-in, so `handler.authenticate` checks the browser again only
   * after it: for an hour if no Tempo ID session showed, and for a minute after any other refusal.
   */
  checked: '__Host-tempo-id.checked',
  /** Present while a sign-in that the dialog started is in progress, for 10 minutes. */
  dialog: '__Host-tempo-id.dialog',
  /**
   * Present for 5 minutes after Tempo ID refused a redirect sign-in, so `handler.authenticate` renders
   * the page with `error` instead of a new redirect.
   */
  failed: '__Host-tempo-id.failed',
  /** The session ID of the newest sign-in in progress, for 10 minutes. */
  pending: '__Host-tempo-id.pending',
  /**
   * The session IDs of the 3 newest sign-ins in progress, each with its flow and its path to return
   * to, as an earlier release writes them. The routes read it, and delete it at their next write of
   * the sign-ins' cookies.
   */
  pendings: '__Host-tempo-id.pendings',
  /**
   * The value of Tempo ID's presence mark (`tempo-id-signed-in`) at the app's last check of the
   * session. If the presence mark differs, the browser switched to another Tempo ID session,
   * so `handler.authenticate` checks the app's session silently. It lasts as long as a session cookie.
   */
  presence: '__Host-tempo-id.presence',
  /** The app's path to return to after the newest sign-in in progress, for 10 minutes. */
  return: '__Host-tempo-id.return',
  /** The session ID. */
  session: '__Host-tempo-id.sid',
  /**
   * Present after a sign-out from the app, until the next sign-in. The browser keeps its Tempo ID
   * session, so `handler.authenticate` redirects with `prompt=login`, and runs no silent sign-in.
   */
  signedOut: '__Host-tempo-id.signed-out',
  /** The session ID of the newest SIWE sign-in in progress, for 10 minutes. */
  siwe: '__Host-tempo-id.siwe',
  /**
   * The session ID of the newest check after a switch of Tempo ID session, then `!` if its page
   * requires an access key, for 10 minutes. Only the callback of that check replaces a session.
   */
  switch: '__Host-tempo-id.switch',
} as const

/**
 * The cookies that Tempo ID sets on its account hint domain, such as `tempo.xyz`, while the browser
 * holds a Tempo ID session: the presence mark first, then the account hint. They authorize nothing.
 * `handler.authenticate` reads them to decide whether a silent sign-in can succeed. The presence
 * mark holds a digest of the Tempo ID session, so a change of it shows a switch of session.
 */
export const hints = ['tempo-id-signed-in', 'tempo-id-account'] as const

/**
 * Returns whether a page at `options.host` receives the {@link hints} of the Tempo ID at
 * `options.issuer`. Tempo ID sets them on its account hint domain, the parent of its own host, such as
 * `tempo.xyz` for `id.tempo.xyz`. So only that domain and its subdomains read them. An issuer host
 * with fewer than three labels, or an IP address, has no such parent. The parent can still be a
 * public suffix, such as `workers.dev`, which takes no cookie, so a caller reads hints only for a
 * Tempo ID whose parent domain takes cookies.
 */
export function readsHints(options: readsHints.Options) {
  // An IP address has no parent domain.
  if (options.issuer.includes(':') || /^[\d.]+$/.test(options.issuer))
    return false
  const parent = options.issuer.split('.').slice(1).join('.')
  if (!parent.includes('.')) return false
  return options.host === parent || options.host.endsWith(`.${parent}`)
}

export declare namespace readsHints {
  type Options = {
    /** The page's hostname. */
    host: string
    /** Tempo ID's hostname. */
    issuer: string
  }
}

/**
 * The name prefix of the cookies on the app's own host that hold the states of the handoffs that
 * `redirect.login` started, one under `<prefix>.<slot>`, one of eight slots that the state's digest
 * picks. No other host reads or sets them. The page sends them with its authorization, which takes
 * the session that the handoff's finish kept pending.
 */
export const login = '__Host-tempo-id-login'

/** The number of state cookies of {@link login} that a page's host holds at most. */
export const loginSlots = 8

/** The exact name of each state cookie of {@link login}, one for each slot. */
const loginName = new RegExp(`^${login}\\.[0-${loginSlots - 1}]$`)

/**
 * Returns the state cookies of {@link login} in a cookie string, such as `document.cookie`, with a
 * well-formed state. A name with leading characters other than SP and HTAB, such as U+00A0, never
 * reads as a host-only cookie's.
 */
export function logins(cookie: string) {
  return entries(cookie).filter(
    (entry) => loginName.test(entry.name) && /^[\w-]{43}$/.test(entry.value),
  )
}

/**
 * The session grant that Tempo ID sets on its account hint domain beside the presence mark. It seals
 * the browser's Tempo ID session, and only Tempo ID opens it. A first-party app's server exchanges it
 * for the user's tokens with `Actions.backend.session.signIn`.
 */
export const grant = '__Secure-tempo-id-grant'

/**
 * The prefix of each cookie of one sign-in in progress, which the session ID of the sign-in follows.
 * Each cookie holds the sign-in's start, its flow, and its path to return to, for 10 minutes. Each
 * sign-in has a cookie of its own, so the concurrent requests of the browser's tabs never replace
 * another tab's sign-in.
 */
export const pendingPrefix = '__Host-tempo-id.pending.'

/**
 * The prefix of the cookie of each SIWE sign-in in progress, which the session ID of the sign-in
 * follows. Each holds the sign-in's start, for 10 minutes. `names.siwe` names only the newest, so a
 * sign-out finds an earlier one, whose verification can still run, through its own cookie.
 */
export const siwePrefix = '__Host-tempo-id.siwe.'

/**
 * The prefix of the cookies of one app. The {@link names} hold the default scope's names. A scope
 * replaces their `tempo-id` with its `prefix`. Each cookie keeps `__Host-` and `Path=/`, so a
 * sibling host cannot set one, and the prefix alone keeps the apps of one origin apart.
 */
export type Scope = {
  /** The part of each name after `__Host-`, such as `tempo-console`. */
  prefix: string
}

/** The scope of the {@link names}: the prefix `tempo-id`. */
export const defaultScope = { prefix: 'tempo-id' } as const satisfies Scope

/** The start of each name of the default scope, except the hint cookies. */
const defaultStart = `__Host-${defaultScope.prefix}.`

/** A cookie's name. */
export type Name =
  | typeof grant
  | `${typeof login}.${string}`
  | (typeof hints)[number]
  | (typeof names)[keyof typeof names]
  | `${typeof pendingPrefix}${string}`
  | `${typeof siwePrefix}${string}`

/**
 * Returns the value of the cookie `name` in `request`'s `Cookie` header, or `undefined` without one.
 *
 * @example
 * ```ts
 * const id = BackendCookie.get(request, { name: BackendCookie.names.session })
 * ```
 */
export function get(
  request: Request,
  options: get.Options,
): string | undefined {
  const header = request.headers.get('cookie')
  if (!header) return undefined
  const name = rename(options.name, options.scope)
  for (const entry of entries(header)) {
    if (entry.name !== name) continue
    return entry.value || undefined
  }
  return undefined
}

export declare namespace get {
  type Options = {
    /** The cookie's name, as the default scope names it. */
    name: Name
    /** The scope of the app's cookies. Defaults to {@link defaultScope}. */
    scope?: Scope | undefined
  }
}

/**
 * Returns the session ID in `request`'s `Authorization: Bearer` header, which a page of the `siwe`
 * plugin's token mode sends in place of the session cookie, or `undefined` without one. A value
 * that is no session ID, such as an access token, returns `undefined`.
 *
 * @example
 * ```ts
 * const id = BackendCookie.bearer(request)
 * ```
 */
export function bearer(request: Request): string | undefined {
  const [scheme, value] = (request.headers.get('authorization') ?? '').split(
    ' ',
  )
  if (scheme?.toLowerCase() !== 'bearer' || !value) return undefined
  // A session ID is 32 random bytes in unpadded URL-safe Base64, which no JWT matches.
  return /^[\w-]{43}$/.test(value) ? value : undefined
}

/**
 * Returns the name and value of each cookie in `request`'s `Cookie` header whose name starts with
 * `prefix`, in the order of the header. A cookie without a value is left out. Each name is the name
 * of the default scope, also under another `scope`.
 *
 * @example
 * ```ts
 * const entries = BackendCookie.list(request, { prefix: BackendCookie.pendingPrefix })
 * ```
 */
export function list(
  request: Request,
  options: list.Options,
): readonly (readonly [Name, string])[] {
  const header = request.headers.get('cookie')
  if (!header) return []
  const prefix = rename(options.prefix, options.scope)
  return entries(header).flatMap((entry) => {
    if (!entry.name.startsWith(prefix) || !entry.value) return []
    return [
      [
        `${options.prefix}${entry.name.slice(prefix.length)}` as Name,
        entry.value,
      ] as const,
    ]
  })
}

export declare namespace list {
  type Options = {
    /** The prefix of the cookies' names, as the default scope names it. */
    prefix: typeof pendingPrefix | typeof siwePrefix
    /** The scope of the app's cookies. Defaults to {@link defaultScope}. */
    scope?: Scope | undefined
  }
}

/**
 * Returns a `Set-Cookie` value for the cookie `name`. Without `value`, it deletes the cookie. Without
 * `maxAge`, the cookie lasts until the browser closes.
 *
 * @example
 * ```ts
 * headers.append('set-cookie', BackendCookie.serialize({ name: BackendCookie.names.session, value: id }))
 * ```
 */
export function serialize(options: serialize.Options): string {
  const { maxAge, name, scope, value } = options
  const attributes = ['Path=/', 'HttpOnly', 'Secure', 'SameSite=Lax']
  if (value === undefined) attributes.push('Max-Age=0')
  else if (maxAge !== undefined) attributes.push(`Max-Age=${maxAge}`)
  return [`${rename(name, scope)}=${value ?? ''}`, ...attributes].join('; ')
}

export declare namespace serialize {
  type Options = {
    /** How long the cookie lasts, in seconds. Absent, until the browser closes. */
    maxAge?: number | undefined
    /** The cookie's name, as the default scope names it. */
    name: Name
    /** The scope of the app's cookies. Defaults to {@link defaultScope}. */
    scope?: Scope | undefined
    /** The cookie's value. Absent, the cookie is deleted. */
    value?: string | undefined
  }
}

/**
 * Returns the name and value of each entry with `=` in a cookie string, such as a `Cookie` header,
 * in its order. As RFC 6265 parses the string, only SP and HTAB at the ends of an entry are whitespace.
 * So a name that starts with another character, such as U+00A0, never reads as a `__Host-` cookie's,
 * which only the app's own host sets.
 */
function entries(cookie: string) {
  return cookie.split(';').flatMap((part) => {
    // A linear scan, since a regular expression that trims both ends runs in quadratic time on a
    // long run of whitespace inside the entry.
    let start = 0
    let end = part.length
    while (start < end && (part[start] === ' ' || part[start] === '\t')) start++
    while (end > start && (part[end - 1] === ' ' || part[end - 1] === '\t'))
      end--
    const entry = part.slice(start, end)
    const index = entry.indexOf('=')
    if (index < 0) return []
    return [{ name: entry.slice(0, index), value: entry.slice(index + 1) }]
  })
}

/**
 * Returns the name of the cookie `name` under `scope`. A hint cookie of Tempo ID keeps its name.
 */
function rename(name: string, scope: Scope | undefined) {
  if (!scope || !name.startsWith(defaultStart)) return name
  return `__Host-${scope.prefix}.${name.slice(defaultStart.length)}`
}
