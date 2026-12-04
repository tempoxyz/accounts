/**
 * Parses the return parameters of Tempo ID's deposit page from a redirect URL, without loading the
 * deposit dialog or popup flow.
 * @module
 */
import type { Config } from '../Accounts.js'

/** The form of `deposit_amount` that Tempo ID's return route sends, such as `25.5`. */
const decimal = /^(?:0|[1-9]\d{0,17})(?:\.\d{1,18})?$/

/**
 * Returns the result of a deposit page opened in `redirect` mode from the redirect URI's page, or
 * `undefined` for a URL without one. Without `url`, it reads the page's URL, and removes the
 * result from the address bar.
 */
export function complete(
  auth: Config,
  options: complete.Options = {},
): complete.ReturnType | undefined {
  const own = options.url === undefined
  // A server render or a React Native app reads no page, so only a call with `url` holds a
  // result there. React Native defines `window` without `location`, so the check reads `document`.
  if (own && typeof document === 'undefined') return undefined
  const url = new URL(options.url ?? window.location.href)
  // A call with `url`, such as on a server, reads no page, so the default comes from `url`.
  const redirectUri = new URL(
    options.redirectUri ?? auth.redirectUri ?? `${url.origin}/`,
  )
  if (url.origin + url.pathname !== redirectUri.origin + redirectUri.pathname)
    return undefined
  // The return route keeps the redirect URI's own parameters first, so a URL without them, such as
  // one with another tenant's state, is not the redirect URI.
  for (const name of new Set(redirectUri.searchParams.keys())) {
    const values = url.searchParams.getAll(name)
    const fixed = redirectUri.searchParams.getAll(name)
    if (fixed.some((value, index) => values[index] !== value)) return undefined
  }
  const result = parse(url, { redirectUri })
  if (!result || !own) return result

  // The return route appends its parameters after the redirect URI's own, so the redirect URI's
  // values stay.
  for (const name of ['deposit_amount', 'deposit_status']) {
    url.searchParams.delete(name)
    for (const value of redirectUri.searchParams.getAll(name))
      url.searchParams.append(name, value)
  }
  window.history.replaceState(window.history.state, '', url.href)
  return result
}

export declare namespace complete {
  type Options = {
    /**
     * The redirect URI that `open` passed to the deposit page. Defaults to the instance's
     * `redirectUri`, or the origin of `url` with `/`.
     */
    redirectUri?: string | undefined
    /** The URL that the deposit page returned to. Defaults to the page's URL. */
    url?: string | URL | undefined
  }

  /** How the deposit page ended, as its return to the redirect URI states. */
  type ReturnType = {
    /**
     * The USD value that the deposit page saw the account receive, or the confirmed amount of a Buy
     * MACH purchase, as a decimal string, such as `25.500000`. Absent unless `status` is
     * `received`, and for a deposit that the page could not value, such as a faucet deposit on a
     * chain whose balance does not load.
     */
    amount?: string | undefined
    /**
     * `received` when the user continued after the page saw a deposit arrive: when Done on a
     * receive screen saw it, after a confirmed Buy MACH purchase, or after the faucet of a test
     * chain funded the account. `continued` when the user selected Continue to the app without a
     * deposit, which only a tab offers.
     */
    status: 'continued' | 'received'
  }
}

/** Parses `deposit_status` and `deposit_amount` appended after `options.redirectUri`'s own parameters. */
function parse(
  url: URL,
  options: parse.Options,
): complete.ReturnType | undefined {
  // The return route appends its parameters after the redirect URI's own, so only the values past
  // the redirect URI's count are the return's.
  const appended = (name: string) =>
    url.searchParams
      .getAll(name)
      .slice(options.redirectUri.searchParams.getAll(name).length)
      .at(-1)
  const status = appended('deposit_status')
  if (status === 'continued') return { status }
  if (status !== 'received') return undefined
  const amount = appended('deposit_amount')
  // Any page can link to the redirect URI, so only a decimal of the return route's form counts.
  return amount === undefined || !decimal.test(amount)
    ? { status }
    : { amount, status }
}

declare namespace parse {
  type Options = {
    /** The redirect URI, whose own parameters the result leaves out. */
    redirectUri: URL
  }
}
