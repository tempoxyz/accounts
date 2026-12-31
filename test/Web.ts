/**
 * What the specs of the web test app share: the URL of a page with the query that sets its options,
 * the first step of a test that signs in on the custom page or through the dialog, or that registers
 * a passkey account, and the console error of a response that Tempo ID refused.
 * @module
 */
import type { Page } from '@playwright/test'
import type { Permissions } from 'accounts'
import type { Funding } from 'accounts/internal'
import { Json } from 'ox'
import * as Apps from './Apps.js'
import * as Chain from './Chain.js'
import * as Playwright from './Playwright.js'
import { expect, test } from './Playwright.js'

/** The options of a deposit, as the `deposit` and `funding` parameters of a page's query take them. */
export type Deposit = {
  /** The Tempo Account that the deposit page funds. Defaults to the session's. */
  address?: `0x${string}` | undefined
  /** The amount that the app needs in the Tempo Account, as a decimal string. */
  amount?: string | undefined
  /** The chain of the deposit. Defaults to the instance's. */
  chainId?: number | undefined
  /** The currency of the amount, such as `USD`. */
  currency?: string | undefined
  /** How the deposit page shows. Defaults to the frame of a dialog. */
  mode?: 'popup' | 'redirect' | undefined
  /** The URL that a redirect returns to. */
  redirectUri?: string | undefined
  /** The token of the amount: a symbol, or an address. */
  token?: string | undefined
}

/** The access key of a session, as a page of the web test app shows it. */
export type Key = {
  /** The Tempo Account that the access key acts for. */
  account: `0x${string}`
  /** The expiry in Unix seconds, or `null` for an access key that never expires. */
  expiry: number | null
  /** The access key's address. */
  id: `0x${string}`
}

/** The options that the dialog page passes to `pay.preload` at its start. */
export type Payment = {
  /** The Tempo Account that the payment pays from. Defaults to the session's. */
  account?: `0x${string}` | undefined
  /** The chain of the payment. Defaults to the instance's. */
  chainId?: number | undefined
}

/** The console error that the browser logs for a response with each failure status. */
export const consoleErrors = {
  400: 'Failed to load resource: the server responded with a status of 400 (Bad Request)',
  401: 'Failed to load resource: the server responded with a status of 401 (Unauthorized)',
  403: 'Failed to load resource: the server responded with a status of 403 (Forbidden)',
  404: 'Failed to load resource: the server responded with a status of 404 (Not Found)',
  503: 'Failed to load resource: the server responded with a status of 503 (Service Unavailable)',
} as const

/**
 * Signs `email` in with the app's own form on the custom page of the web test app, with the options
 * of the page's query, and funds its Tempo Account, as the first step of a test. Returns the
 * session's access key. The page signs in for the app that holds `tempo-id:sign` unless the query
 * names another, since only such an app's own form creates the passkey account of a new user, whose
 * proof signs the access key.
 */
export function enter(page: Page, options: enter.Options) {
  const {
    capture,
    clientId = Apps.web.clientIdSign,
    code,
    email,
    ...query
  } = options
  return test.step('signs in with the app’s own form, and funds the account', async () => {
    await page.goto(url({ ...query, clientId }))
    const session = await Playwright.signIn_custom(page, { code, email })
    expect(session.state).toBe('fulfilled')
    const key: Key = session.value.key
    await Chain.fund({ address: key.account })

    await capture('signed in')
    return key
  })
}

export declare namespace enter {
  type Options = Omit<url.Options, 'path'> & {
    /** Adds a screenshot of the page to the report. */
    capture: (name: string) => Promise<void>
    /** Returns the code that the inbox holds for an address. */
    code: Playwright.Code
    /** The address to sign in. */
    email: string
  }
}

/**
 * Signs `email` in through the dialog of a page of the web test app, the dialog page by default,
 * with the options of the page's query, and funds its Tempo Account unless `fund` is `false`, as the first step of a
 * test. Returns the session's access key.
 */
export function enter_dialog(page: Page, options: enter_dialog.Options) {
  const {
    capture,
    code,
    email,
    fund = true,
    name = 'Sign in',
    path = Apps.web.paths.dialog,
    ...query
  } = options
  return test.step('signs in through the dialog', async () => {
    await page.goto(url({ ...query, path }))
    await Playwright.start(page, { name })
    await Playwright.signIn(await Playwright.dialog(page), { code, email })
    const session = await Playwright.outcome(page, { name })
    expect(session.state).toBe('fulfilled')
    const key: Key = session.value.key
    if (fund) await Chain.fund({ address: key.account })

    await capture('signed in')
    return key
  })
}

export declare namespace enter_dialog {
  type Options = enter.Options & {
    /** Whether the faucet funds the Tempo Account. Defaults to `true`. */
    fund?: boolean | undefined
    /** The label of the sign-in action's control. Defaults to `Sign in`. */
    name?: string | undefined
    /** The path of a page that signs in through the dialog. Defaults to the dialog page's. */
    path?: string | undefined
  }
}

/**
 * Signs `email` in as a new user with the app's own form on the custom page of the web test app, for
 * the app that holds `tempo-id:sign` unless the query names another, as the first step of a test.
 * The sign-in registers a passkey on `authenticator`, which owns the user's Tempo Account and signs
 * the access key, if the query requests one. Returns the Tempo Account.
 */
export function enroll(
  page: Page,
  options: enroll.Options,
): Promise<enroll.ReturnType> {
  const {
    authenticator,
    capture,
    clientId = Apps.web.clientIdSign,
    code,
    email,
    ...query
  } = options
  return test.step('signs in with the app’s own form, and registers a passkey', async () => {
    await page.goto(url({ ...query, clientId }))
    const session = await Playwright.signIn_custom(page, { code, email })
    // The session names its address only with a challenge's signature, and its access key always.
    const account = session.value?.key?.account ?? session.value?.address
    expect(account).toMatch(/^0x/)
    expect(await authenticator.credentials()).toHaveLength(1)

    await capture('registered a passkey')
    return { account }
  })
}

export declare namespace enroll {
  type Options = enter.Options & {
    /** The virtual authenticator of the page, which holds the passkey. */
    authenticator: Playwright.authenticator.ReturnType
  }

  type ReturnType = {
    /** The Tempo Account that the passkey owns. */
    account: `0x${string}`
  }
}

/**
 * Returns the URL of a page of the web test app, with the query that sets the page's options. The
 * module documentation of `test/apps/web/App.tsx` states the effect of each parameter.
 */
export function url(options: url.Options = {}) {
  const {
    accessKey,
    deposit,
    funding,
    origin = Apps.web.url,
    path = Apps.web.paths.custom,
    payment,
    ...query
  } = options
  const params = new URLSearchParams(query)
  if (accessKey !== undefined)
    params.set('accessKey', accessKey ? Json.stringify(accessKey) : 'false')
  if (deposit) params.set('deposit', JSON.stringify(deposit))
  if (funding) params.set('funding', JSON.stringify(funding))
  if (payment)
    params.set(
      'payment',
      typeof payment === 'string' ? payment : JSON.stringify(payment),
    )
  return `${origin}${path}?${params}`
}

export declare namespace url {
  type Options = {
    /**
     * The permissions of each access key that the page requests, or `false` for a sign-in that
     * requests none. Defaults to the page's own.
     */
    accessKey?: Permissions.Permissions | false
    /** A message that the page's "Sign in" and "Authorize" controls sign. */
    challenge?: string
    /** The IDs of the chains that the instance of the chains page serves, such as `1337,31318`. */
    chains?: string
    /** Another app of `Apps.registrations`, in place of the build's. */
    clientId?: string
    /** `1` for the dialog page's default dialog, with no sign-in plugin. */
    default?: '1'
    /** The options of the page's "Deposit" and "Preload the deposit page" controls. */
    deposit?: Deposit
    /** `1` for the controls of the wagmi example on the wagmi page. */
    example?: '1'
    /** The expiry of each access key, such as `10s`. Defaults to a day. */
    expiry?: string
    /** The amount that the page's "Sign in" control needs in the Tempo Account. */
    funding?: Funding.Funding
    /** The registered resource that the page's instance names for each request. */
    instanceResource?: string
    /** The address that the dialog page's sign-in fills in Tempo ID's email field. */
    loginHint?: string
    /** The message that each "Sign a message" control of the page signs. */
    message?: string
    /** The origin of the build that serves the page. Defaults to the web test app's. */
    origin?: string
    /** The dialog page's plugin option `par`: `1` pushes each request, and `0` sets `par: false`. */
    par?: '0' | '1'
    /**
     * `preload` for the dialog page's `pay.preload` of 150 OUSD right after `Accounts.create`, or
     * options added to that call.
     */
    payment?: 'preload' | Payment
    /** The page's path. Defaults to the custom page. */
    path?: string
    /** `1` for the wagmi page's config of the `wagmi` plugin, in place of the connector's. */
    plugin?: '1'
    /**
     * `1` for a page whose `useSession` authorizes the browser's Tempo ID session at a mount, also on a
     * local store, and `0` for one that never does.
     */
    reauthorize?: '0' | '1'
    /** The registered resource that the tokens of the page's "Sign in" control are for. */
    resource?: string
    /** `0` for a Viem client that shows no screen for a refused transaction. */
    retry?: '0'
    /** The scopes beyond the instance's that the tokens of the page's "Sign in" control hold. */
    scope?: string
    /** `1` for a config of the wagmi page's connector that also holds the second node's chain. */
    second?: '1'
    /** `memory` for an instance that keeps its session in `Store.memory`. */
    store?: 'memory'
  }
}
