/**
 * Tests the redirect page of the web test app: a sign-in that leaves the page for Tempo ID's sign-in
 * and returns to it, a sign-in on Tempo ID's own sign-in page with `redirect.login`, the end of a
 * session whose access key expired, the callbacks that the page refuses, and the state that the return
 * needs. Also tests the open page, whose `open` shows the sign-in in a window in place of a system
 * browser.
 * @module
 */
import type { Page } from '@playwright/test'
import { Hint } from 'accounts/hint'
import { Json } from 'ox'
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts'
import * as Apps from '../Apps.js'
import * as Chain from '../Chain.js'
import * as Playwright from '../Playwright.js'
import { expect, test } from '../Playwright.js'
import * as TempoId from '../TempoId.js'

/** The URL of the redirect page, which is its redirect URI. */
const url = `${Apps.web.url}${Apps.web.paths.redirect}`

/** The scripts of the redirect actions, which the page loads on demand. */
const scripts = /\/redirect-[\w-]+\.js$/

/** The outcome of an action whose scripts fail to load. */
const unloaded = {
  state: 'rejected',
  value: {
    code: 'server_error',
    message:
      'The scripts of the sign-in did not load. Check the connection, then load the page again.',
    name: 'Accounts.RequestError',
    status: 0,
  },
}

/** The URL of the open page. */
const openUrl = `${Apps.web.url}${Apps.web.paths.open}`

/** Returns whether the browser of `page` holds the session hint for the test app, also on another page. */
async function hinted(page: Page) {
  const cookies = await page.context().cookies(Apps.web.url)
  return Hint.has(
    cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; '),
  )
}

test.describe('redirect', () => {
  test('signs in on Tempo ID’s page, returns, and sends OUSD with the access key', async ({
    capture,
    code,
    email,
    page,
  }) => {
    const recipient = privateKeyToAddress(generatePrivateKey())
    await page.goto(url)

    await test.step('leaves the page for Tempo ID’s sign-in', async () => {
      await Playwright.start(page, { name: 'Sign in' })

      await page.waitForURL(`${TempoId.url}/**`)
      await capture('Tempo ID')
    })

    await test.step('returns with a code, which the page redeems and removes', async () => {
      const returned = page.waitForRequest(
        (request) =>
          request.isNavigationRequest() && request.url().startsWith(`${url}?`),
      )
      await Playwright.signIn(page, { code, email })
      expect(new URL((await returned).url()).searchParams.has('code')).toBe(
        true,
      )

      await expect(page.locator('#status')).toHaveText('signedIn')
      await expect(page.locator('#email')).toHaveText(email)
      expect(page.url()).toBe(url)
      await capture('signed in')
    })

    await test.step('sends OUSD with the access key, which the node registers', async () => {
      const account = await page.locator('#account').innerText()
      await Chain.fund({ address: account as `0x${string}` })
      const transfer = await Playwright.send(page, {
        amount: '3',
        to: recipient,
      })

      expect(transfer.state).toBe('fulfilled')
      expect(
        await Chain.balance({ address: recipient, token: Chain.ousd }),
      ).toBe(3_000_000n)
      await capture('sent')
    })
  })

  test('ends the session of an expired access key that only the sign-in named with no authorization, since only the passkey renews it', async ({
    capture,
    code,
    email,
    page,
  }) => {
    // Tempo ID refuses an expiry that passed, so the expiry leaves time for a slow sign-in.
    await page.goto(`${url}?expiry=15s&signInKey=1`)

    const before =
      await test.step('signs in after a time on Tempo ID’s page', async () => {
        await Playwright.start(page, { name: 'Sign in' })
        await page.waitForURL(`${TempoId.url}/**`)
        // The user reads Tempo ID's page before the sign-in, which the access key's lifetime excludes.
        const left = Date.now()
        await expect
          .poll(() => Date.now() - left, { timeout: 10_000 })
          .toBeGreaterThan(5_000)
        await Playwright.signIn(page, { code, email })

        await expect(page.locator('#status')).toHaveText('signedIn')
        await capture('signed in')
        return (await Playwright.run(page, { name: 'Session' })).value
      })

    await test.step('waits for the expiry of the access key', async () => {
      await expect
        .poll(() => Date.now() / 1000 > before.key.expiry, { timeout: 30_000 })
        .toBe(true)
      await capture('expired')
    })

    await test.step('signs out at the next page load, with no authorization', async () => {
      const requests: string[] = []
      page.on('request', (request) => {
        if (request.url() === `${TempoId.url}/v1/authorize`)
          requests.push(request.method())
      })
      await page.goto(`${url}?signInKey=1`)

      await expect(page.locator('#history')).toHaveText(
        'pending reauthorizing signedOut',
      )
      expect(requests).toEqual([])
      await capture('signed out')
    })
  })

  test('sends one request for a double click, and another after the user returns or stops the navigation', async ({
    capture,
    context,
    page,
  }) => {
    const requests: string[] = []
    page.on('request', (request) => {
      if (request.url().startsWith(`${TempoId.url}/oauth2/authorize?`))
        requests.push(new URL(request.url()).pathname)
    })
    const signIn = page.getByRole('button', { exact: true, name: 'Sign in' })
    await page.goto(url)

    await test.step('leaves for Tempo ID with one request at a double click', async () => {
      await signIn.dblclick()

      await page.waitForURL(`${TempoId.url}/**`)
      expect(requests.splice(0)).toEqual(['/oauth2/authorize'])
      await capture('Tempo ID')
    })

    await test.step('sends a request of its own at a click after the return', async () => {
      await page.goBack()
      await expect(page.locator('#status')).toHaveText('signedOut')
      await signIn.click()

      await page.waitForURL(`${TempoId.url}/**`)
      expect(requests.splice(0)).toEqual(['/oauth2/authorize'])
      await capture('Tempo ID again')
    })

    await test.step('sends a request of its own at a click after a stopped navigation', async () => {
      await page.goto(url)
      const session = await context.newCDPSession(page)
      // The request stays open, so the navigation runs until the user stops it.
      const held = Promise.withResolvers<void>()
      await page.route(
        `${TempoId.url}/oauth2/authorize?*`,
        async (route) => {
          held.resolve()
          await new Promise(() => {})
          await route.abort()
        },
        { times: 1 },
      )
      await signIn.click()
      await held.promise
      await session.send('Page.stopLoading')
      await signIn.click()

      await page.waitForURL(`${TempoId.url}/**`)
      expect(requests).toEqual(['/oauth2/authorize', '/oauth2/authorize'])
      await capture('Tempo ID after the stop')
    })
  })

  test('returns signed out from a silent sign-in without a Tempo ID session, and tries once', async ({
    capture,
    page,
  }) => {
    const navigations: string[] = []
    page.on('request', (request) => {
      if (
        request.isNavigationRequest() &&
        request.url().startsWith(TempoId.url)
      )
        navigations.push(new URL(request.url()).pathname)
    })
    await page.goto(url)

    await test.step('returns to the page signed out, with no failure', async () => {
      await Playwright.start(page, { name: 'Sign in silently' })

      await page.waitForURL(`${url}?*`)
      await expect(page.locator('#status')).toHaveText('signedOut')
      await expect(page.locator('#failure')).toHaveCount(0)
      expect(page.url()).toBe(url)
      expect(navigations).toEqual(['/oauth2/authorize'])
      await capture('signed out')
    })

    await test.step('starts no second silent sign-in from the same tab', async () => {
      const outcome = await Playwright.run(page, { name: 'Sign in silently' })

      expect(outcome.value).toBeNull()
      expect(page.url()).toBe(url)
      expect(navigations).toEqual(['/oauth2/authorize'])
    })
  })

  test('returns from a silent sign-in without a history entry of its own, so Back opens the page before the app', async ({
    capture,
    page,
  }) => {
    const before = `${Apps.web.url}${Apps.web.paths.custom}`
    await page.goto(before)
    await page.goto(url)
    const entries = await page.evaluate(() => history.length)

    await test.step('returns to the page at the same history entry', async () => {
      await Playwright.start(page, { name: 'Sign in silently' })

      await page.waitForURL(`${url}?*`)
      await expect(page.locator('#status')).toHaveText('signedOut')
      expect(page.url()).toBe(url)
      expect(await page.evaluate(() => history.length)).toBe(entries)
      await capture('signed out')
    })

    await test.step('returns to the page with Back from Tempo ID’s sign-in page, which keeps an entry', async () => {
      await Playwright.start(page, { name: 'Sign in' })
      await page.waitForURL(`${TempoId.url}/**`)
      await page.goBack()

      await expect(page.locator('#status')).toHaveText('signedOut')
      expect(page.url()).toBe(url)
      await capture('back from Tempo ID')
    })

    await test.step('opens the page before the app with Back', async () => {
      await page.goBack()

      expect(page.url()).toBe(before)
      await capture('before the app')
    })
  })

  test('keeps the history entry of a page other than the redirect URI at a silent sign-in, so Back returns to it', async ({
    capture,
    page,
  }) => {
    const other = `${url}?retry=0`
    await page.goto(other)

    await test.step('returns to the redirect URI', async () => {
      await Playwright.start(page, { name: 'Sign in silently' })

      await page.waitForURL(url)
      await expect(page.locator('#status')).toHaveText('signedOut')
      await capture('signed out')
    })

    await test.step('returns to the page with Back', async () => {
      await page.goBack()

      expect(page.url()).toBe(other)
      await capture('back')
    })
  })

  test('rolls back the silent sign-in throttle when the start refuses a store in memory before leaving the page', async ({
    capture,
    page,
  }) => {
    const navigations: string[] = []
    page.on('request', (request) => {
      if (
        request.isNavigationRequest() &&
        request.url().startsWith(TempoId.url)
      )
        navigations.push(new URL(request.url()).pathname)
    })
    await page.goto(url)
    await page.evaluate(() =>
      sessionStorage.setItem('tempo-id-test:store', 'memory'),
    )
    await page.reload()

    await test.step('refuses the silent sign-in before leaving the page', async () => {
      expect(
        await Playwright.run(page, { name: 'Sign in silently' }),
      ).toMatchObject({
        state: 'rejected',
        value: {
          code: 'invalid_request',
          name: 'Accounts.RequestError',
          status: 0,
        },
      })
      expect(page.url()).toBe(url)
      expect(navigations).toEqual([])
      await capture('refused')
    })

    await test.step('tries silently once the tab switches back to the default store', async () => {
      await page.evaluate(() =>
        sessionStorage.removeItem('tempo-id-test:store'),
      )
      await page.reload()
      await Playwright.start(page, { name: 'Sign in silently' })

      await page.waitForURL(`${url}?*`)
      await expect(page.locator('#status')).toHaveText('signedOut')
      await expect(page.locator('#failure')).toHaveCount(0)
      expect(page.url()).toBe(url)
      expect(navigations).toEqual(['/oauth2/authorize'])
      await capture('signed out')
    })
  })

  test('throttles a silent sign-in after a failed pushed authorization request', async ({
    capture,
    errors,
    page,
  }) => {
    let parRequests = 0
    await page.goto(url)
    await page.evaluate(() => sessionStorage.setItem('tempo-id-test:par', '1'))
    await page.reload()
    await page.route(`${TempoId.url}/oauth2/par`, (route) => {
      if (route.request().method() !== 'POST') return route.continue()
      parRequests += 1
      return route.fulfill({
        headers: {
          'access-control-allow-credentials': 'true',
          'access-control-allow-origin': new URL(url).origin,
        },
        json: {
          error: 'server_error',
          error_description: 'temporarily unavailable',
        },
        status: 503,
      })
    })

    await test.step('rejects when the pushed authorization request fails', async () => {
      expect(
        await Playwright.run(page, { name: 'Sign in silently' }),
      ).toMatchObject({
        state: 'rejected',
        value: {
          code: 'server_error',
          name: 'Accounts.RequestError',
          status: 503,
        },
      })
      expect(parRequests).toBe(1)
      expect(page.url()).toBe(url)
      expect(errors.splice(0)).toEqual([
        expect.stringContaining('status of 503'),
      ])
      await capture('par failed')
    })

    await test.step('sends no second pushed request from the same tab within the retry window', async () => {
      const outcome = await Playwright.run(page, { name: 'Sign in silently' })

      expect(outcome).toEqual({ state: 'fulfilled', value: null })
      expect(parRequests).toBe(1)
      expect(page.url()).toBe(url)
      await capture('throttled')
    })
  })

  test('marks the silent sign-in throttle at the issuer that the request goes to when the app changes url during the start', async ({
    capture,
    page,
  }) => {
    const navigations: string[] = []
    page.on('request', (request) => {
      if (request.isNavigationRequest() && !request.url().startsWith(url))
        navigations.push(request.url())
    })
    await page.goto(url)

    await test.step('leaves for the Tempo ID of the mark, and returns signed out', async () => {
      await Playwright.start(page, {
        name: 'Sign in silently, then move Tempo ID',
      })

      await page.waitForURL(`${url}?*`)
      await expect(page.locator('#status')).toHaveText('signedOut')
      await expect(page.locator('#failure')).toHaveCount(0)
      expect(page.url()).toBe(url)
      expect(
        navigations.map((navigation) => new URL(navigation).origin),
      ).toEqual([new URL(TempoId.url).origin])
      await capture('signed out')
    })

    await test.step('holds the mark only at that Tempo ID', async () => {
      const keys = await page.evaluate(() =>
        Object.keys(sessionStorage).filter((key) =>
          key.startsWith('tempo-id:silent:'),
        ),
      )

      expect(
        keys.map((key) => JSON.parse(key.slice('tempo-id:silent:'.length))[0]),
      ).toEqual([new URL(TempoId.url).origin])
      await capture('marked')
    })
  })

  test('rejects a sign-in of an offline browser with server_error, and stays on the page', async ({
    capture,
    context,
    errors,
    page,
  }) => {
    const refused = {
      state: 'rejected',
      value: {
        code: 'server_error',
        message:
          'The browser is offline, so the sign-in receives no response. Check the connection, then sign in again.',
        name: 'Accounts.RequestError',
        status: 0,
      },
    }
    const scripts: string[] = []
    page.on('request', (request) => {
      const { pathname } = new URL(request.url())
      if (/\/redirect-[\w-]+\.js$/.test(pathname)) scripts.push(pathname)
    })
    await page.goto(url)
    await expect(page.locator('#status')).toHaveText('signedOut')

    await test.step('refuses an interactive sign-in before it loads the scripts of the redirect', async () => {
      scripts.splice(0)
      await context.setOffline(true)

      expect(await Playwright.run(page, { name: 'Sign in' })).toMatchObject(
        refused,
      )
      expect(page.url()).toBe(url)
      expect(scripts).toEqual([])
      await capture('refused before the load')
    })

    // A page whose service worker answers its own requests holds the redirect's scripts offline.
    await context.setOffline(false)
    await Playwright.run(page, { name: 'Prefetch' })
    await context.setOffline(true)

    await test.step('refuses a silent sign-in, and stays on the page', async () => {
      expect(
        await Playwright.run(page, { name: 'Sign in silently' }),
      ).toMatchObject(refused)
      expect(page.url()).toBe(url)
      await capture('silent sign-in refused')
    })

    await test.step('refuses an interactive sign-in, and stays on the page', async () => {
      expect(await Playwright.run(page, { name: 'Sign in' })).toMatchObject(
        refused,
      )
      expect(page.url()).toBe(url)
      await capture('sign-in refused')
    })

    await test.step('signs in silently once the browser is online, since the refusal spent no try', async () => {
      await context.setOffline(false)
      // The browser logs only the loads that failed offline.
      expect(
        errors
          .splice(0)
          .filter((error) => !error.includes('ERR_INTERNET_DISCONNECTED')),
      ).toEqual([])
      const authorize = page.waitForRequest(`${TempoId.url}/oauth2/authorize*`)
      await Playwright.start(page, { name: 'Sign in silently' })
      await authorize

      await page.waitForURL(`${url}?*`)
      await expect(page.locator('#status')).toHaveText('signedOut')
      await expect(page.locator('#failure')).toHaveCount(0)
      await capture('signed out')
    })
  })

  test('rejects a sign-in whose scripts fail to load in a browser that reports a connection with server_error, and leaves at the next click', async ({
    capture,
    errors,
    page,
  }) => {
    await page.goto(url)
    await expect(page.locator('#status')).toHaveText('signedOut')
    await page.route(scripts, (route) => route.abort('connectionreset'))

    await test.step('prefetches nothing, and throws nothing', async () => {
      expect(await Playwright.run(page, { name: 'Prefetch' })).toEqual({
        state: 'fulfilled',
        value: [],
      })
      await capture('prefetched nothing')
    })

    await test.step('rejects, and stays on the page', async () => {
      expect(await page.evaluate(() => navigator.onLine)).toBe(true)
      expect(await Playwright.run(page, { name: 'Sign in' })).toMatchObject(
        unloaded,
      )
      expect(page.url()).toBe(url)
      await capture('sign-in refused')
    })

    await test.step('leaves for Tempo ID once the scripts load', async () => {
      await page.unroute(scripts)
      await Playwright.start(page, { name: 'Sign in' })
      await page.waitForURL(`${TempoId.url}/**`)
      await capture('Tempo ID')
    })

    // The browser logs each load that failed.
    errors.splice(0)
  })

  test('throws server_error at a return whose scripts fail to load, and completes the sign-in at the next restore of the page', async ({
    capture,
    code,
    email,
    errors,
    page,
  }) => {
    const exchanges: string[] = []
    page.on('request', (request) => {
      if (request.url() === `${TempoId.url}/oauth2/token`)
        exchanges.push(request.method())
    })
    await page.goto(url)
    await expect(page.locator('#status')).toHaveText('signedOut')
    await Playwright.start(page, { name: 'Sign in' })
    await page.waitForURL(`${TempoId.url}/**`)

    await test.step('throws from `useSession`, and keeps the callback in the URL', async () => {
      await page.route(scripts, (route) => route.abort('connectionreset'))
      await Playwright.signIn(page, { code, email })
      await expect(page.locator('#failure')).toBeVisible()

      expect(await Playwright.failure(page)).toMatchObject(unloaded.value)
      expect(new URL(page.url()).searchParams.has('code')).toBe(true)
      expect(exchanges).toEqual([])
      await capture('scripts failed to load')
    })

    await test.step('redeems the code once at the next mount, with no reload', async () => {
      await page.unroute(scripts)
      await page.getByRole('button', { name: 'Try again' }).click()

      await expect(page.locator('#status')).toHaveText('signedIn')
      await expect(page.locator('#account')).toBeVisible()
      await expect(page.locator('#email')).toHaveText(email)
      expect(exchanges).toEqual(['POST'])
      expect(page.url()).toBe(url)
      await capture('signed in')
    })

    // The browser logs each load that failed.
    errors.splice(0)
  })

  test('completes no first sign-in of a return whose scripts failed to load after another tab, which holds no session, signs out', async ({
    capture,
    code,
    context,
    email,
    errors,
    page,
  }) => {
    const exchanges: string[] = []
    page.on('request', (request) => {
      if (request.url() === `${TempoId.url}/oauth2/token`)
        exchanges.push(request.method())
    })
    await page.goto(url)
    await Playwright.start(page, { name: 'Sign in' })
    await page.waitForURL(`${TempoId.url}/**`)
    await page.route(scripts, (route) => route.abort('connectionreset'))
    await Playwright.signIn(page, { code, email })
    await expect(page.locator('#failure')).toBeVisible()
    await page.unroute(scripts)

    const other = await context.newPage()
    await other.goto(`${Apps.web.url}${Apps.web.paths.dialog}?reauthorize=0`)
    await expect(other.locator('#status')).toHaveText('signedOut')
    await Playwright.run(other, { name: 'Sign out' })

    await page.getByRole('button', { name: 'Try again' }).click()

    await expect(page.locator('#status')).toHaveText('signedOut')
    expect(exchanges).toEqual([])
    await capture('signed out')
    // The browser logs each load that failed.
    errors.splice(0)
  })

  test('completes no sign-in of a return whose scripts failed to load after another tab signs out', async ({
    capture,
    code,
    context,
    email,
    errors,
    page,
  }) => {
    const exchanges: string[] = []
    await page.goto(url)
    await Playwright.start(page, { name: 'Sign in' })
    await Playwright.signIn(page, { code, email })
    await expect(page.locator('#status')).toHaveText('signedIn')
    const other = await context.newPage()
    await other.goto(url)
    await expect(other.locator('#status')).toHaveText('signedIn')

    await test.step('throws at the return of a second sign-in', async () => {
      page.on('request', (request) => {
        if (request.url() === `${TempoId.url}/oauth2/token`)
          exchanges.push(request.method())
      })
      await Playwright.start(page, { name: 'Sign in' })
      await page.waitForURL(`${TempoId.url}/**`)
      await page.route(scripts, (route) => route.abort('connectionreset'))
      await Playwright.approve(page)
      await expect(page.locator('#failure')).toBeVisible()

      expect(await Playwright.failure(page)).toMatchObject(unloaded.value)
      await capture('scripts failed to load')
    })

    await test.step('stays signed out at the next mount', async () => {
      await Playwright.run(other, { name: 'Sign out' })
      await expect(other.locator('#status')).toHaveText('signedOut')
      await page.unroute(scripts)
      await page.getByRole('button', { name: 'Try again' }).click()

      await expect(page.locator('#status')).toHaveText('signedOut')
      expect(exchanges).toEqual([])
      await capture('signed out')
    })

    // The browser logs each load that failed.
    errors.splice(0)
  })

  test('sends the redirect URI that the app sets while a silent sign-in reads the store', async ({
    capture,
    page,
  }) => {
    const authorizations: URL[] = []
    await page.goto(url)
    await page.route(
      (requested) =>
        requested.href.startsWith(`${TempoId.url}/oauth2/authorize?`),
      (route) => {
        authorizations.push(new URL(route.request().url()))
        return route.abort()
      },
    )

    await test.step('leaves for Tempo ID with the changed redirect URI', async () => {
      await Playwright.start(page, {
        name: 'Sign in silently, then change the redirect URI',
      })

      await expect.poll(() => authorizations.length).toBe(1)
      expect(
        authorizations.map((authorization) => [
          authorization.searchParams.get('prompt'),
          authorization.searchParams.get('redirect_uri'),
        ]),
      ).toEqual([['none', `${url}?moved=1`]])
      await capture('authorization')
    })
  })

  test('rejects a callback with the pending state but no code or error', async ({
    capture,
    page,
  }) => {
    const exchanges: string[] = []
    page.on('request', (request) => {
      if (request.url() === `${TempoId.url}/oauth2/token`)
        exchanges.push(request.method())
    })
    await page.goto(url)

    const state = await test.step('starts a redirect', async () => {
      const authorize = page.waitForRequest(`${TempoId.url}/oauth2/authorize*`)
      await Playwright.start(page, { name: 'Sign in' })
      const value = new URL((await authorize).url()).searchParams.get('state')
      await page.waitForURL(`${TempoId.url}/**`)
      expect(value).toBeTruthy()
      await capture('redirect started')
      return value!
    })

    await test.step('returns without a code and shows the refusal', async () => {
      await page.goto(`${url}?state=${encodeURIComponent(state)}`)

      await expect(page.locator('#failure')).toBeVisible()
      expect(await Playwright.failure(page)).toMatchObject({
        code: 'invalid_request',
        message: 'Missing `code` in the callback URL. Start sign-in again.',
        name: 'Accounts.RequestError',
        status: 400,
      })
      expect(page.url()).toBe(url)
      expect(exchanges).toEqual([])
      await capture('missing code')
    })
  })

  test('surfaces login_required at the return of an interactive redirect, even with another silent ticket in sessionStorage', async ({
    capture,
    page,
  }) => {
    await page.goto(url)

    const state =
      await test.step('starts an interactive sign-in, and captures its state', async () => {
        const authorize = page.waitForRequest(
          (request) =>
            request.isNavigationRequest() &&
            request.url().startsWith(`${TempoId.url}/oauth2/authorize?`),
        )
        await Playwright.start(page, { name: 'Sign in' })
        const request = await authorize
        await page.waitForURL(`${TempoId.url}/**`)
        await capture('Tempo ID')
        const value = new URL(request.url()).searchParams.get('state')
        expect(value).toBeTruthy()
        return value!
      })

    await test.step('starts a silent sign-in in the same tab so sessionStorage holds a silent ticket for another state', async () => {
      await page.goto(url)
      await page.route(`${TempoId.url}/oauth2/authorize*`, (route) =>
        route.fulfill({
          body: '<!doctype html><link href="data:," rel="icon">',
          contentType: 'text/html',
        }),
      )
      await Playwright.start(page, { name: 'Sign in silently' })
      await page.waitForURL(`${TempoId.url}/oauth2/authorize*`)
      await page.unroute(`${TempoId.url}/oauth2/authorize*`)
      await capture('silent ticket stored')
    })

    await test.step('surfaces login_required when the interactive redirect returns', async () => {
      await page.goto(
        `${url}?error=login_required&state=${encodeURIComponent(state)}&iss=${encodeURIComponent(TempoId.url)}`,
      )

      expect(await Playwright.failure(page)).toMatchObject({
        code: 'login_required',
        name: 'Accounts.RequestError',
        status: 0,
      })
      expect(page.url()).toBe(url)
      await capture('refused')
    })
  })

  test('signs in silently with the Tempo ID session of an earlier sign-in, and shows no page', async ({
    browser,
    capture,
    code,
    email,
    page: first,
    playwright,
  }) => {
    await first.goto(url)

    await test.step('signs in on Tempo ID’s page', async () => {
      await Playwright.start(first, { name: 'Sign in' })
      await Playwright.signIn(first, { code, email })
      await expect(first.locator('#status')).toHaveText('signedIn')
    })

    // A browser with only the Tempo ID cookies holds no session of the app, as another first-party
    // app of the same browser holds none. A browser that blocks third-party cookies, such as Safari,
    // sends no cookie with the page's own requests to Tempo ID, nor with a frame's, so no restore
    // finds the session, and only a navigation of the tab carries it.
    const { cookies } = await first.context().storageState()
    const anonymous = await playwright.request.newContext()
    const context = await browser.newContext({
      storageState: {
        cookies: cookies.filter((cookie) =>
          new URL(TempoId.url).hostname.endsWith(
            cookie.domain.replace(/^\./, ''),
          ),
        ),
        origins: [],
      },
    })
    await context.route(`${TempoId.url}/**`, async (route) => {
      const request = route.request()
      if (request.isNavigationRequest() && !request.frame().parentFrame())
        return route.continue()
      const { cookie: _, ...headers } = await request.allHeaders()
      const response = await anonymous.fetch(request.url(), {
        data: request.postDataBuffer() ?? undefined,
        headers,
        maxRedirects: 0,
        method: request.method(),
      })
      return route.fulfill({ response })
    })
    const page = await context.newPage()
    await page.goto(url)
    await expect(page.locator('#status')).toHaveText('signedOut')

    await test.step('returns signed in, through no Tempo ID page', async () => {
      const pages: string[] = []
      page.on('framenavigated', (frame) => {
        if (frame === page.mainFrame() && frame.url().startsWith(TempoId.url))
          pages.push(frame.url())
      })
      await Playwright.start(page, { name: 'Sign in silently' })

      await expect(page.locator('#status')).toHaveText('signedIn')
      await expect(page.locator('#email')).toHaveText(email)
      expect(page.url()).toBe(url)
      expect(pages).toEqual([])
      await capture('signed in silently', page)
    })

    await test.step('signs nobody in silently after a sign-out of the app, which keeps the Tempo ID session', async () => {
      await Playwright.run(page, { name: 'Sign out' })
      await expect(page.locator('#status')).toHaveText('signedOut')
      // A new tab may try again at once, so only the sign-out holds the sign-in back.
      await page.evaluate(() => sessionStorage.clear())
      await page.reload()
      const navigations: string[] = []
      page.on('request', (request) => {
        if (
          request.isNavigationRequest() &&
          request.url().startsWith(TempoId.url)
        )
          navigations.push(request.url())
      })

      const outcome = await Playwright.run(page, { name: 'Sign in silently' })

      expect(outcome.value).toBeNull()
      await expect(page.locator('#status')).toHaveText('signedOut')
      expect(navigations).toEqual([])
    })
    await Promise.all([anonymous.dispose(), context.close()])
  })

  test('leaves for Tempo ID’s sign-in page with `redirect.login`, and returns signed in through the session with no code', async ({
    capture,
    code,
    email,
    page,
  }) => {
    const start = `${url}?reauthorize=1`
    await page.goto(start)
    await expect(page.locator('#status')).toHaveText('signedOut')

    await test.step('leaves for Tempo ID’s sign-in page', async () => {
      await Playwright.start(page, { name: 'Leave for the sign-in page' })

      await page.waitForURL(`${TempoId.url}/login?**`)
      expect(new URL(page.url()).searchParams.get('return_to')).toBe(start)
      await capture('Tempo ID')
    })

    await test.step('returns to the page, which authorizes through the session', async () => {
      const returned = page.waitForRequest(
        (request) =>
          request.isNavigationRequest() && request.url().startsWith(url),
      )
      await Playwright.signIn(page, { code, email })

      expect((await returned).url()).toBe(start)
      await expect(page.locator('#status')).toHaveText('signedIn')
      await expect(page.locator('#email')).toHaveText(email)
      await capture('signed in')
    })
  })

  test('returns signed in from `redirect.login` after a sign-out of the app alone', async ({
    capture,
    code,
    email,
    page,
  }) => {
    const start = `${url}?reauthorize=1`
    await page.goto(start)
    await Playwright.start(page, { name: 'Leave for the sign-in page' })
    await page.waitForURL(`${TempoId.url}/login?**`)
    await Playwright.signIn(page, { code, email })
    await expect(page.locator('#status')).toHaveText('signedIn')
    await Playwright.run(page, { name: 'Sign out' })
    await expect(page.locator('#status')).toHaveText('signedOut')

    await test.step('leaves again, and returns signed in through the browser’s Tempo ID session', async () => {
      const returned = page.waitForRequest(
        (request) =>
          request.isNavigationRequest() && request.url().startsWith(url),
      )
      await Playwright.start(page, { name: 'Leave for the sign-in page' })

      expect((await returned).url()).toBe(start)
      await expect(page.locator('#status')).toHaveText('signedIn')
      await expect(page.locator('#email')).toHaveText(email)
      await capture('signed in again')
    })
  })

  test('returns signed in to a page that creates its instance only with the session hint', async ({
    capture,
    code,
    email,
    page,
  }) => {
    await page.goto(url)
    await page.evaluate(() => sessionStorage.setItem('tempo-id-test:hint', '1'))
    await page.reload()

    await test.step('leaves the page of a visitor without the hint', async () => {
      await page.getByRole('button', { name: 'Continue' }).click()
      await expect(page.locator('#status')).toHaveText('signedOut')
      expect(await hinted(page)).toBe(false)
      await Playwright.start(page, { name: 'Sign in' })

      await page.waitForURL(`${TempoId.url}/**`)
      await capture('Tempo ID')
    })

    await test.step('creates the instance at the return, which redeems the code', async () => {
      await Playwright.signIn(page, { code, email })

      await expect(page.locator('#status')).toHaveText('signedIn')
      await expect(page.locator('#email')).toHaveText(email)
      expect(page.url()).toBe(url)
      expect(await hinted(page)).toBe(true)
      await capture('signed in')
    })
  })

  test('returns signed in to a page that needs the session hint after another tab found no session', async ({
    capture,
    code,
    email,
    page,
  }) => {
    await page.goto(url)
    await page.evaluate(() => sessionStorage.setItem('tempo-id-test:hint', '1'))
    await page.reload()

    await test.step('leaves the page for Tempo ID', async () => {
      await page.getByRole('button', { name: 'Continue' }).click()
      await expect(page.locator('#status')).toHaveText('signedOut')
      await Playwright.start(page, { name: 'Sign in' })

      await page.waitForURL(`${TempoId.url}/**`)
      await capture('Tempo ID')
    })

    await test.step('finds no session in another tab, which keeps the hint of the sign-in', async () => {
      const other = await page.context().newPage()
      await other.addInitScript(() =>
        sessionStorage.setItem('tempo-id-test:hint', '1'),
      )
      await other.goto(url)

      await expect(other.locator('#status')).toHaveText('signedOut')
      expect(await hinted(other)).toBe(true)
      await capture('another tab', other)
      await other.close()
    })

    await test.step('creates the instance at the return, which redeems the code', async () => {
      await Playwright.signIn(page, { code, email })

      await expect(page.locator('#status')).toHaveText('signedIn')
      await expect(page.locator('#email')).toHaveText(email)
      await capture('signed in')
    })
  })

  test('expires the session hint at the return of a silent sign-in without a Tempo ID session', async ({
    capture,
    page,
  }) => {
    await page.goto(url)
    await page.evaluate(() => sessionStorage.setItem('tempo-id-test:hint', '1'))
    await page.reload()

    const cookie =
      await test.step('leaves with the hint, which the return sends', async () => {
        await page.getByRole('button', { name: 'Continue' }).click()
        const returned = page.waitForRequest(
          (request) =>
            request.isNavigationRequest() &&
            request.url().startsWith(`${url}?`),
        )
        await Playwright.start(page, { name: 'Sign in silently' })
        const { cookie } = await (await returned).allHeaders()
        await capture('returned')
        return cookie
      })

    await test.step('removes the hint at the return without a session', async () => {
      await expect(page.locator('#status')).toHaveText('signedOut')
      expect(Hint.has(cookie ?? '')).toBe(true)
      await expect.poll(() => hinted(page)).toBe(false)
      expect(page.url()).toBe(url)
      await capture('signed out')
    })
  })

  test('returns signed in from `redirect.login` to a page that creates its instance only with the session hint', async ({
    capture,
    code,
    email,
    page,
  }) => {
    const start = `${url}?reauthorize=1`
    await page.goto(start)
    await page.evaluate(() => sessionStorage.setItem('tempo-id-test:hint', '1'))
    await page.reload()

    await test.step('leaves with the hint for Tempo ID’s sign-in page', async () => {
      await page.getByRole('button', { name: 'Continue' }).click()
      await expect(page.locator('#status')).toHaveText('signedOut')
      await Playwright.start(page, { name: 'Leave for the sign-in page' })

      await page.waitForURL(`${TempoId.url}/login?**`)
      expect(await hinted(page)).toBe(true)
      await capture('Tempo ID')
    })

    await test.step('creates the instance at the return, which authorizes through the session', async () => {
      await Playwright.signIn(page, { code, email })

      await expect(page.locator('#status')).toHaveText('signedIn')
      await expect(page.locator('#email')).toHaveText(email)
      expect(await hinted(page)).toBe(true)
      await capture('signed in')
    })
  })

  test('loads no redirect actions for the app’s error and guest parameters', async ({
    capture,
    page,
  }) => {
    await page.addInitScript(() =>
      sessionStorage.setItem('tempo-id-test:store', 'redis'),
    )

    await test.step('reads the store without a callback', async () => {
      await page.goto(`${url}?error=app_notice&guest=1&reauthorize=0`)
      await expect(page.locator('#status')).toHaveText('signedOut')

      const requests = await page.evaluate(
        () =>
          performance
            .getEntriesByType('resource')
            .filter((entry) => /\/redirect-[\w-]+\.js$/.test(entry.name))
            .length,
      )
      expect(requests).toBe(0)
      await capture('no callback')
    })
  })

  test('restores the session without the redirect actions on a page whose state is the app’s own', async ({
    capture,
    code,
    email,
    page,
  }) => {
    const actions: string[] = []
    page.on('request', (request) => {
      const { pathname } = new URL(request.url())
      if (/\/redirect-[\w-]+\.js$/.test(pathname)) actions.push(pathname)
    })
    await page.goto(url)

    await test.step('loads the actions for the sign-in', async () => {
      await Playwright.start(page, { name: 'Sign in' })
      await Playwright.signIn(page, { code, email })

      await expect(page.locator('#status')).toHaveText('signedIn')
      expect(actions.splice(0).length).toBeGreaterThan(0)
      await capture('signed in')
    })

    await test.step('shows the saved session, and keeps the parameter', async () => {
      await page.goto(`${url}?state=CA`)

      await expect(page.locator('#history')).toHaveText('pending signedIn')
      await expect(page.locator('#email')).toHaveText(email)
      expect(page.url()).toBe(`${url}?state=CA`)
      expect(actions).toEqual([])
      await capture('restored')
    })
  })

  test('drops a code that the page did not request', async ({
    capture,
    page,
  }) => {
    const exchanges: string[] = []
    page.on('request', (request) => {
      if (request.url() === `${TempoId.url}/oauth2/token`)
        exchanges.push(request.method())
    })

    await test.step('removes the code from the URL, and redeems nothing', async () => {
      await page.addInitScript(() => {
        history.replaceState({ route: 'checkout' }, '')
      })
      await page.goto(`${url}?code=forged&state=forged`)

      await expect(page.locator('#status')).toHaveText('signedOut')
      expect(page.url()).toBe(url)
      expect(await page.evaluate(() => history.state)).toEqual({
        route: 'checkout',
      })
      expect(exchanges).toEqual([])
      expect((await Playwright.run(page, { name: 'Session' })).value).toBeNull()
      await capture('signed out')
    })
  })

  test('drops a code that the page did not request after an abandoned sign-in of another redirect URI', async ({
    capture,
    page,
  }) => {
    const exchanges: string[] = []
    page.on('request', (request) => {
      if (request.url() === `${TempoId.url}/oauth2/token`)
        exchanges.push(request.method())
    })
    await page.goto(url)

    await test.step('leaves for Tempo ID, and returns without a callback', async () => {
      await Playwright.start(page, { name: 'Sign in' })
      await page.waitForURL(`${TempoId.url}/**`)
      await page.goto(url)
      await expect(page.locator('#status')).toHaveText('signedOut')

      // The tab keeps the ticket of the abandoned sign-in. An earlier configuration of the app named
      // another redirect URI.
      const redirectUri = await page.evaluate((redirectUri) => {
        const ticket = JSON.parse(
          sessionStorage.getItem('tempo-id:redirect') ?? 'null',
        ) as { redirectUri: string } | null
        if (!ticket) return null
        sessionStorage.setItem(
          'tempo-id:redirect',
          JSON.stringify({ ...ticket, redirectUri }),
        )
        return ticket.redirectUri
      }, `${Apps.web.url}/old-callback/`)
      expect(redirectUri).toBe(url)
      await capture('abandoned sign-in')
    })

    await test.step('removes the code from the URL, and redeems nothing', async () => {
      await page.goto(`${url}?tab=send&code=crafted`)

      await expect(page.locator('#status')).toHaveText('signedOut')
      await expect(page).toHaveURL(`${url}?tab=send`)
      expect(exchanges).toEqual([])
      await capture('clean URL')
    })
  })

  test('cleans the visible and internal Pages Router URLs before Back replays them', async ({
    capture,
    page,
  }) => {
    await page.addInitScript(() => {
      history.replaceState(
        {
          __N: true,
          as: location.pathname + location.search + location.hash,
          key: 'checkout',
          url: '/[tab]?tab=send&guest=preview&guest=preview&code=forged&code=forged&iss=id&state=app&state=forged#amount',
        },
        '',
      )
    })
    await page.goto(`${url}?code=forged&iss=id&state=forged#amount`)

    await test.step('returns to the clean entry with its internal route intact', async () => {
      await expect(page.locator('#status')).toHaveText('signedOut')
      await page.evaluate(() => history.pushState(null, '', '?next'))
      await page.goBack()
      expect(page.url()).toBe(`${url}#amount`)
      expect(await page.evaluate(() => history.state)).toEqual({
        __N: true,
        as: Apps.web.paths.redirect + '#amount',
        key: 'checkout',
        url: '/[tab]?tab=send&guest=preview&guest=preview&state=app#amount',
      })
      await capture('clean history entry')
    })
  })

  test('falls back to the clean visible URL for an invalid Pages Router route', async ({
    capture,
    page,
  }) => {
    await page.addInitScript(() =>
      history.replaceState({ __N: true, key: 'checkout', url: 'http://[' }, ''),
    )
    await page.goto(`${url}?tab=send&code=forged&state=forged#amount`)

    await test.step('keeps the route key and finishes cleanup', async () => {
      await expect(page.locator('#status')).toHaveText('signedOut')
      const path = Apps.web.paths.redirect + '?tab=send#amount'
      expect(page.url()).toBe(`${url}?tab=send#amount`)
      expect(await page.evaluate(() => history.state)).toEqual({
        __N: true,
        as: path,
        key: 'checkout',
        url: path,
      })
      await capture('clean history entry')
    })
  })

  test('finishes sign-in when the App Router cannot restore custom history state', async ({
    capture,
    code,
    email,
    page,
  }) => {
    await page.addInitScript(() => {
      if (!new URL(location.href).searchParams.has('code')) return
      history.replaceState({ __NA: true, route: 'checkout' }, '')
      const replace = history.replaceState.bind(history)
      history.replaceState = (data, title, url) => {
        if (data?.route === 'checkout')
          throw new DOMException('History write limit', 'SecurityError')
        replace(data, title, url)
      }
    })
    await page.goto(url)
    await Playwright.start(page, { name: 'Sign in' })
    await Playwright.signIn(page, { code, email })

    await test.step('completes the exchange after the URL is clean', async () => {
      await expect(page.locator('#status')).toHaveText('signedIn')
      await expect(page.locator('#email')).toHaveText(email)
      expect(page.url()).toBe(url)
      await capture('signed in')
    })
  })

  test('cleans the callback URL when live history state is not cloneable', async ({
    capture,
    page,
  }) => {
    await page.addInitScript(() => {
      history.replaceState({ route: 'checkout' }, '')
      history.state.callback = () => {}
    })

    await test.step('drops the code and the unusable state', async () => {
      await page.goto(`${url}?code=forged&state=forged`)
      await expect(page.locator('#status')).toHaveText('signedOut')
      expect(page.url()).toBe(url)
      expect(await page.evaluate(() => history.state)).toBeNull()
      await capture('clean URL')
    })
  })

  test('drops an unsolicited code without adding absent redirect parameters', async ({
    capture,
    page,
  }) => {
    await page.addInitScript(() => {
      sessionStorage.setItem(
        'tempo-id-test:redirect-query',
        '?error=notice&iss=checkout&state=checkout&state=checkout',
      )
    })

    await test.step('keeps only the app parameters on the page', async () => {
      await page.goto(
        `${url}?tab=send&code=unrequested&state=other&iss=checkout&state=checkout#amount`,
      )

      await expect(page.locator('#status')).toHaveText('signedOut')
      expect(page.url()).toBe(
        `${url}?tab=send&iss=checkout&state=checkout#amount`,
      )
      await capture('clean URL')
    })
  })

  test('drops a code with Tempo ID as its issuer that the page did not request, and keeps the session', async ({
    capture,
    code,
    email,
    page,
  }) => {
    const exchanges: string[] = []
    page.on('request', (request) => {
      if (request.url() === `${TempoId.url}/oauth2/token`)
        exchanges.push(request.method())
    })
    await page.goto(url)

    await test.step('signs in', async () => {
      await Playwright.start(page, { name: 'Sign in' })
      await Playwright.signIn(page, { code, email })
      await expect(page.locator('#status')).toHaveText('signedIn')
      await capture('signed in')
    })

    await test.step('removes the crafted code from the URL, redeems nothing, and keeps the session', async () => {
      exchanges.length = 0
      // A crafted link names Tempo ID as its issuer, but this tab started no redirect of its state.
      await page.goto(
        `${url}?code=crafted&state=crafted&iss=${encodeURIComponent(TempoId.url)}`,
      )

      await expect(page.locator('#status')).toHaveText('signedIn')
      await expect(page.locator('#email')).toHaveText(email)
      await expect(page.locator('#failure')).toHaveCount(0)
      expect(page.url()).toBe(url)
      expect(exchanges).toEqual([])
      await capture('session stays')
    })
  })

  test('refuses a malformed OUSD selector without a redirect', async ({
    capture,
    page,
  }) => {
    const query = new URLSearchParams({
      accessKey: Json.stringify({
        limits: [{ limit: '10', token: Chain.ousd }],
        scopes: [{ address: Chain.ousd, selector: '0xa9059c' }],
      }),
      reauthorize: '0',
    })
    const target = `${url}?${query}`
    await page.goto(target)

    await test.step('keeps the app on its page and names the refusal', async () => {
      const requests: string[] = []
      page.on('request', (request) => {
        if (
          request.isNavigationRequest() &&
          request.frame() === page.mainFrame()
        )
          requests.push(new URL(request.url()).pathname)
      })

      expect(await Playwright.run(page, { name: 'Sign in' })).toMatchObject({
        state: 'rejected',
        value: { reason: 'unsupported_call', status: 0 },
      })
      expect(page.url()).toBe(target)
      expect(requests).toEqual([])
      await capture('refused')
    })
  })

  test('refuses a store in memory before it leaves the page, since the page load at the return empties it', async ({
    capture,
    page,
  }) => {
    // The page reads its session from Tempo ID, but a sign-in starts at `/oauth2/`.
    const requests: string[] = []
    page.on('request', (request) => {
      if (request.url().startsWith(`${TempoId.url}/oauth2/`))
        requests.push(request.url())
    })
    await page.goto(url)
    await page.evaluate(() =>
      sessionStorage.setItem('tempo-id-test:store', 'memory'),
    )
    await page.reload()

    await test.step('throws invalid_request at the sign-in, and stays on the page', async () => {
      expect(await Playwright.run(page, { name: 'Sign in' })).toMatchObject({
        state: 'rejected',
        value: {
          code: 'invalid_request',
          message:
            'Invalid store: it holds its values only in this page, and the redirect leaves the page. Keep the state in a store that persists across page loads, such as the default.',
          name: 'Accounts.RequestError',
          status: 0,
        },
      })
      expect(page.url()).toBe(url)
      expect(requests).toEqual([])
      await capture('refused')
    })
  })

  test('throws at the return of a redirect whose state a custom store lost at the page load, and redeems nothing', async ({
    capture,
    code,
    email,
    page,
  }) => {
    const exchanges: string[] = []
    page.on('request', (request) => {
      if (request.url() === `${TempoId.url}/oauth2/token`)
        exchanges.push(request.method())
    })
    await page.goto(url)
    await page.evaluate(() =>
      sessionStorage.setItem('tempo-id-test:store', 'lossy'),
    )
    await page.reload()

    await test.step('leaves the page for Tempo ID’s sign-in', async () => {
      await Playwright.start(page, { name: 'Sign in' })
      await page.waitForURL(`${TempoId.url}/**`)
      await capture('Tempo ID')
    })

    await test.step('throws invalid_request at the return, and removes the code from the URL', async () => {
      await Playwright.signIn(page, { code, email })

      expect(await Playwright.failure(page)).toMatchObject({
        code: 'invalid_request',
        message:
          'Missing sign-in: the store holds no state of this redirect, or it expired. Keep the state in a store that persists across page loads, and start sign-in again.',
        name: 'Accounts.RequestError',
        status: 400,
      })
      expect(page.url()).toBe(url)
      expect(exchanges).toEqual([])
      await capture('refused')
    })
  })

  test('redeems the code once when a duplicate of the tab returns from the same redirect at once, with Store.redis', async ({
    capture,
    code,
    email,
    page,
  }) => {
    const exchanges: string[] = []
    page.context().on('request', (request) => {
      if (request.url() === `${TempoId.url}/oauth2/token`)
        exchanges.push(request.method())
    })
    await page.goto(`${url}?accessKey=false`)
    await page.evaluate(() =>
      sessionStorage.setItem('tempo-id-test:store', 'redis'),
    )
    await page.reload()

    await test.step('leaves the page for Tempo ID’s sign-in', async () => {
      await Playwright.start(page, { name: 'Sign in' })
      await page.waitForURL(`${TempoId.url}/**`)
      await capture('Tempo ID')
    })

    const duplicate =
      await test.step('holds the return, and duplicates the tab with its sessionStorage', async () => {
        // An empty document holds the return, so the tab keeps the callback URL and its own mark.
        await page.route(`${url}?*`, (route) =>
          route.fulfill({
            body: '<!doctype html><link href="data:," rel="icon">',
            contentType: 'text/html',
          }),
        )
        await Playwright.signIn(page, { code, email })
        await page.waitForURL(`${url}?*`)
        await page.unroute(`${url}?*`)
        const items = await page.evaluate(() => Object.entries(sessionStorage))
        const duplicate = await page.context().newPage()
        await duplicate.addInitScript((items) => {
          for (const [key, value] of items) sessionStorage.setItem(key, value)
        }, items)
        await capture('held')
        return duplicate
      })

    await test.step('loads the return in both tabs at once, and redeems the code in one', async () => {
      await Promise.all([page.reload(), duplicate.goto(page.url())])

      const outcome = async (tab: typeof page) => {
        if (await tab.locator('#failure').count())
          return (await Playwright.failure(tab)).code
        if (await tab.locator('#status').count())
          return tab.locator('#status').innerText()
        return undefined
      }
      await expect
        .poll(async () =>
          (await Promise.all([page, duplicate].map(outcome))).sort((a, b) =>
            String(a).localeCompare(String(b)),
          ),
        )
        .toEqual(['invalid_request', 'signedIn'])
      expect(exchanges).toEqual(['POST'])
      await capture('redeemed once')
    })
  })

  test('throws the denial at the return of a redirect whose state a custom store lost at the page load, and removes it from the URL', async ({
    capture,
    code,
    email,
    page,
  }) => {
    await page.goto(url)

    await test.step('signs in, then signs out of the app alone', async () => {
      await Playwright.start(page, { name: 'Sign in' })
      await Playwright.signIn(page, { code, email })
      await expect(page.locator('#status')).toHaveText('signedIn')

      await Playwright.run(page, { name: 'Sign out' })
      await expect(page.locator('#status')).toHaveText('signedOut')
    })

    await page.evaluate(() =>
      sessionStorage.setItem('tempo-id-test:store', 'lossy'),
    )
    await page.reload()
    // The store lost the sign-out, so the page's own restore signs in again through the Tempo ID
    // session. It settles before the sign-in, so its request is not one of the return.
    await expect(page.locator('#status')).toHaveText('signedIn')

    await test.step('throws access_denied at the return, removes the refusal from the URL, and authorizes no other way', async () => {
      await Playwright.start(page, { name: 'Sign in' })
      const authorizations: string[] = []
      page.on('request', (request) => {
        if (request.url() === `${TempoId.url}/v1/authorize`)
          authorizations.push(request.method())
      })
      const returned = page.waitForRequest(
        (request) =>
          request.isNavigationRequest() && request.url().startsWith(`${url}?`),
      )
      await Playwright.deny(page)
      await returned

      expect(await Playwright.failure(page)).toMatchObject({
        code: 'access_denied',
        name: 'Accounts.RequestError',
        status: 0,
      })
      expect(page.url()).toBe(url)
      expect(authorizations).toEqual([])
      await capture('refused')
    })
  })

  test('throws the denial at the return of a redirect that a custom store lost only to the instance that started it, also beside an instance of the app on another chain', async ({
    capture,
    code,
    email,
    page,
  }) => {
    await page.goto(url)

    await test.step('signs in, then signs out of the app alone', async () => {
      await Playwright.start(page, { name: 'Sign in' })
      await Playwright.signIn(page, { code, email })
      await expect(page.locator('#status')).toHaveText('signedIn')

      await Playwright.run(page, { name: 'Sign out' })
      await expect(page.locator('#status')).toHaveText('signedOut')
    })

    await page.evaluate(() => {
      sessionStorage.setItem('tempo-id-test:second', 'lossy')
      sessionStorage.setItem('tempo-id-test:store', 'lossy')
    })
    await page.reload()

    await test.step('denies the sign-in, which the second instance leaves to the first', async () => {
      await Playwright.start(page, { name: 'Sign in' })
      const returned = page.waitForRequest(
        (request) =>
          request.isNavigationRequest() && request.url().startsWith(`${url}?`),
      )
      await Playwright.deny(page)
      await returned

      expect(await Playwright.failure(page)).toMatchObject({
        code: 'access_denied',
        name: 'Accounts.RequestError',
        status: 0,
      })
      expect(
        await page.evaluate(() =>
          sessionStorage.getItem('tempo-id-test:second-outcome'),
        ),
      ).toBe('signedOut')
      await capture('refused')
    })
  })

  test('throws the denial at the return of a redirect that a custom store lost with the chain that `switchChain` selected', async ({
    capture,
    code,
    email,
    page,
  }) => {
    await page.goto(url)

    await test.step('signs in, then signs out of the app alone', async () => {
      await Playwright.start(page, { name: 'Sign in' })
      await Playwright.signIn(page, { code, email })
      await expect(page.locator('#status')).toHaveText('signedIn')

      await Playwright.run(page, { name: 'Sign out' })
      await expect(page.locator('#status')).toHaveText('signedOut')
    })

    await page.evaluate(() =>
      sessionStorage.setItem('tempo-id-test:store', 'lossy'),
    )
    await page.reload()

    await test.step('selects the second chain, then denies the sign-in', async () => {
      await Playwright.run(page, { name: 'Switch to the second chain' })
      await Playwright.start(page, { name: 'Sign in' })
      const authorizations: string[] = []
      page.on('request', (request) => {
        if (request.url() === `${TempoId.url}/v1/authorize`)
          authorizations.push(request.method())
      })
      const returned = page.waitForRequest(
        (request) =>
          request.isNavigationRequest() && request.url().startsWith(`${url}?`),
      )
      await Playwright.deny(page)
      await returned

      expect(await Playwright.failure(page)).toMatchObject({
        code: 'access_denied',
        name: 'Accounts.RequestError',
        status: 0,
      })
      expect(page.url()).toBe(url)
      expect(authorizations).toEqual([])
      await capture('refused')
    })
  })

  test("throws the denial at the return of a redirect whose state a custom store lost, and keeps the redirect URI's own `error`", async ({
    capture,
    code,
    email,
    page,
  }) => {
    await page.goto(url)

    await test.step('signs in, then signs out of the app alone', async () => {
      await Playwright.start(page, { name: 'Sign in' })
      await Playwright.signIn(page, { code, email })
      await expect(page.locator('#status')).toHaveText('signedIn')

      await Playwright.run(page, { name: 'Sign out' })
      await expect(page.locator('#status')).toHaveText('signedOut')
    })

    await page.evaluate(() => {
      sessionStorage.setItem(
        'tempo-id-test:redirect-query',
        '?error=app_notice',
      )
      sessionStorage.setItem('tempo-id-test:store', 'lossy')
    })
    await page.reload()

    await test.step("throws access_denied at the return, and keeps the app's own `error` in the URL", async () => {
      await Playwright.start(page, { name: 'Sign in' })
      const returned = page.waitForRequest(
        (request) =>
          request.isNavigationRequest() &&
          request.url().startsWith(`${url}?error=app_notice&`),
      )
      await Playwright.deny(page)
      await returned

      expect(await Playwright.failure(page)).toMatchObject({
        code: 'access_denied',
        name: 'Accounts.RequestError',
        status: 0,
      })
      expect(page.url()).toBe(`${url}?error=app_notice`)
      await capture('refused')
    })
  })

  test('throws the refusal of a sign-in that the user denies, once', async ({
    capture,
    code,
    email,
    page,
  }) => {
    await page.goto(url)

    await test.step('signs in, then signs out of the app alone', async () => {
      await Playwright.start(page, { name: 'Sign in' })
      await Playwright.signIn(page, { code, email })
      await expect(page.locator('#status')).toHaveText('signedIn')

      await Playwright.run(page, { name: 'Sign out' })
      await expect(page.locator('#status')).toHaveText('signedOut')
      await capture('signed out of the app')
    })

    let callback = ''
    await test.step('throws the refusal from `useSession` at the return', async () => {
      await Playwright.start(page, { name: 'Sign in' })
      const returned = page.waitForRequest(
        (request) =>
          request.isNavigationRequest() && request.url().startsWith(`${url}?`),
      )
      await capture('approval')
      await Playwright.deny(page)
      callback = (await returned).url()

      expect(new URL(callback).searchParams.get('error')).toBe('access_denied')
      expect(await Playwright.failure(page)).toMatchObject({
        code: 'access_denied',
        name: 'Accounts.RequestError',
        status: 0,
      })
      expect(page.url()).toBe(url)
      await capture('refused')
    })

    await test.step('holds no state of the redirect after the refusal', async () => {
      await page.goto(callback)

      await expect(page.locator('#status')).toHaveText('signedOut')
      await expect(page.locator('#failure')).toHaveCount(0)
      await capture('signed out')
    })
  })

  test('throws expiry_passed at the return of a redirect whose access key expired before the code exchange', async ({
    capture,
    code,
    email,
    page,
  }) => {
    // Tempo ID refuses an expiry that passed, so the expiry leaves time for a slow sign-in.
    await page.goto(`${url}?expiry=15s`)
    // The expiry, in seconds, of the key authorization that the authorization request sends, in its
    // URL or its pushed form.
    let expiry: number | undefined
    page.on('request', (request) => {
      if (!request.url().startsWith(`${TempoId.url}/oauth2/`)) return
      const value =
        new URL(request.url()).searchParams.get('key_authorization') ??
        new URLSearchParams(request.postData() ?? '').get('key_authorization')
      if (value)
        expiry = (
          JSON.parse(Buffer.from(value, 'base64url').toString()) as {
            expiry: number
          }
        ).expiry
    })
    // The exchange reaches Tempo ID only after the expiry, as from a connection that returns late.
    await page.route(`${TempoId.url}/oauth2/token`, async (route) => {
      await expect
        .poll(() => Date.now() - (expiry ?? Number.POSITIVE_INFINITY) * 1000, {
          timeout: 20_000,
        })
        .toBeGreaterThan(1_000)
      await route.continue()
    })
    await Playwright.start(page, { name: 'Sign in' })

    await test.step('signs in, and returns with a code', async () => {
      await page.waitForURL(`${TempoId.url}/**`)
      await Playwright.signIn(page, { code, email })
      await page.waitForURL(url)
      await capture('returned')
    })

    await test.step('names the expiry of the access key', async () => {
      await expect(page.locator('#failure')).toBeVisible({ timeout: 20_000 })
      expect(await Playwright.failure(page)).toMatchObject({
        code: 'invalid_grant',
        reason: 'expiry_passed',
        status: 400,
      })
      expect(page.url()).toBe(url)
      await capture('expired')
    })
  })

  test('throws the reason of a challenge and of a resource that Tempo ID refuses', async ({
    capture,
    page,
  }) => {
    const refused = [
      {
        code: 'invalid_request',
        name: 'challenge',
        query: { challenge: 'x'.repeat(1025) },
        reason: 'invalid_field',
      },
      {
        code: 'invalid_target',
        name: 'resource',
        query: { resource: 'https://api.accounts-e2e.example/unregistered' },
        reason: 'invalid_target',
      },
    ]
    for (const { code, name, query, reason } of refused)
      await test.step(`throws ${reason} for the ${name}`, async () => {
        await page.goto(`${url}?${new URLSearchParams(query)}`)
        await Playwright.start(page, { name: 'Sign in' })

        expect(await Playwright.failure(page)).toMatchObject({
          code,
          name: 'Accounts.RequestError',
          reason,
          status: 0,
        })
        expect(page.url()).toBe(url)
        await capture(name)
      })
  })

  test('requests the code of the redirect at the click, beside the reads of a store over a network', async ({
    capture,
    page,
  }) => {
    // Each command of the page's Redis takes 200 ms in each direction, as on a network.
    await page.addInitScript(() => {
      sessionStorage.setItem('tempo-id-test:store', 'redis')
      document.addEventListener(
        'click',
        () => {
          ;(globalThis as { clicked?: number }).clicked ??= performance.now()
        },
        { capture: true },
      )
    })
    await page.goto(`${url}?accessKey=false`)
    await expect(page.locator('#status')).toHaveText('signedOut')
    // The time from the click to the first request of the redirect's code, in milliseconds.
    const elapsed = () =>
      page.evaluate(() => {
        const [first] = performance
          .getEntriesByType('resource')
          .filter((entry) => /\/redirect-[\w-]+\.js$/.test(entry.name))
        const { clicked } = globalThis as { clicked?: number }
        return first && clicked !== undefined ? first.startTime - clicked : null
      })

    await test.step('requests the code before the reads of the store answer', async () => {
      // The page loads no code of the redirect before the click, so the click starts the request.
      const before = await page.evaluate(
        () =>
          performance
            .getEntriesByType('resource')
            .filter((entry) => /\/redirect-[\w-]+\.js$/.test(entry.name))
            .length,
      )
      await Playwright.start(page, { name: 'Sign in' })
      // The page leaves for Tempo ID after the reads, so the poll keeps the one read it takes.
      let measured: number | null = null
      await expect
        .poll(async () => {
          measured = await elapsed()
          return measured
        })
        .not.toBeNull()

      expect(before).toBe(0)
      expect(measured).toBeGreaterThanOrEqual(0)
      expect(measured).toBeLessThan(200)
      await page.waitForURL(`${TempoId.url}/**`)
      await capture('Tempo ID')
    })
  })

  test('requests the code of the redirect at the return, beside the reads of a store over a network', async ({
    capture,
    code,
    email,
    page,
  }) => {
    // Each command of the page's Redis reaches it after 200 ms, as on a network, and takes its lock.
    await page.addInitScript(() => {
      sessionStorage.setItem('tempo-id-test:store', 'redis')
      const request = navigator.locks.request.bind(navigator.locks)
      navigator.locks.request = ((...args: Parameters<typeof request>) => {
        if (args[0] === 'tempo-id-test:redis')
          (globalThis as { reached?: number }).reached ??= performance.now()
        return request(...args)
      }) as typeof request
    })
    await page.goto(`${url}?accessKey=false`)
    await expect(page.locator('#status')).toHaveText('signedOut')

    await test.step('leaves the page for Tempo ID’s sign-in', async () => {
      await Playwright.start(page, { name: 'Sign in' })
      await page.waitForURL(`${TempoId.url}/**`)
      await capture('Tempo ID')
    })

    await test.step('requests the code before the first read reaches the store', async () => {
      await Playwright.signIn(page, { code, email })
      await expect(page.locator('#status')).toHaveText('signedIn')

      const { reached, requested } = await page.evaluate(() => ({
        reached: (globalThis as { reached?: number }).reached,
        requested: performance
          .getEntriesByType('resource')
          .find((entry) => /\/redirect-[\w-]+\.js$/.test(entry.name))
          ?.startTime,
      }))
      expect(requested).toBeLessThan(reached!)
      await capture('signed in')
    })
  })

  test('prefetches the assets of Tempo ID’s sign-in page once', async ({
    capture,
    page,
  }) => {
    // The reads of Tempo ID's asset list, which the page sends.
    const reads: string[] = []
    page.on('request', (request) => {
      if (request.url().startsWith(`${TempoId.url}/v1/auth/assets`))
        reads.push(`${request.method()} ${new URL(request.url()).pathname}`)
    })
    await page.goto(url)
    const links = page.locator('link[rel="prefetch"]')
    await expect(links).toHaveCount(0)

    const assets =
      await test.step('adds a prefetch link per asset of Tempo ID', async () => {
        const first = await Playwright.run(page, { name: 'Prefetch' })
        const assets = first.value as readonly string[]

        expect(assets.length).toBeGreaterThan(0)
        for (const asset of assets)
          expect(new URL(asset).origin).toBe(TempoId.url)
        await expect(links).toHaveCount(assets.length)
        await capture('prefetched')
        return assets
      })

    await test.step('adds no link and reads no asset list at a second prefetch', async () => {
      expect((await Playwright.run(page, { name: 'Prefetch' })).value).toEqual(
        assets,
      )
      await expect(links).toHaveCount(assets.length)
      expect(reads).toEqual(['GET /v1/auth/assets'])
      await capture('prefetched again')
    })
  })

  test('completes a return in a tab that did not start the sign-in', async ({
    capture,
    code,
    context,
    email,
    page,
  }) => {
    await page.goto(url)

    // The tab that starts the sign-in keeps the verifier in its `sessionStorage`, and the origin's
    // IndexedDB keeps the redirect's state.
    const authorize =
      await test.step('starts the sign-in in the first tab', async () => {
        const requested = page.waitForRequest((request) =>
          request.url().startsWith(`${TempoId.url}/oauth2/authorize?`),
        )
        await Playwright.start(page, { name: 'Sign in' })
        const authorize = (await requested).url()
        await page.waitForURL(`${TempoId.url}/**`)
        await capture('first tab')
        return authorize
      })

    await test.step('signs in and returns in a second tab', async () => {
      const tab = await context.newPage()
      await tab.goto(authorize)
      await Playwright.signIn(tab, { code, email })

      await expect(tab.locator('#status')).toHaveText('signedIn')
      await expect(tab.locator('#email')).toHaveText(email)
      expect(tab.url()).toBe(url)
      await capture('second tab', tab)
    })
  })

  test('completes the return of a redirect after another tab selects the second chain', async ({
    capture,
    code,
    context,
    email,
    page,
  }) => {
    await page.goto(url)
    const tab = await context.newPage()
    await tab.goto(url)

    await test.step('starts the sign-in in the first tab, and selects the second chain in the second tab', async () => {
      await Playwright.start(page, { name: 'Sign in' })
      await page.waitForURL(`${TempoId.url}/**`)
      await Playwright.run(tab, { name: 'Switch to the second chain' })
      await capture('second tab', tab)
    })

    await test.step('signs in, and redeems the code at the return', async () => {
      await Playwright.signIn(page, { code, email })

      await expect(page.locator('#status')).toHaveText('signedIn')
      await expect(page.locator('#email')).toHaveText(email)
      expect(page.url()).toBe(url)
      await capture('returned')
    })
  })

  test('refuses a return whose redirect another tab completed, and revokes the tokens of its code', async ({
    capture,
    code,
    context,
    email,
    page,
  }) => {
    const requests: string[] = []
    page.on('request', (request) => {
      const { origin, pathname } = new URL(request.url())
      if (origin === TempoId.url && pathname.startsWith('/oauth2/'))
        requests.push(`${request.method()} ${pathname}`)
    })
    await page.goto(url)

    const authorize =
      await test.step('starts the sign-in in the first tab', async () => {
        const requested = page.waitForRequest((request) =>
          request.url().startsWith(`${TempoId.url}/oauth2/authorize?`),
        )
        await Playwright.start(page, { name: 'Sign in' })
        const authorize = (await requested).url()
        await page.waitForURL(`${TempoId.url}/**`)
        await capture('first tab')
        return authorize
      })

    const tab =
      await test.step('signs in and returns in a second tab, which removes the state of the redirect', async () => {
        const tab = await context.newPage()
        await tab.goto(authorize)
        await Playwright.signIn(tab, { code, email })

        await expect(tab.locator('#status')).toHaveText('signedIn')
        await capture('second tab', tab)
        return tab
      })

    await test.step('throws a refusal at the return of the first tab, whose code its verifier redeemed', async () => {
      requests.length = 0
      // The browser holds a Tempo ID session, so the request of the first tab needs only an approval.
      await page.goto(authorize)
      await Playwright.approve(page)

      expect(await Playwright.failure(page)).toMatchObject({
        code: 'invalid_request',
        name: 'Accounts.RequestError',
        status: 400,
      })
      expect(page.url()).toBe(url)
      // The page revokes the refresh token of its code, then the one of the session that the
      // refusal ends.
      await expect
        .poll(() => requests.filter((request) => request.startsWith('POST')))
        .toEqual([
          'POST /oauth2/token',
          'POST /oauth2/revoke',
          'POST /oauth2/revoke',
        ])
      await capture('refused')
    })

    await test.step('ends the session of the second tab, as each refusal after a sign-in does', async () => {
      await expect(tab.locator('#status')).toHaveText('signedOut')
      await capture('second tab signed out', tab)
    })
  })

  test('returns the session of one redirect to each instance of the page on one store', async ({
    capture,
    code,
    email,
    page,
  }) => {
    const requests: string[] = []
    page.on('request', (request) => {
      const { origin, pathname } = new URL(request.url())
      if (origin === TempoId.url && pathname === '/oauth2/token')
        requests.push(pathname)
    })
    await page.goto(url)

    await test.step('signs in, and returns to a page of two instances', async () => {
      await page.evaluate(() =>
        sessionStorage.setItem('tempo-id-test:second', 'shared'),
      )
      await Playwright.start(page, { name: 'Sign in' })
      await Playwright.signIn(page, { code, email })

      await expect(page.locator('#status')).toHaveText('signedIn')
      await capture('returned')
    })

    await test.step('returns the session to both reads, from one code exchange', async () => {
      const emails = await page.evaluate(() =>
        sessionStorage.getItem('tempo-id-test:second-outcome'),
      )
      expect(JSON.parse(emails!)).toEqual([email, email])
      expect(requests).toEqual(['/oauth2/token'])
      await capture('signed in')
    })
  })

  test('keeps the session at a copy of a completed callback, whose code Tempo ID refuses', async ({
    capture,
    code,
    context,
    email,
    page,
  }) => {
    // A browser copies the `sessionStorage` of a tab to its duplicate, so the duplicate of a
    // callback's tab holds the verifier of the redirect. The origin's `localStorage` carries it here.
    await page.addInitScript(() => {
      const ticket = sessionStorage.getItem('tempo-id:redirect')
      if (ticket) localStorage.setItem('ticket', ticket)
    })
    await page.goto(url)

    const callback =
      await test.step('signs in and returns in the first tab, which redeems the code', async () => {
        await Playwright.start(page, { name: 'Sign in' })
        const returned = page.waitForRequest(
          (request) =>
            request.isNavigationRequest() &&
            request.url().startsWith(`${url}?`),
        )
        await Playwright.signIn(page, { code, email })
        const callback = (await returned).url()

        await expect(page.locator('#status')).toHaveText('signedIn')
        await capture('first tab')
        return callback
      })

    const tab =
      await test.step('redeems the code again in a copy of the callback, which Tempo ID refuses', async () => {
        const tab = await context.newPage()
        const responses: string[] = []
        tab.on('response', (response) => {
          const { origin, pathname } = new URL(response.url())
          if (origin === TempoId.url && pathname.startsWith('/oauth2/'))
            responses.push(
              `${response.request().method()} ${pathname} ${response.status()}`,
            )
        })
        await tab.addInitScript(() => {
          const ticket = localStorage.getItem('ticket')
          if (ticket && location.search.includes('code='))
            sessionStorage.setItem('tempo-id:redirect', ticket)
        })
        await tab.goto(callback)

        await expect.poll(() => responses).toEqual(['POST /oauth2/token 400'])
        expect(tab.url()).toBe(url)
        await capture('refused exchange', tab)
        return tab
      })

    await test.step('keeps the session of the first tab in both tabs, with no failure', async () => {
      await expect(tab.locator('#status')).toHaveText('signedIn')
      await expect(tab.locator('#email')).toHaveText(email)
      await expect(tab.locator('#failure')).toHaveCount(0)
      await capture('copy', tab)

      await expect(page.locator('#status')).toHaveText('signedIn')
      await capture('first tab signed in')
    })
  })

  test('approves a second sign-in with no code', async ({
    capture,
    code,
    email,
    page,
  }) => {
    await page.goto(url)

    const first = await test.step('signs in with a code', async () => {
      await Playwright.start(page, { name: 'Sign in' })
      await Playwright.signIn(page, { code, email })

      await expect(page.locator('#status')).toHaveText('signedIn')
      await capture('signed in')
      return (await Playwright.run(page, { name: 'Session' })).value
    })

    await test.step('leaves for Tempo ID at the second sign-in', async () => {
      await Playwright.start(page, { name: 'Sign in' })
      await page.waitForURL(`${TempoId.url}/**`)
      await capture('approval')
    })

    await test.step('approves with no code, and returns with another access key', async () => {
      await Playwright.approve(page)

      await expect(page.locator('#status')).toHaveText('signedIn')
      const second = (await Playwright.run(page, { name: 'Session' })).value
      expect(second.email).toBe(email)
      expect(second.key.id).not.toBe(first.key.id)
      await capture('signed in again')
    })
  })
})

test.describe('redirect with `open`', () => {
  test('signs in on the page that `open` shows, and returns the session', async ({
    capture,
    code,
    email,
    page,
  }) => {
    await page.goto(openUrl)

    const window =
      await test.step('shows Tempo ID’s page in the window of `open`', async () => {
        const window = await Playwright.popup(page, {
          open: () => Playwright.start(page, { name: 'Sign in' }),
        })
        await window.waitForURL(`${TempoId.url}/**`)
        await capture('Tempo ID', window)
        return window
      })

    await test.step('returns the session to the page, which did not leave', async () => {
      await Playwright.signIn(window, { code, email })

      const session = await Playwright.outcome(page, { name: 'Sign in' })
      expect(session).toMatchObject({ state: 'fulfilled', value: { email } })
      expect(session.value.key.id).toMatch(/^0x[0-9a-fA-F]{40}$/)
      await expect(page.locator('#status')).toHaveText('signedIn')
      expect(page.url()).toBe(openUrl)
      await capture('signed in')
    })
  })

  test('returns no session when `open` resolves with no URL', async ({
    capture,
    page,
  }) => {
    await page.goto(openUrl)

    await test.step('opens the window of a sign-in, which the user closes', async () => {
      const window = await Playwright.popup(page, {
        open: () => Playwright.start(page, { name: 'Sign in' }),
      })
      await window.waitForURL(`${TempoId.url}/**`)
      await capture('Tempo ID', window)
      await window.close()
      await capture('window closed')
    })

    await test.step('resolves with no session, once `open` returns no URL', async () => {
      await Playwright.run(page, { name: 'Dismiss' })

      expect(await Playwright.outcome(page, { name: 'Sign in' })).toEqual({
        state: 'fulfilled',
        value: null,
      })
      await expect(page.locator('#status')).toHaveText('signedOut')
      await capture('signed out')
    })
  })

  test('asks the user to sign in again at the first sign-in after a sign-out', async ({
    capture,
    code,
    context,
    email,
    page,
  }) => {
    const prompts: (string | null)[] = []
    context.on('request', (request) => {
      if (request.url().startsWith(`${TempoId.url}/oauth2/authorize?`))
        prompts.push(new URL(request.url()).searchParams.get('prompt'))
    })
    await page.goto(openUrl)

    await test.step('signs in, then signs out of the app alone', async () => {
      const window = await Playwright.popup(page, {
        open: () => Playwright.start(page, { name: 'Sign in' }),
      })
      await Playwright.signIn(window, { code, email })
      await expect(page.locator('#status')).toHaveText('signedIn')

      await Playwright.run(page, { name: 'Sign out' })
      await expect(page.locator('#status')).toHaveText('signedOut')
      await capture('signed out of the app')
    })

    await test.step('requests `prompt=login`, so Tempo ID’s session signs nobody in', async () => {
      const window = await Playwright.popup(page, {
        open: () => Playwright.start(page, { name: 'Sign in' }),
      })
      await expect(Playwright.form(window)).toBeVisible()
      await capture('sign-in form', window)
      await Playwright.signIn(window, { code, email })

      expect(await Playwright.outcome(page, { name: 'Sign in' })).toMatchObject(
        {
          state: 'fulfilled',
          value: { email },
        },
      )
      expect(prompts).toEqual([null, 'login'])
      await capture('signed in again')
    })

    await test.step('requests no prompt at the sign-in after it', async () => {
      const window = await Playwright.popup(page, {
        open: () => Playwright.start(page, { name: 'Sign in' }),
      })
      await expect.poll(() => Playwright.screen(window)).toBe('approval')
      await capture('approval', window)
      await Playwright.approve(window)

      expect(await Playwright.outcome(page, { name: 'Sign in' })).toMatchObject(
        {
          state: 'fulfilled',
          value: { email },
        },
      )
      expect(prompts).toEqual([null, 'login', null])
      await capture('signed in with no prompt')
    })
  })
})
