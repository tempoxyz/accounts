/**
 * Tests the session that a sign-in on the dialog page of the web test app saves: its restore at a
 * page load, its refresh, the refusals that end it, its tokens' use, its sign-out, and its sync
 * between the tabs of a browser. `useSession` shows each status that a page renders, and `dialog.session`
 * returns the session that a page without `react` shows.
 * @module
 */
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { type BrowserContext, chromium, type Page } from '@playwright/test'
import { Hint } from 'accounts/hint'
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts'
import * as Apps from '../Apps.js'
import * as Chain from '../Chain.js'
import * as Playwright from '../Playwright.js'
import { expect, test } from '../Playwright.js'
import * as TempoId from '../TempoId.js'
import * as Web from '../Web.js'

/** The URL of the dialog page. */
const url = `${Apps.web.url}${Apps.web.paths.dialog}`

/** The URL of the dialog page whose `useSession` authorizes nothing at a mount. */
const passive = `${url}?reauthorize=0`

/**
 * A state cookie of a handoff to Tempo ID's sign-in, whose sign-in Tempo ID holds no record of. The
 * suite's Tempo ID has no site, so no authorization sends it.
 */
const handoffCookie = `__Host-tempo-id-login.0=${'a'.repeat(43)}; Path=/; Secure; SameSite=Lax`

/** The URL of Tempo ID's token endpoint. */
const tokenUrl = `${TempoId.url}/oauth2/token`

/**
 * Returns each request that `page` sends to Tempo ID from now on, except its assets, as
 * `METHOD /path`, in order. The list grows as the requests leave.
 */
function record(page: Page) {
  const requests: string[] = []
  page.on('request', (request) => {
    const { origin, pathname } = new URL(request.url())
    if (origin === TempoId.url && !pathname.startsWith('/assets/'))
      requests.push(`${request.method()} ${pathname}`)
  })
  return requests
}

/** The error of a refresh whose refresh token Tempo ID refuses. */
const refused = {
  code: 'invalid_grant',
  name: 'Accounts.RequestError',
  status: 400,
}

/** Signs `email` in through the dialog on `page`, and returns the session that the page shows. */
async function enter(page: Page, options: enter.Options) {
  await Playwright.start(page, { name: 'Sign in' })
  await Playwright.signIn(await Playwright.dialog(page), options)

  const session = await Playwright.outcome(page, { name: 'Sign in' })
  expect(session.state).toBe('fulfilled')
  await expect(page.locator('#status')).toHaveText('signedIn')
  return session.value
}

declare namespace enter {
  type Options = {
    /** Returns the code that the inbox holds for an address. */
    code: Playwright.Code
    /** The address to sign in. */
    email: string
  }
}

/**
 * Returns the grant type of each request that `target` sends to Tempo ID's token endpoint from now
 * on, in order. The list grows as the requests leave.
 */
function grants(target: BrowserContext | Page) {
  const types: string[] = []
  target.on('request', (request) => {
    if (request.url() !== tokenUrl) return
    types.push(
      new URLSearchParams(request.postData() ?? '').get('grant_type') ?? '',
    )
  })
  return types
}

/**
 * Rejects the authorization of the page that `reauthorize=late` opens. Returns the session that a new
 * reader shows, whose mount follows the rejected restore. A page that an error replaced mounts none.
 */
async function rejectAuthorization(page: Page) {
  await page.evaluate(() => {
    window.dispatchEvent(new Event('test-app-web:reauthorize'))
  })
  return Playwright.run(page, { name: 'Mount a session reader' })
}

test.describe('session', () => {
  test('reports the authorization rejection to the error boundary', async ({
    capture,
    page,
  }) => {
    await test.step('shows a rejection without a reason on mount', async () => {
      await page.goto(`${url}?preload=0&reauthorize=reject`)

      await expect(page.locator('#failure')).toHaveText(
        '{"message":"undefined","name":null}',
      )
      await capture('restore failed')
    })

    await test.step('shows the rejected function without calling it as a state updater', async () => {
      await page.goto(`${url}?preload=0&reauthorize=reject-function`)

      await expect(page.locator('#failure')).toHaveText(
        JSON.stringify({ message: String(String), name: null }),
      )
      await capture('rejected function')
    })
  })

  test('shows the session of a sign-in that completes before the authorization of the app rejects', async ({
    capture,
    code,
    email,
    page,
  }) => {
    await page.goto(`${url}?reauthorize=late`)
    await expect(page.locator('html[data-reauthorize="running"]')).toHaveCount(
      1,
    )
    await expect(page.locator('#status')).toHaveText('pending')

    await test.step('signs in while the authorization runs', async () => {
      await enter(page, { code, email })
      await capture('signed in')
    })

    await test.step('keeps the page at the rejection', async () => {
      expect(await rejectAuthorization(page)).toMatchObject({
        state: 'fulfilled',
        value: { email },
      })
      await expect(page.locator('#failure')).toHaveCount(0)
      await capture('rejected')
    })
  })

  test('stays signed out after a sign-out that completes before the authorization of the app rejects', async ({
    capture,
    page,
  }) => {
    await page.goto(`${url}?reauthorize=late`)
    await expect(page.locator('html[data-reauthorize="running"]')).toHaveCount(
      1,
    )
    await expect(page.locator('#status')).toHaveText('pending')

    await test.step('signs out while the authorization runs', async () => {
      await Playwright.run(page, { name: 'Sign out' })
      await expect(page.locator('#status')).toHaveText('signedOut')
      await capture('signed out')
    })

    await test.step('keeps the page at the rejection', async () => {
      expect(await rejectAuthorization(page)).toEqual({
        state: 'fulfilled',
        value: null,
      })
      await expect(page.locator('#failure')).toHaveCount(0)
      await capture('rejected')
    })
  })

  test('releases dropped instances on a shared memory store', async ({
    capture,
    page,
  }) => {
    await page.goto(`${passive}&store=memory&preload=0`)
    await test.step('drops the peers after they open their channels', async () => {
      expect(
        (await Playwright.run(page, { name: 'Drop instances' })).value,
      ).toBe(20)
      await capture('dropped')
    })

    await test.step('keeps no session reader alive through a channel', async () => {
      await expect
        .poll(async () => {
          await page.requestGC()
          return (await Playwright.run(page, { name: 'Count live readers' }))
            .value
        })
        .toBe(0)
      await capture('collected')
    })
  })

  test('restores the session at a page load with no request for tokens', async ({
    capture,
    code,
    email,
    page,
  }) => {
    const recipient = privateKeyToAddress(generatePrivateKey())
    await page.goto(url)
    const before = await enter(page, { code, email })

    await test.step('shows the saved session after a reload', async () => {
      const requests = grants(page)
      await page.reload()

      await expect(page.locator('#history')).toHaveText('pending signedIn')
      expect((await Playwright.run(page, { name: 'Session' })).value).toEqual(
        before,
      )
      expect(requests).toEqual([])
      await capture('restored')
    })

    await test.step('sends OUSD with the access key that the store kept', async () => {
      await Chain.fund({ address: before.key.account })
      const transfer = await Playwright.send(page, {
        amount: '2',
        to: recipient,
      })

      expect(transfer.state).toBe('fulfilled')
      expect(
        await Chain.balance({ address: recipient, token: Chain.ousd }),
      ).toBe(2_000_000n)
      await capture('sent')
    })
  })

  test('reports to the error boundary a module of the saved account that does not load, and restores the session at the next page load', async ({
    capture,
    code,
    email,
    errors,
    page,
  }) => {
    // Only a saved session that holds an account loads the module at a restore. A sign-in through the
    // app's own form saves one, and a sign-in through the dialog saves none.
    const url = Web.url({ clientId: Apps.web.clientIdSign })
    await page.goto(url)
    expect((await Playwright.signIn_custom(page, { code, email })).state).toBe(
      'fulfilled',
    )
    const before = (await Playwright.run(page, { name: 'Session' })).value
    expect(before.account).toMatch(/^0x[0-9a-fA-F]{40}$/)
    // The app imports a part of the module statically, whose file the page preloads. The build gives
    // the import on demand a file of its own.
    const html = await (await page.request.get(url)).text()
    const files = (file: URL) =>
      file.pathname.startsWith('/assets/TempoAccount-') &&
      !html.includes(file.pathname)

    await test.step('shows the failed import, not the sign-in, while the file does not load', async () => {
      const aborted: string[] = []
      await page.route(files, (route) => {
        aborted.push(new URL(route.request().url()).pathname)
        return route.abort()
      })
      await page.reload()

      await expect.poll(() => aborted.length).toBeGreaterThan(0)
      await expect(page.locator('#failure')).toContainText('TypeError')
      await capture('import failed')
    })

    await test.step('shows the saved session after a reload once the file loads', async () => {
      await page.unroute(files)
      await page.reload()

      await expect(page.locator('#history')).toHaveText('pending signedIn')
      expect((await Playwright.run(page, { name: 'Session' })).value).toEqual(
        before,
      )
      await capture('restored')
    })
    // The console logs each request that the test aborts, and nothing else.
    expect(new Set(errors.splice(0))).toEqual(
      new Set(['Failed to load resource: net::ERR_FAILED']),
    )
  })

  test('sets the session hint at a sign-in and a restore, and expires it at a sign-out and at a load without a session', async ({
    capture,
    code,
    email,
    page,
  }) => {
    const hinted = async () =>
      Hint.has(await page.evaluate(() => document.cookie))

    await test.step('expires a hint at a load that restores no session', async () => {
      await page
        .context()
        .addCookies([{ name: Hint.cookie, url: Apps.web.url, value: '1' }])
      await page.goto(`${passive}&hint=1`)

      await expect(page.locator('#status')).toHaveText('signedOut')
      await expect.poll(hinted).toBe(false)
      await capture('no session')
    })

    await test.step('sets the hint at the sign-in', async () => {
      await enter(page, { code, email })

      expect(await hinted()).toBe(true)
      await capture('signed in')
    })

    await test.step('keeps the hint at a reload that restores the session', async () => {
      await page.reload()

      await expect(page.locator('#status')).toHaveText('signedIn')
      expect(await hinted()).toBe(true)
      await capture('restored')
    })

    await test.step('expires the hint at the sign-out', async () => {
      await Playwright.run(page, { name: 'Sign out' })

      await expect(page.locator('#status')).toHaveText('signedOut')
      expect(await hinted()).toBe(false)
      await capture('signed out')
    })
  })

  test('keeps the session hint at the expiry of the access key in an open page, so the next load restores the session', async ({
    capture,
    code,
    email,
    page,
  }) => {
    const hinted = async () =>
      Hint.has(await page.evaluate(() => document.cookie))
    // Tempo ID refuses an expiry that passed, so the expiry leaves time for a slow sign-in.
    await page.goto(`${url}?expiry=15s&hint=1`)
    const before = await enter(page, { code, email })

    await test.step('keeps the hint at the expiry of the access key', async () => {
      await expect(page.locator('#history')).toHaveText(
        'pending signedOut signedIn signedOut',
        { timeout: 30_000 },
      )
      expect(await hinted()).toBe(true)
      await capture('expired')
    })

    await test.step('restores the session without an access key at the next load', async () => {
      await page.goto(`${url}?hint=1`)

      await expect(page.locator('#status')).toHaveText('signedIn')
      const after = (await Playwright.run(page, { name: 'Session' })).value
      // Only the passkey signs an access key, and the restore runs no prompt.
      expect(after).toMatchObject({ email, key: null })
      expect(before.key.id).toMatch(/^0x/)
      expect(await hinted()).toBe(true)
      await capture('restored')
    })
  })

  test('expires the session hint at a sign-out after the access key expires in an open page', async ({
    capture,
    code,
    email,
    page,
  }) => {
    const hinted = async () =>
      Hint.has(await page.evaluate(() => document.cookie))
    // Tempo ID refuses an expiry that passed, so the expiry leaves time for a slow sign-in.
    await page.goto(`${url}?expiry=15s&hint=1`)
    await enter(page, { code, email })

    await test.step('keeps the hint at the expiry of the access key', async () => {
      await expect(page.locator('#history')).toHaveText(
        'pending signedOut signedIn signedOut',
        { timeout: 30_000 },
      )
      expect(await hinted()).toBe(true)
      await capture('expired')
    })

    await test.step('expires the hint at the sign-out', async () => {
      await Playwright.run(page, { name: 'Sign out' })

      await expect.poll(hinted).toBe(false)
      await capture('signed out')
    })
  })

  test('refreshes the tokens, and keeps the access key', async ({
    capture,
    code,
    email,
    page,
  }) => {
    await page.goto(url)
    const before = await enter(page, { code, email })
    const requests = grants(page)

    const refresh =
      await test.step('rotates both tokens with one request', async () => {
        const refresh = await Playwright.run(page, { name: 'Refresh' })

        expect(refresh.state).toBe('fulfilled')
        expect(requests).toEqual(['refresh_token'])
        expect(refresh.value.accessToken).not.toBe(before.accessToken)
        expect(refresh.value.refreshToken).not.toBe(before.refreshToken)
        expect(refresh.value.key).toEqual(before.key)
        await capture('refreshed')
        return refresh
      })

    await test.step('stores the new tokens, which Tempo ID accepts', async () => {
      expect((await Playwright.run(page, { name: 'Session' })).value).toEqual(
        refresh.value,
      )
      expect((await Playwright.run(page, { name: 'User info' })).value).toEqual(
        {
          email,
          status: 200,
        },
      )
      await capture('user info')
    })
  })

  test('rejects a refresh in a browser without a connection at once, and refreshes once the connection returns', async ({
    capture,
    code,
    context,
    email,
    page,
  }) => {
    await page.goto(url)
    await enter(page, { code, email })
    const requests = grants(page)

    await test.step('rejects with server_error and status 0, and sends no request', async () => {
      await context.setOffline(true)
      await Playwright.start(page, { name: 'Refresh' })

      expect(
        await Playwright.outcome(page, { name: 'Refresh', timeout: 2_000 }),
      ).toMatchObject({
        state: 'rejected',
        value: {
          code: 'server_error',
          name: 'Accounts.RequestError',
          status: 0,
        },
      })
      expect(requests).toEqual([])
      await expect(page.locator('#status')).toHaveText('signedIn')
      await capture('offline')
    })

    await test.step('rotates the tokens with one request after the connection returns', async () => {
      await context.setOffline(false)

      expect((await Playwright.run(page, { name: 'Refresh' })).state).toBe(
        'fulfilled',
      )
      expect(requests).toEqual(['refresh_token'])
      await capture('refreshed')
    })
  })

  test('retries a refresh in a browser without a connection while an earlier send of the token has no answer', async ({
    capture,
    code,
    context,
    email,
    errors,
    page,
  }) => {
    await page.goto(url)
    await enter(page, { code, email })

    await test.step('leaves a refresh without an answer, and loses the connection at the resend of the next page', async () => {
      const requests = grants(page)
      // Tempo ID can have rotated the token of a request whose answer never arrives. The first
      // request receives none, and the connection ends during the second one.
      await page.route(
        tokenUrl,
        async (route) => {
          if (requests.length < 2) return
          await context.setOffline(true)
          await route.abort('internetdisconnected')
        },
        { times: 2 },
      )
      await Playwright.start(page, { name: 'Refresh' })
      await expect.poll(() => requests).toEqual(['refresh_token'])
      await page.reload()
      await expect(page.locator('#status')).toHaveText('signedIn')

      // The resend, and its retry in the browser without a connection.
      await expect
        .poll(() => requests)
        .toEqual(['refresh_token', 'refresh_token', 'refresh_token'])
      await capture('offline')
    })

    await test.step('refreshes once the connection returns between two attempts', async () => {
      await context.setOffline(false)
      await Playwright.start(page, { name: 'Refresh' })

      expect(
        (await Playwright.outcome(page, { name: 'Refresh', timeout: 10_000 }))
          .state,
      ).toBe('fulfilled')
      // The browser logs each attempt that failed offline.
      expect(new Set(errors.splice(0))).toEqual(
        new Set(['Failed to load resource: net::ERR_INTERNET_DISCONNECTED']),
      )
      await capture('recovered')
    })
  })

  test('recovers at the next page load the tokens of a refresh that a navigation interrupted, and stays signed in', async ({
    capture,
    code,
    email,
    page,
  }) => {
    await page.goto(passive)
    const before = await enter(page, { code, email })

    await test.step('leaves the page after Tempo ID rotated the tokens, before their answer arrives', async () => {
      const rotated = Promise.withResolvers<void>()
      // The route takes this one request, so the next page's request reaches Tempo ID.
      await page.route(
        tokenUrl,
        async (route) => {
          await route.fetch()
          rotated.resolve()
        },
        { times: 1 },
      )
      await Playwright.start(page, { name: 'Refresh' })
      await rotated.promise
      await capture('interrupted')
    })

    await test.step('saves the rotated tokens with one request, and no control', async () => {
      const requests = grants(page)
      await page.goto(passive)
      await expect(page.locator('#status')).toHaveText('signedIn')

      await expect
        .poll(
          async () =>
            (await Playwright.run(page, { name: 'Session' })).value
              .refreshToken,
        )
        .not.toBe(before.refreshToken)
      expect(requests).toEqual(['refresh_token'])
      await capture('recovered')
    })

    await test.step('refreshes again with the new refresh token', async () => {
      expect((await Playwright.run(page, { name: 'Refresh' })).state).toBe(
        'fulfilled',
      )
      await expect(page.locator('#status')).toHaveText('signedIn')
      await capture('refreshed')
    })
  })

  test('stays signed in at a page load when Tempo ID refuses the resend while the interrupted refresh still runs', async ({
    capture,
    code,
    email,
    errors,
    page,
  }) => {
    await page.goto(passive)
    const before = await enter(page, { code, email })
    const requests = grants(page)

    await test.step('refuses the first resend of the next page', async () => {
      const rotated = Promise.withResolvers<void>()
      // Tempo ID refuses a token until its rotation returns. The first request receives no answer,
      // the second one that refusal, and each later one reaches Tempo ID.
      await page.route(
        tokenUrl,
        async (route) => {
          if (requests.length > 1)
            return route.fulfill({
              json: { error: 'invalid_grant' },
              status: 400,
            })
          await route.fetch()
          rotated.resolve()
        },
        { times: 2 },
      )
      await Playwright.start(page, { name: 'Refresh' })
      await rotated.promise
      await page.goto(passive)
      await expect.poll(() => requests.length).toBeGreaterThan(1)
      await capture('refused')
    })

    await test.step('saves the rotated tokens at the next resend', async () => {
      await expect
        .poll(
          async () =>
            (await Playwright.run(page, { name: 'Session' })).value
              ?.refreshToken ?? null,
        )
        .not.toBe(before.refreshToken)
      await expect(page.locator('#status')).toHaveText('signedIn')
      expect(requests).toEqual([
        'refresh_token',
        'refresh_token',
        'refresh_token',
      ])
      // The browser logs the refused request.
      expect(errors.splice(0)).toEqual([expect.stringContaining('400')])
      await capture('recovered')
    })
  })

  test('ends the session at a refresh whose refresh token Tempo ID revoked', async ({
    capture,
    code,
    email,
    errors,
    page,
  }) => {
    await page.goto(url)
    await enter(page, { code, email })

    await test.step('stays signed in after the revocation at Tempo ID', async () => {
      expect(
        (await Playwright.run(page, { name: 'Revoke the refresh token' }))
          .value,
      ).toBe(true)
      await expect(page.locator('#status')).toHaveText('signedIn')
      await capture('revoked')
    })

    await test.step('signs out at the refresh that Tempo ID refuses', async () => {
      expect(await Playwright.run(page, { name: 'Refresh' })).toMatchObject({
        state: 'rejected',
        value: refused,
      })
      await expect(page.locator('#status')).toHaveText('signedOut')
      expect((await Playwright.run(page, { name: 'Session' })).value).toBeNull()
      // The browser logs the refused request.
      expect(errors.splice(0)).toEqual([expect.stringContaining('400')])
      await capture('signed out')
    })
  })

  test('ends the session at a refresh after the refresh token’s lifetime', async ({
    capture,
    code,
    email,
    errors,
    page,
  }) => {
    await page.goto(`${url}?clientId=${Apps.web.clientIdShortLived}`)
    await enter(page, { code, email })
    const expiry = Date.now() + Apps.web.refreshTokenLifetime * 1000

    await test.step('stays signed in past the lifetime of the refresh token', async () => {
      // No state of the page shows the refresh token's expiry, which only Tempo ID holds.
      await expect
        .poll(() => Date.now() > expiry + 1000, { timeout: 15_000 })
        .toBe(true)
      await expect(page.locator('#status')).toHaveText('signedIn')
      await capture('past the lifetime')
    })

    await test.step('signs out at the refresh that Tempo ID refuses', async () => {
      expect(await Playwright.run(page, { name: 'Refresh' })).toMatchObject({
        state: 'rejected',
        value: refused,
      })
      await expect(page.locator('#status')).toHaveText('signedOut')
      expect(errors.splice(0)).toEqual([expect.stringContaining('400')])
      await capture('signed out')
    })
  })

  test('shows a sign-in and a sign-out of one tab in another', async ({
    capture,
    code,
    context,
    email,
    page,
  }) => {
    const tab = await context.newPage()
    await Promise.all([page.goto(passive), tab.goto(passive)])
    await expect(tab.locator('#status')).toHaveText('signedOut')

    await test.step('signs the second tab in at the first tab’s sign-in', async () => {
      const session = await enter(page, { code, email })

      await expect(tab.locator('#status')).toHaveText('signedIn')
      await expect(tab.locator('#email')).toHaveText(email)
      expect((await Playwright.run(tab, { name: 'Session' })).value).toEqual(
        session,
      )
      await capture('second tab signed in', tab)
    })

    await test.step('signs the first tab out at the second tab’s sign-out', async () => {
      expect((await Playwright.run(tab, { name: 'Sign out' })).state).toBe(
        'fulfilled',
      )

      await expect(page.locator('#status')).toHaveText('signedOut')
      expect((await Playwright.run(page, { name: 'Session' })).value).toBeNull()
      await capture('first tab signed out')
    })
  })

  test('shows a sign-in and a sign-out of one tab in another tab that only follows the status, with no `session.get`', async ({
    capture,
    code,
    context,
    email,
    page,
  }) => {
    const tab = await context.newPage()
    await Promise.all([
      page.goto(passive),
      tab.goto(`${Apps.web.url}/restore/?restore=0`),
    ])
    await expect(page.locator('#status')).toHaveText('signedOut')
    await expect(tab.locator('#status')).toHaveText('pending')

    await test.step('signs the second tab in at the first tab’s sign-in', async () => {
      await enter(page, { code, email })

      await expect(tab.locator('#status')).toHaveText('signedIn')
      await capture('second tab signed in', tab)
    })

    await test.step('signs the second tab out at the first tab’s sign-out', async () => {
      expect((await Playwright.run(page, { name: 'Sign out' })).state).toBe(
        'fulfilled',
      )

      await expect(tab.locator('#status')).toHaveText('signedOut')
      await capture('second tab signed out', tab)
    })
  })

  test('lets one tab delete the default store while another holds a session, and a new tab load', async ({
    capture,
    code,
    context,
    email,
    page,
  }) => {
    await page.goto(passive)
    await enter(page, { code, email })
    const tab = await context.newPage()
    await tab.goto(passive)
    await expect(tab.locator('#status')).toHaveText('signedIn')

    await test.step('deletes the database while the tabs stay open', async () => {
      const outcome = await tab.evaluate(
        () =>
          new Promise<string>((resolve) => {
            const request = indexedDB.deleteDatabase('tempo-id')
            request.onsuccess = () => resolve('deleted')
          }),
      )

      expect.soft(outcome).toBe('deleted')
      await capture('deleted', tab)
    })

    await test.step('shows a new tab signed out, since the store holds no session', async () => {
      const next = await context.newPage()
      await next.goto(passive)

      await expect(next.locator('#status')).toHaveText('signedOut')
      await capture('new tab', next)
    })

    await test.step('saves the next sign-in of an open tab, which a reload restores', async () => {
      await Playwright.run(page, { name: 'Sign out' })
      await expect(page.locator('#status')).toHaveText('signedOut')
      await page.bringToFront()
      await Playwright.start(page, { name: 'Sign in' })
      await Playwright.approve(await Playwright.dialog(page))
      expect((await Playwright.outcome(page, { name: 'Sign in' })).state).toBe(
        'fulfilled',
      )
      await page.reload()

      await expect(page.locator('#status')).toHaveText('signedIn')
      await expect(page.locator('#email')).toHaveText(email)
      await capture('restored')
    })
  })

  test('keeps the default store of every tab while it holds the DPoP key of the `dpop` plugin', async ({
    capture,
    code,
    context,
    email,
    page,
  }) => {
    const tab = await context.newPage()
    await tab.goto(`${passive}&dpop=plugin`)
    await expect(tab.locator('#status')).toHaveText('signedOut')
    await page.bringToFront()
    await page.goto(passive)
    await enter(page, { code, email })

    await test.step('waits for the open tabs', async () => {
      const outcome = await page.evaluate(
        () =>
          new Promise<string>((resolve) => {
            const request = indexedDB.deleteDatabase('tempo-id')
            request.onblocked = () => resolve('blocked')
            request.onsuccess = () => resolve('deleted')
          }),
      )

      expect(outcome).toBe('blocked')
      await capture('blocked')
    })

    await test.step('signs a tab without the plugin out meanwhile', async () => {
      await Playwright.run(page, { name: 'Sign out' })

      await expect(page.locator('#status')).toHaveText('signedOut')
      await capture('signed out')
    })
  })

  for (const [name, key, keep] of [
    [
      'keeps the default store while it holds an owner key of the `local` plugin',
      'tempo-id:local:"app"',
      true,
    ],
    [
      'keeps the default store while it holds the key pair of a guest account',
      'tempo-id:guest:["https://id","app"]',
      true,
    ],
    [
      'lets the default store go once only the session count of a guest account is left',
      'tempo-id:guest:["https://id","app"]:revision',
      false,
    ],
  ] as const)
    test(name, async ({ capture, code, email, page }) => {
      await page.goto(passive)
      await enter(page, { code, email })

      const database = await page.evaluateHandle(async (key) => {
        // The page has no plugin that keeps the entry, so the test writes it.
        const database = await new Promise<IDBDatabase>((resolve, reject) => {
          const request = indexedDB.open('tempo-id')
          request.onerror = () => reject(request.error)
          request.onsuccess = () => resolve(request.result)
        })
        await new Promise<void>((resolve, reject) => {
          const transaction = database.transaction('store', 'readwrite')
          transaction.objectStore('store').put(1, key)
          transaction.oncomplete = () => resolve()
          transaction.onabort = () => reject(transaction.error)
        })
        // The test's own connection stays open, so it reads the page's decision, and the deletion
        // waits whatever the page decides.
        await new Promise<void>((resolve) => {
          indexedDB.deleteDatabase('tempo-id').onblocked = () => resolve()
        })
        return database
      }, key)

      await expect
        .poll(() =>
          database.evaluate(
            (database) =>
              new Promise<unknown>((resolve, reject) => {
                const request = database
                  .transaction('store')
                  .objectStore('store')
                  .get('tempo-id:deletion')
                request.onerror = () => reject(request.error)
                request.onsuccess = () => resolve(request.result)
              }),
          ),
        )
        .toMatchObject({ keep })
      await capture(keep ? 'kept' : 'let go')
    })

  test('ends the browser’s Tempo ID session with `everywhere`, and the session of another app with it', async ({
    capture,
    code,
    context,
    email,
    page,
  }) => {
    // The page that signs out is the app whose refresh tokens are short-lived, so the lifetime of
    // the other app's refresh token never explains its refusal.
    await page.goto(`${url}?clientId=${Apps.web.clientIdShortLived}`)
    await enter(page, { code, email })
    const tab = await context.newPage()
    await tab.goto(url)
    await expect(tab.locator('#status')).toHaveText('signedIn')
    expect((await Playwright.run(tab, { name: 'Refresh' })).state).toBe(
      'fulfilled',
    )

    await test.step('signs out everywhere, which ends the Tempo ID session', async () => {
      expect(
        (await Playwright.run(page, { name: 'Sign out everywhere' })).state,
      ).toBe('fulfilled')
      await expect(page.locator('#status')).toHaveText('signedOut')

      await Playwright.start(page, { name: 'Sign in' })
      await expect(Playwright.form(await Playwright.dialog(page))).toBeVisible()
      await capture('signed out')
    })

    await test.step('refuses the refresh token of the other app', async () => {
      expect(await Playwright.run(tab, { name: 'Refresh' })).toMatchObject({
        state: 'rejected',
        value: refused,
      })
      await expect(tab.locator('#status')).toHaveText('signedOut')
      await capture('other app signed out', tab)
    })
  })

  test('signs out a tab whose store is local at another tab’s sign-out with `everywhere`, and requests no token', async ({
    capture,
    code,
    context,
    email,
    page,
  }) => {
    await page.goto(url)
    await enter(page, { code, email })
    // The second tab keeps its own copy of the session, which the first tab's sign-out cannot empty.
    // A local store authorizes nothing at a mount by default, so the tab asks for it.
    const tab = await context.newPage()
    const sent = grants(tab)
    await tab.goto(`${url}?store=memory&reauthorize=1`)
    await expect(tab.locator('#status')).toHaveText('signedIn')

    await test.step('signs the second tab out at the first tab’s logout', async () => {
      expect(
        (await Playwright.run(page, { name: 'Sign out everywhere' })).state,
      ).toBe('fulfilled')

      await expect(tab.locator('#status')).toHaveText('signedOut')
      await capture('second tab signed out', tab)
    })

    await test.step('refreshes nothing, since the second tab emptied its store', async () => {
      expect((await Playwright.run(tab, { name: 'Refresh' })).value).toBeNull()
      expect(sent).toEqual([])
      await capture('second tab refreshed nothing', tab)
    })
  })

  test('keeps `signedOut` in each tab at a mount during the logout of a sign-out with `everywhere`', async ({
    capture,
    code,
    context,
    email,
    page,
  }) => {
    await page.goto(url)
    await enter(page, { code, email })
    const tab = await context.newPage()
    await tab.goto(url)
    await expect(tab.locator('#status')).toHaveText('signedIn')

    await test.step('signs both tabs out while the logout has no answer', async () => {
      // The logout stays without an answer, as on a slow network, so the Tempo ID session holds.
      await page.route(`${TempoId.url}/v1/auth/logout`, () => undefined)
      await Playwright.start(page, { name: 'Sign out everywhere' })

      await expect(page.locator('#status')).toHaveText('signedOut')
      await expect(tab.locator('#status')).toHaveText('signedOut')
      await capture('signed out')
    })

    await test.step('keeps `signedOut` at a mount of `useSession` in each tab, with no `pending`', async () => {
      for (const target of [page, tab])
        expect(
          await Playwright.run(target, { name: 'Mount a session reader' }),
        ).toMatchObject({ state: 'fulfilled', value: null })

      await expect(page.locator('#history')).toHaveText(
        'pending signedOut signedIn signedOut',
      )
      await expect(tab.locator('#history')).toHaveText(
        'pending signedIn signedOut',
      )
      await capture('reader mounted', tab)
    })
  })

  test('keeps the page signed out at a reload during the logout of a sign-out with `everywhere`', async ({
    capture,
    code,
    email,
    page,
  }) => {
    await page.goto(url)
    await enter(page, { code, email })

    await test.step('signs out everywhere while the logout has no answer', async () => {
      // The logout stays without an answer, as on a slow network, so the Tempo ID session holds.
      await page.route(`${TempoId.url}/v1/auth/logout`, () => undefined)
      await Playwright.start(page, { name: 'Sign out everywhere' })

      await expect(page.locator('#status')).toHaveText('signedOut')
      await capture('signed out')
    })

    await test.step('reloads the page, which authorizes nothing and stays signed out', async () => {
      // The route still holds the logout, so the reload aborts it before Tempo ID ends its session.
      await page.reload()

      await expect(page.locator('#history')).toHaveText('pending signedOut')
      await capture('reloaded')
    })
  })

  test('reads the user from Tempo ID with the session’s access token', async ({
    capture,
    code,
    email,
    page,
  }) => {
    await page.goto(url)
    const session = await enter(page, { code, email })
    const requests = grants(page)

    await test.step('reads the user with the stored access token, and requests no token', async () => {
      expect((await Playwright.run(page, { name: 'User info' })).value).toEqual(
        {
          email,
          status: 200,
        },
      )
      expect((await Playwright.run(page, { name: 'Access token' })).value).toBe(
        session.accessToken,
      )
      expect(requests).toEqual([])
      await capture('user info')
    })
  })

  test('sends a relative request to the base URL of the document, and to no other origin', async ({
    capture,
    code,
    email,
    page,
  }) => {
    await page.goto(url)
    await enter(page, { code, email })
    const requests: string[] = []
    await page.route('**/notes', (route) => {
      requests.push(route.request().url())
      return route.fulfill({ status: 204 })
    })
    /** Sends the request of a page whose `<base>` names `href`. */
    const send = async (href: string) => {
      await page.evaluate((href) => {
        document.querySelector('base')?.remove()
        const base = document.createElement('base')
        base.href = href
        document.head.append(base)
      }, href)
      return await Playwright.run(page, { name: 'Send a relative request' })
    }

    await test.step('resolves the URL against a base URL of the page’s origin', async () => {
      expect((await send('/nested/')).state).toBe('fulfilled')
      expect(requests.splice(0)).toEqual([`${Apps.web.url}/nested/notes`])
      await capture('own origin')
    })

    await test.step('resolves the URL against the page for a base URL of another origin', async () => {
      expect((await send('https://cdn.example.com/assets/')).state).toBe(
        'fulfilled',
      )
      expect(requests.splice(0)).toEqual([new URL('notes', url).href])
      await capture('another origin')
    })

    await test.step('resolves the URL against the page beside an element named `baseURI`', async () => {
      await page.evaluate(() => {
        const image = document.createElement('img')
        image.name = 'baseURI'
        document.body.append(image)
      })

      expect((await send('/nested/')).state).toBe('fulfilled')
      expect(requests).toEqual([new URL('notes', url).href])
      await capture('named element')
    })
  })

  test('binds the tokens to the page’s DPoP key, which a reload keeps', async ({
    capture,
    code,
    email,
    page,
  }) => {
    const proofs: Record<string, boolean[]> = { token: [], userinfo: [] }
    page.on('request', async (request) => {
      const name = new URL(request.url()).pathname.split('/').at(-1)!
      if (!request.url().startsWith(`${TempoId.url}/oauth2/`)) return
      const headers = await request.allHeaders()
      proofs[name]?.push('dpop' in headers)
    })
    await page.goto(`${url}?dpop=1`)
    await enter(page, { code, email })

    await test.step('refreshes after a reload, with a proof of the stored DPoP key', async () => {
      await page.reload()
      await expect(page.locator('#status')).toHaveText('signedIn')
      proofs.token = []

      expect((await Playwright.run(page, { name: 'Refresh' })).state).toBe(
        'fulfilled',
      )
      expect(proofs.token).toEqual([true])
      await capture('refreshed')
    })

    await test.step('sends a proof with the access token', async () => {
      expect((await Playwright.run(page, { name: 'User info' })).value).toEqual(
        {
          email,
          status: 200,
        },
      )
      expect(proofs.userinfo).toEqual([true])
      await capture('user info')
    })
  })

  test('resends an iframe Blob after the API refuses a DPoP token', async ({
    capture,
    code,
    email,
    errors,
    page,
  }) => {
    await page.goto(
      `${Apps.web.url}${Apps.web.paths.custom}?accessKey=false&dpop=1`,
    )
    const session = await Playwright.signIn_custom(page, { code, email })
    expect(session.state).toBe('fulfilled')
    const refreshes = grants(page)
    const uploads: string[] = []
    await page.route(`${Apps.web.url}/notes`, (route) => {
      const request = route.request()
      uploads.push(
        `${request.headers().dpop ? 'DPoP' : 'Bearer'} ${request.method()} ${request.postData()}`,
      )
      if (uploads.length === 1)
        return route.fulfill({
          headers: { 'www-authenticate': 'DPoP error="invalid_token"' },
          status: 401,
        })
      return route.fulfill({ status: 204 })
    })

    await test.step('refreshes once and sends the same bytes again', async () => {
      const result = await Playwright.run(page, {
        name: 'Upload an iframe Blob',
      })

      expect(refreshes).toEqual(['refresh_token'])
      expect(uploads).toEqual(['DPoP POST note', 'DPoP POST note'])
      expect(result.value).toBe(204)
      expect(errors.splice(0)).toEqual([expect.stringContaining('401')])
      await capture('uploaded')
    })
  })

  test('refuses the dialog’s tokens for an app that requires DPoP to an instance with no DPoP key', async ({
    capture,
    code,
    email,
    page,
  }) => {
    const required = `${url}?clientId=${Apps.web.clientIdDpop}`
    const proofs: boolean[] = []
    page.on('request', async (request) => {
      if (request.url() !== tokenUrl) return
      proofs.push('dpop' in (await request.allHeaders()))
    })

    await test.step('rejects the sign-in of an instance with no DPoP key, with no request for tokens', async () => {
      await page.goto(required)
      await Playwright.start(page, { name: 'Sign in' })
      await Playwright.signIn(await Playwright.dialog(page), { code, email })
      const session = await Playwright.outcome(page, { name: 'Sign in' })

      expect(session).toMatchObject({
        state: 'rejected',
        value: { code: 'invalid_request', name: 'Accounts.RequestError' },
      })
      await expect(page.locator('#status')).toHaveText('signedOut')
      expect(proofs).toEqual([])
      await capture('refused')
    })

    await test.step('signs in with a DPoP key, and redeems the code with a proof', async () => {
      await page.goto(`${required}&dpop=1`)
      await Playwright.start(page, { name: 'Sign in' })
      await Playwright.approve(await Playwright.dialog(page))
      const session = await Playwright.outcome(page, { name: 'Sign in' })

      expect(session).toMatchObject({
        state: 'fulfilled',
        value: { email, key: { account: expect.stringMatching(/^0x/) } },
      })
      await expect(page.locator('#status')).toHaveText('signedIn')
      expect(proofs).toEqual([true])
      await capture('signed in')
    })

    await test.step('refreshes with a proof', async () => {
      expect((await Playwright.run(page, { name: 'Refresh' })).state).toBe(
        'fulfilled',
      )
      expect(proofs).toEqual([true, true])
      await capture('refreshed')
    })
  })

  test('reads the Tempo Account of the access key', async ({
    capture,
    code,
    email,
    page,
  }) => {
    await page.goto(url)
    const session = await enter(page, { code, email })

    await test.step('returns the Tempo Account that the access key acts for', async () => {
      const account = await Playwright.run(page, { name: 'Account' })

      expect(account.state).toBe('fulfilled')
      expect(account.value.address).toBe(session.key.account)
      await capture('account')
    })
  })

  test('rotates the refresh token once for two tabs that refresh together', async ({
    capture,
    code,
    context,
    email,
    page,
  }) => {
    const tab = await context.newPage()
    await Promise.all([page.goto(passive), tab.goto(passive)])
    await enter(page, { code, email })
    await expect(tab.locator('#status')).toHaveText('signedIn')

    // The first tab's refresh waits for its answer until the second tab's refresh starts, so the
    // two overlap.
    const requests: string[] = []
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    await context.route(tokenUrl, async (route) => {
      requests.push(
        new URLSearchParams(route.request().postData() ?? '').get(
          'grant_type',
        ) ?? '',
      )
      await held
      await route.continue()
    })

    await test.step('sends one request for the refreshes of both tabs', async () => {
      await Playwright.start(page, { name: 'Refresh' })
      await expect.poll(() => requests).toEqual(['refresh_token'])
      await Playwright.start(tab, { name: 'Refresh' })
      release()

      const [first, second] = await Promise.all([
        Playwright.outcome(page, { name: 'Refresh' }),
        Playwright.outcome(tab, { name: 'Refresh' }),
      ])
      expect(first.state).toBe('fulfilled')
      expect(second).toEqual(first)
      expect(requests).toEqual(['refresh_token'])
      await capture('first tab refreshed')
      await capture('second tab refreshed', tab)
    })
  })

  test('keeps a tab signed out at another tab’s sign-out during its refresh, and revokes the new tokens', async ({
    capture,
    code,
    context,
    email,
    page,
  }) => {
    const tab = await context.newPage()
    await Promise.all([page.goto(passive), tab.goto(passive)])
    await enter(page, { code, email })
    await expect(tab.locator('#status')).toHaveText('signedIn')

    // The second tab's refresh waits for its answer until the first tab signs out, so the sign-out
    // empties the store while the refresh holds the lock.
    const requests = record(tab)
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    await context.route(tokenUrl, async (route) => {
      await held
      await route.continue()
    })

    await test.step('returns no session, and never shows the second tab signed in again', async () => {
      await Playwright.start(tab, { name: 'Refresh' })
      await expect.poll(() => requests).toEqual(['POST /oauth2/token'])
      await Playwright.start(page, { name: 'Sign out' })
      await expect(page.locator('#status')).toHaveText('signedOut')
      release()

      const refreshed = await Playwright.outcome(tab, { name: 'Refresh' })
      expect(refreshed).toEqual({ state: 'fulfilled', value: null })
      await expect(tab.locator('#history')).toHaveText(
        'pending signedOut signedIn signedOut',
      )
      await expect
        .poll(() => requests)
        .toEqual(['POST /oauth2/token', 'POST /oauth2/revoke'])
      await capture('second tab signed out', tab)
    })
  })
})

test.describe('useSession', () => {
  test('shows `pending`, then each status of a sign-in and a sign-out', async ({
    capture,
    code,
    email,
    page,
  }) => {
    await test.step('shows `pending`, then `signedOut`, at the page load', async () => {
      await page.goto(url)

      await expect(page.locator('#history')).toHaveText('pending signedOut')
      await capture('signed out')
    })

    await test.step('shows `signedIn` after the sign-in', async () => {
      await enter(page, { code, email })

      await expect(page.locator('#history')).toHaveText(
        'pending signedOut signedIn',
      )
      await capture('signed in')
    })

    await test.step('shows `signedOut` after the sign-out', async () => {
      await Playwright.run(page, { name: 'Sign out' })

      await expect(page.locator('#history')).toHaveText(
        'pending signedOut signedIn signedOut',
      )
      await capture('history')
    })
  })

  test('shows `signedOut` at a mount whose check of the Tempo ID session receives no response', async ({
    capture,
    page,
  }) => {
    // Tempo ID accepts the check, and never answers it, as over a stalled connection.
    await page.route(`${TempoId.url}/v1/auth/session`, () => {})
    await page.clock.install()
    await page.goto(url)

    await test.step('shows `pending` while the check waits', async () => {
      await expect(page.locator('#history')).toHaveText('pending')
      await capture('pending')
    })

    await test.step('shows `signedOut` once the check times out', async () => {
      await page.clock.runFor(10_000)

      await expect(page.locator('#history')).toHaveText('pending signedOut')
      await capture('signed out')
    })
  })

  test('retries the session check on a mount after HTTP 408', async ({
    capture,
    errors,
    page,
  }) => {
    const checks: string[] = []
    await page.route(`${TempoId.url}/v1/auth/session`, (route) => {
      checks.push(route.request().method())
      const headers = {
        'access-control-allow-credentials': 'true',
        'access-control-allow-origin': Apps.web.url,
      }
      if (checks.length === 1) return route.fulfill({ headers, status: 408 })
      return route.fulfill({ headers, json: { user: null } })
    })
    await page.clock.install()

    await test.step('stays signed out after the timeout', async () => {
      await page.goto(`${url}?preload=0`)

      await expect(page.locator('#history')).toHaveText('pending signedOut')
      expect(errors.splice(0)).toEqual([expect.stringContaining('408')])
      await capture('signed out')
    })

    await test.step('checks once more only when a reader mounts', async () => {
      await page.clock.runFor(30_001)
      expect(checks).toEqual(['GET'])
      await Playwright.run(page, {
        name: 'Mount a reader without a session call',
      })

      await expect(page.locator('#history')).toHaveText(
        'pending signedOut pending signedOut',
      )
      expect(checks).toEqual(['GET', 'GET'])
      await capture('checked again')
    })
  })

  test('stays signed out at a page load after a sign-out of the app alone', async ({
    capture,
    code,
    email,
    page,
  }) => {
    await page.goto(url)

    await test.step('signs in, then signs out of the app alone', async () => {
      await enter(page, { code, email })
      await Playwright.run(page, { name: 'Sign out' })

      await expect(page.locator('#status')).toHaveText('signedOut')
      await capture('signed out')
    })

    await test.step('requests no token at the next page load', async () => {
      const requests = grants(page)
      await page.reload()

      await expect(page.locator('#history')).toHaveText('pending signedOut')
      expect(requests).toEqual([])
      await capture('reloaded')
    })
  })

  test('stays signed out at a page load after a sign-out of the app alone that a handoff state preceded', async ({
    capture,
    code,
    email,
    page,
  }) => {
    await page.goto(url)
    await enter(page, { code, email })

    await test.step('signs out of the app alone over a handoff state', async () => {
      await page.evaluate((cookie) => {
        document.cookie = cookie
      }, handoffCookie)
      await Playwright.run(page, { name: 'Sign out' })

      await expect(page.locator('#status')).toHaveText('signedOut')
      expect(await page.evaluate(() => document.cookie)).not.toContain(
        '__Host-tempo-id-login.',
      )
    })

    await test.step('requests no token at the next page load', async () => {
      const requests = grants(page)
      await page.reload()

      await expect(page.locator('#history')).toHaveText('pending signedOut')
      expect(requests).toEqual([])
      await capture('reloaded')
    })
  })

  test('keeps the saved session at a page load with a handoff state that a Tempo ID without a site never takes, and authorizes nothing', async ({
    capture,
    code,
    context,
    email,
    page,
  }) => {
    await page.goto(url)
    await enter(page, { code, email })
    // Without the Tempo ID session, an authorization would find no session and end the saved one.
    await context.clearCookies({ domain: new URL(TempoId.url).hostname })
    await page.evaluate((cookie) => {
      document.cookie = cookie
    }, handoffCookie)
    const requests = record(page)

    await page.reload()

    await expect(page.locator('#history')).toHaveText('pending signedIn')
    await expect(page.locator('#email')).toHaveText(email)
    expect(requests).toEqual([])
    await capture('kept')
  })

  test('stays signed out at a page load after a sign-out on `Store.memory`, and authorizes nothing', async ({
    capture,
    code,
    email,
    page,
  }) => {
    // A page load empties the store, and the signed-out mark with it, while the browser keeps its
    // Tempo ID session.
    await page.goto(`${url}?store=memory`)

    await test.step('signs in, then signs out of the app alone', async () => {
      await enter(page, { code, email })
      await Playwright.run(page, { name: 'Sign out' })

      await expect(page.locator('#status')).toHaveText('signedOut')
      await capture('signed out')
    })

    await test.step('authorizes nothing at the next page load', async () => {
      const requests = record(page)
      await page.reload()

      await expect(page.locator('#history')).toHaveText('pending signedOut')
      expect(
        requests.filter((request) => request.startsWith('POST /v1/authorize')),
      ).toEqual([])
      await capture('reloaded')
    })
  })

  test('renews the session at a page load on `Store.memory` with `reauthorizeOnMount: true`', async ({
    capture,
    code,
    email,
    page,
  }) => {
    await page.goto(`${url}?store=memory&reauthorize=1`)
    await enter(page, { code, email })

    await test.step('signs in at the next page load with the browser’s Tempo ID session', async () => {
      await page.reload()

      await expect(page.locator('#history')).toHaveText('pending signedIn')
      await expect(page.locator('#email')).toHaveText(email)
      await capture('renewed')
    })
  })

  test('keeps `signedOut` at a mount after another tab’s sign-out of the app alone, and requests no token', async ({
    capture,
    code,
    context,
    email,
    page,
  }) => {
    await page.goto(url)
    await enter(page, { code, email })
    const tab = await context.newPage()
    await tab.goto(url)
    await expect(tab.locator('#status')).toHaveText('signedIn')

    await test.step('signs the first tab out at the second tab’s sign-out', async () => {
      expect((await Playwright.run(tab, { name: 'Sign out' })).state).toBe(
        'fulfilled',
      )

      await expect(page.locator('#status')).toHaveText('signedOut')
      await capture('first tab signed out')
    })

    await test.step('keeps `signedOut` at a mount of `useSession` in the first tab', async () => {
      const requests = grants(page)
      const mount = await Playwright.run(page, {
        name: 'Mount a session reader',
      })

      expect(mount).toMatchObject({ state: 'fulfilled', value: null })
      await expect(page.locator('#history')).toHaveText(
        'pending signedOut signedIn signedOut',
      )
      expect(requests).toEqual([])
      await capture('reader mounted')
    })
  })

  test('signs in at a mount with the browser’s Tempo ID session, with no dialog and no access key', async ({
    capture,
    code,
    email,
    page,
  }) => {
    await page.goto(url)

    const first =
      await test.step('signs in to one app through the dialog', async () => {
        const first = await enter(page, { code, email })
        await capture('first app')
        return first
      })

    await test.step('signs in to another app at its first page load', async () => {
      // The store of each client ID is its own, so the page of another app holds no session.
      await page.goto(`${url}?clientId=${Apps.web.clientIdShortLived}`)

      await expect(page.locator('#history')).toHaveText('pending signedIn')
      await expect(page.locator('#email')).toHaveText(email)
      const second = (await Playwright.run(page, { name: 'Session' })).value
      // Only the passkey signs an access key, and a mount runs no prompt. The session still holds
      // the account that Tempo ID selects for the user.
      expect(second).toMatchObject({
        account: first.key.account,
        email,
        key: null,
      })
      await capture('second app')
    })
  })

  test('authorizes once for two tabs that restore the Tempo ID session together', async ({
    capture,
    code,
    context,
    email,
    page,
  }) => {
    await page.goto(url)
    await enter(page, { code, email })

    await test.step('restores both tabs with one authorization', async () => {
      // The app's store holds no session, as after a cleared site storage, so each tab authorizes
      // the browser's Tempo ID session at its mount.
      await page.evaluate(async () => {
        for (const database of await indexedDB.databases())
          if (database.name) indexedDB.deleteDatabase(database.name)
      })
      await page.goto('about:blank')
      const tab = await context.newPage()
      const requests = [record(page), record(tab)] as const
      await Promise.all([page.goto(url), tab.goto(url)])

      await expect(page.locator('#status')).toHaveText('signedIn')
      await expect(tab.locator('#status')).toHaveText('signedIn')
      const [first, second] = await Promise.all(
        [page, tab].map(
          async (target) =>
            (await Playwright.run(target, { name: 'Session' })).value,
        ),
      )
      // Only the passkey signs an access key, and a mount runs no prompt.
      expect([first.key, second.key]).toEqual([null, null])
      expect(second.accessToken).toBe(first.accessToken)
      expect(
        [...requests[0], ...requests[1]].filter(
          (request) => request === 'POST /v1/authorize',
        ),
      ).toEqual(['POST /v1/authorize'])
      await capture('first tab restored')
      await capture('second tab restored', tab)
    })
  })

  for (const [variant, pageUrl] of [
    ['dialog()', `${url}?`],
    ['the default dialog', `${url}?default=1&`],
  ] as const)
    test(`renews a session whose access key expired at a load with no frame of a sign-in, with ${variant}`, async ({
      capture,
      code,
      email,
      page,
    }) => {
      // Tempo ID refuses an expiry that passed, so the expiry leaves time for a slow sign-in.
      await page.goto(`${pageUrl}expiry=15s`)
      const before = await enter(page, { code, email })

      await test.step('waits for the expiry of the access key', async () => {
        await expect
          .poll(() => Date.now() / 1000 > before.key.expiry, {
            timeout: 30_000,
          })
          .toBe(true)
        await capture('expired')
      })

      await test.step('renews the session at the next page load, with no frame', async () => {
        const requests = record(page)
        await page.goto(pageUrl)
        await expect(page.locator('#history')).toHaveText(
          'pending reauthorizing signedIn',
        )
        // The revocation of the expired session's refresh token runs beside the renewal, in no
        // order, and the page holds no request in flight once the preload's decision ran.
        await expect.poll(() => requests).toContain('POST /oauth2/revoke')
        await page.waitForLoadState('networkidle')
        expect(requests.toSorted()).toEqual([
          'POST /oauth2/revoke',
          'POST /v1/authorize',
        ])
        await capture('renewed')
      })
    })

  for (const [variant, pageUrl] of [
    ['dialog()', `${passive}&`],
    ['the default dialog', `${passive}&default=1&`],
  ] as const)
    test(`loads the frame of a sign-in for a session whose access key expired, with no authorization, with ${variant}`, async ({
      capture,
      code,
      email,
      page,
    }) => {
      await page.goto(`${pageUrl}expiry=15s`)
      const before = await enter(page, { code, email })

      await test.step('waits for the expiry of the access key', async () => {
        await expect
          .poll(() => Date.now() / 1000 > before.key.expiry, {
            timeout: 30_000,
          })
          .toBe(true)
        await capture('expired')
      })

      await test.step('loads the frame at the next page load', async () => {
        // No authorization renews the session, so the next action shows a sign-in.
        const requests = record(page)
        await page.goto(pageUrl)
        await expect.poll(() => requests).toContain('GET /embed')
        await capture('preloaded')
      })
    })

  test('restores a held session whose access key expired without an access key, with no reload, and shows reauthorizing with no pending', async ({
    capture,
    code,
    email,
    page,
  }) => {
    // Tempo ID refuses an expiry that passed, so the expiry leaves time for a slow sign-in.
    await page.goto(`${url}?expiry=15s`)
    const before = await enter(page, { code, email })

    await test.step('shows signedOut at the expiry of the access key', async () => {
      await expect(page.locator('#history')).toHaveText(
        'pending signedOut signedIn signedOut',
        { timeout: 30_000 },
      )
      expect(Date.now() / 1000).toBeGreaterThan(before.key.expiry)
      await capture('expired')
    })

    await test.step('restores the held session without an access key, with reauthorizing and no pending', async () => {
      const renewed = (
        await Playwright.run(page, { name: 'Mount a session reader' })
      ).value

      await expect(page.locator('#history')).toHaveText(
        'pending signedOut signedIn signedOut reauthorizing signedIn',
      )
      // Only the passkey signs an access key, and the restore runs no prompt.
      expect(renewed).toMatchObject({ email, key: null })
      await capture('restored')
    })
  })

  test('restores a session whose access key expired at a mount without an access key, and shows it meanwhile', async ({
    capture,
    code,
    email,
    page,
  }) => {
    // Tempo ID refuses an expiry that passed, so the expiry leaves time for a slow sign-in.
    await page.goto(`${url}?expiry=15s`)
    const before = await enter(page, { code, email })

    await test.step('waits for the expiry of the access key', async () => {
      await expect
        .poll(() => Date.now() / 1000 > before.key.expiry, { timeout: 30_000 })
        .toBe(true)
      await capture('expired')
    })

    await test.step('restores the session without an access key at the next page load', async () => {
      await page.goto(url)

      await expect(page.locator('#history')).toHaveText(
        'pending reauthorizing signedIn',
      )
      const after = (await Playwright.run(page, { name: 'Session' })).value
      // Only the passkey signs an access key, and the restore runs no prompt.
      expect(after).toMatchObject({ email, key: null })
      await capture('restored')
    })
  })

  test('shows `signedOut` at a sign-out during the renewal of an expired session, before Tempo ID answers the authorization', async ({
    capture,
    code,
    email,
    page,
  }) => {
    // Tempo ID refuses an expiry that passed, so the expiry leaves time for a slow sign-in.
    await page.goto(`${url}?expiry=15s`)
    const before = await enter(page, { code, email })
    const answer = Promise.withResolvers<void>()

    await test.step('shows the user while the renewal waits for Tempo ID', async () => {
      await expect
        .poll(() => Date.now() / 1000 > before.key.expiry, { timeout: 30_000 })
        .toBe(true)
      await page.route(`${TempoId.url}/v1/authorize`, async (route) => {
        await answer.promise
        await route.continue()
      })
      await page.goto(url)

      await expect(page.locator('#history')).toHaveText('pending reauthorizing')
      await capture('renewing')
    })

    await test.step('signs out during the wait', async () => {
      await Playwright.run(page, { name: 'Sign out' })

      await expect(page.locator('#history')).toHaveText(
        'pending reauthorizing signedOut',
      )
      await capture('signed out')
    })

    await test.step('stays signed out after the answer', async () => {
      const answered = page.waitForResponse(`${TempoId.url}/v1/authorize`)
      answer.resolve()
      await answered

      await expect(page.locator('#history')).toHaveText(
        'pending reauthorizing signedOut',
      )
      await capture('answered')
    })
  })
})

test.describe('dialog.session', () => {
  for (const [variant, query] of [
    ['dialog()', ''],
    ['the default dialog', 'default=1&'],
  ] as const)
    test(`renews a session whose access key expired at \`dialog.session\`, with no frame of a sign-in, with ${variant}`, async ({
      capture,
      code,
      email,
      page,
    }) => {
      // Tempo ID refuses an expiry that passed, so the expiry leaves time for a slow sign-in.
      await page.goto(`${url}?${query}expiry=15s`)
      const before = await enter(page, { code, email })

      await test.step('waits for the expiry of the access key', async () => {
        await expect
          .poll(() => Date.now() / 1000 > before.key.expiry, {
            timeout: 30_000,
          })
          .toBe(true)
        await capture('expired')
      })

      await test.step('returns the renewed session from `dialog.session` at the next page load, with no frame', async () => {
        const requests = record(page)
        await page.goto(`${Apps.web.url}/restore/?${query}restore=dialog`)

        await expect(page.locator('#session')).toHaveText(email)
        await expect(page.locator('#status')).toHaveText('signedIn')
        // The revocation of the expired session's refresh token runs beside the renewal, in no
        // order, and the page holds no request in flight once the preload's decision ran.
        await expect.poll(() => requests).toContain('POST /oauth2/revoke')
        await page.waitForLoadState('networkidle')
        expect(requests.toSorted()).toEqual([
          'POST /oauth2/revoke',
          'POST /v1/authorize',
        ])
        await capture('renewed')
      })
    })
})

test.describe('a browser that blocks the storage of the app', () => {
  const blocked = test.extend({
    // Chromium reads the site settings of a profile at its launch, so the test launches its own
    // browser. The setting is the one that a user saves with "On-device site data" set to "Don't
    // allow" for the app's origin.
    context: async ({ channel, headless, launchOptions }, use, info) => {
      const folder = await fs.mkdtemp(
        path.join(os.tmpdir(), 'accounts-e2e-blocked-'),
      )
      await fs.mkdir(path.join(folder, 'Default'))
      await fs.writeFile(
        path.join(folder, 'Default', 'Preferences'),
        JSON.stringify({
          profile: {
            content_settings: {
              exceptions: {
                cookies: {
                  [`${Apps.thirdParty.url},*`]: { setting: 2 },
                  [`${Apps.web.url},*`]: { setting: 2 },
                },
              },
            },
          },
        }),
      )
      const context = await chromium.launchPersistentContext(folder, {
        ...launchOptions,
        ...(channel ? { channel } : {}),
        headless,
        // Playwright records only the contexts that it creates, and the proof needs a video.
        recordVideo: { dir: info.outputPath('videos') },
      })
      // The profile opens a blank page of its own, so the videos start at the test's page.
      const pages: Page[] = []
      context.on('page', (page) => pages.push(page))
      await use(context)
      await context.close()
      for (const page of pages) {
        const file = await page.video()?.path()
        if (file)
          await info.attach('video', { contentType: 'video/webm', path: file })
      }
      await fs.rm(folder, { force: true, recursive: true })
    },
  })

  for (const [variant, app] of [
    ['a first-party app', Apps.web],
    ['a third-party app', Apps.thirdParty],
  ] as const)
    blocked(
      `shows the sign-in at load, and holds a session until the page unloads, for ${variant}`,
      async ({ capture, code, email, page }) => {
        await page.goto(`${app.url}${app.paths.dialog}`)

        await test.step('shows the signed-out page in place of a failure', async () => {
          await expect(page.locator('#history')).toHaveText('pending signedOut')
          expect(
            await page.evaluate(() => {
              try {
                return typeof window.sessionStorage
              } catch (error) {
                return (error as Error).name
              }
            }),
          ).toBe('SecurityError')
          await capture('signed-out')
        })

        await test.step('signs in, and sends a transfer', async () => {
          const session = await enter(page, { code, email })
          expect(session).toMatchObject({ email })
          await Chain.fund({ address: session.key.account })
          const sent = await Playwright.send(page, {
            amount: '1',
            to: privateKeyToAddress(generatePrivateKey()),
          })
          expect(sent.state).toBe('fulfilled')
          await capture('signed-in')
        })

        await test.step('shows the sign-in again after a reload', async () => {
          await page.reload()
          await expect(page.locator('#status')).toHaveText('signedOut')
          await capture('reloaded')
        })
      },
    )

  blocked('signs in with a popup', async ({ capture, code, email, page }) => {
    await page.goto(`${Apps.web.url}${Apps.web.paths.popup}`)

    await test.step('shows the signed-out page', async () => {
      await expect(page.locator('#status')).toHaveText('signedOut')
      await capture('signed-out')
    })

    await test.step('signs in on the page of the popup', async () => {
      const window = await Playwright.popup(page, {
        open: () => Playwright.start(page, { name: 'Sign in' }),
      })
      await Playwright.signIn(window, { code, email })

      const session = await Playwright.outcome(page, { name: 'Sign in' })
      expect(session).toMatchObject({ state: 'fulfilled', value: { email } })
      await expect(page.locator('#status')).toHaveText('signedIn')
      await capture('signed-in')
    })
  })

  // The callback page is another window, which reads no item of the sign-in here.
  blocked(
    'signs in with a popup that returns to an isolated page',
    async ({ capture, code, email, page }) => {
      await page.goto(`${Apps.web.url}${Apps.web.paths.isolated}`)

      await test.step('signs in, and closes the popup', async () => {
        const window = await Playwright.popup(page, {
          open: () => Playwright.start(page, { name: 'Sign in' }),
        })
        const closing = window.waitForEvent('close')
        await Playwright.signIn(window, { code, email })
        await closing

        expect(
          await Playwright.outcome(page, { name: 'Sign in' }),
        ).toMatchObject({ state: 'fulfilled', value: { email } })
        await expect(page.locator('#status')).toHaveText('signedIn')
        await capture('signed-in')
      })
    },
  )

  blocked(
    'signs in with a second popup on an isolated page that names no policy',
    async ({ capture, code, email, page }) => {
      await page.goto(`${Apps.web.url}${Apps.web.paths.severed}`)

      await test.step('receives no response of the first popup, and offers a second', async () => {
        const window = await Playwright.popup(page, {
          open: () => Playwright.start(page, { name: 'Sign in' }),
        })
        await Playwright.idle(page)
        const closing = window.waitForEvent('close')
        await Playwright.signIn(window, { code, email })
        await closing

        await expect(Playwright.prompt(page)).toContainText(
          'Continue in a Tempo ID window to finish signing in.',
        )
        await capture('offer')
      })

      await test.step('signs in with the code of the second popup', async () => {
        const window = await Playwright.popup(page, {
          open: () => Playwright.choose(page, { name: 'Continue' }),
        })
        await Playwright.approve(window)

        expect(
          await Playwright.outcome(page, { name: 'Sign in' }),
        ).toMatchObject({ state: 'fulfilled', value: { email } })
        await expect(page.locator('#status')).toHaveText('signedIn')
        await capture('signed-in')
      })
    },
  )

  blocked(
    'renders a callback URL that no sign-in waits for',
    async ({ capture, page }) => {
      await page.goto(
        `${Apps.web.url}${Apps.web.paths.isolated}?code=code&state=unknown`,
      )

      await test.step('shows the signed-out page, and stays open', async () => {
        await expect(page.locator('#status')).toHaveText('signedOut')
        await capture('signed-out')
      })
    },
  )

  // Each page posts the callback on the same channel, and only the opening page answers it.
  blocked(
    'renders a callback URL that two pages load at once',
    async ({ capture, context, page }) => {
      const pages = [page, await context.newPage()]

      await test.step('shows the signed-out page on both', async () => {
        await Promise.all(
          pages.map((page) =>
            page.goto(
              `${Apps.web.url}${Apps.web.paths.isolated}?code=code&state=unknown`,
            ),
          ),
        )
        for (const page of pages)
          await expect(page.locator('#status')).toHaveText('signedOut')
        await capture('signed-out')
      })
    },
  )

  blocked(
    'rejects a redirect before it leaves the page',
    async ({ capture, page }) => {
      const redirect = `${Apps.web.url}${Apps.web.paths.redirect}`
      await page.goto(redirect)

      await test.step('rejects the sign-in, and stays on the page', async () => {
        expect(await Playwright.run(page, { name: 'Sign in' })).toMatchObject({
          state: 'rejected',
          value: { code: 'invalid_request', name: 'Accounts.RequestError' },
        })
        expect(page.url()).toBe(redirect)
        await capture('rejected')
      })
    },
  )

  // A page load would lose the owner key, and the account's funds with it.
  blocked('creates no local account', async ({ capture, page }) => {
    await page.goto(url)

    await test.step('rejects the account before it creates an owner key', async () => {
      expect(
        await Playwright.run(page, { name: 'Create a local account' }),
      ).toMatchObject({
        state: 'rejected',
        value: { name: 'Plugins.local.StoreRequiredError' },
      })
      await capture('rejected')
    })
  })

  // A guest account from before the block stays in IndexedDB, which the page cannot reach.
  blocked('disconnects no guest account', async ({ capture, page }) => {
    await page.goto(url)

    await test.step('rejects the removal of the key pair', async () => {
      expect(
        await Playwright.run(page, { name: 'Disconnect the guest account' }),
      ).toMatchObject({
        state: 'rejected',
        value: { message: expect.stringContaining('denies the page storage') },
      })
      await capture('rejected')
    })
  })
})
