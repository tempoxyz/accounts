/**
 * Tests `handler.authenticate` on the backend test app, whose Worker runs it before each page of
 * `/authenticated/` renders: the redirect of a signed-out navigation to Tempo ID, the return of a
 * browser that holds a Tempo ID session with no Tempo ID page, the silent mode's return of a
 * browser without one, and the new sign-in after a sign-out from the app.
 * @module
 */
import type { Page } from '@playwright/test'
import * as Apps from '../Apps.js'
import * as Playwright from '../Playwright.js'
import { expect, test } from '../Playwright.js'
import * as TempoId from '../TempoId.js'

/** The URL of the page that requires a session. */
const requiredUrl = `${Apps.backend.url}${Apps.backend.paths.authenticated}`

/** The URL of the page that signs in only a browser with a Tempo ID session. */
const silentUrl = `${Apps.backend.url}${Apps.backend.paths.authenticatedSilent}`

/** The names of the app's cookies that a test deletes, so the browser keeps its Tempo ID session. */
const appCookies = ['__Host-tempo-id.checked', '__Host-tempo-id.sid'] as const

/** Returns the URL of each document that `page` commits after the call, in order. */
function documents(page: Page) {
  const urls: string[] = []
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) urls.push(frame.url())
  })
  return urls
}

/**
 * Signs `email` in on Tempo ID's page, from the redirect of the page that requires a session, as
 * the first step of a test.
 */
function enter(page: Page, options: enter.Options) {
  const { capture, code, email } = options
  return test.step('signs in on Tempo ID from the page that requires a session', async () => {
    await page.goto(requiredUrl)
    await page.waitForURL(`${TempoId.url}/**`)
    await Playwright.signIn(page, { code, email })
    await page.waitForURL(requiredUrl)

    await expect(page.locator('#session')).toHaveText(`Signed in as ${email}`)
    await capture('signed in')
  })
}

declare namespace enter {
  type Options = {
    /** Adds a screenshot of the page to the report. */
    capture: (name: string) => Promise<void>
    /** Returns the code that the inbox holds for an address. */
    code: Playwright.Code
    /** The address to sign in. */
    email: string
  }
}

test.describe('authenticate', () => {
  test('redirects a signed-out navigation to Tempo ID before the page renders, and returns to the page signed in', async ({
    capture,
    code,
    email,
    page,
  }) => {
    const urls = documents(page)

    await enter(page, { capture, code, email })

    // The browser commits no document of the app before Tempo ID's sign-in page.
    expect(urls[0]?.startsWith(TempoId.url)).toBe(true)
  })

  test('signs a browser that holds a Tempo ID session in with no Tempo ID page', async ({
    capture,
    code,
    context,
    email,
    page,
  }) => {
    await enter(page, { capture, code, email })

    await test.step('returns signed in, with no Tempo ID page, once the app’s session is gone', async () => {
      for (const name of appCookies) await context.clearCookies({ name })
      const urls = documents(page)

      await page.goto(requiredUrl)

      await expect(page.locator('#session')).toHaveText(`Signed in as ${email}`)
      expect(urls.filter((value) => value.startsWith(TempoId.url))).toEqual([])
      await capture('signed in again with no Tempo ID page')
    })
  })

  test('silent: renders a browser without a Tempo ID session signed out, with no error and no loop, and signs one with a session in', async ({
    capture,
    code,
    context,
    email,
    page,
  }) => {
    await test.step('renders signed out without a Tempo ID session', async () => {
      const urls = documents(page)

      await page.goto(silentUrl)

      await expect(page.locator('#session')).toHaveText('Signed out')
      expect(page.url()).toBe(silentUrl)
      expect(urls.filter((value) => value.startsWith(TempoId.url))).toEqual([])
      await capture('signed out')
    })

    await test.step('stays on the page at a reload, since the browser is checked', async () => {
      const requests: string[] = []
      page.on('request', (request) => requests.push(request.url()))

      await page.reload()

      await expect(page.locator('#session')).toHaveText('Signed out')
      expect(requests.filter((value) => value.startsWith(TempoId.url))).toEqual(
        [],
      )
      await capture('signed out after a reload')
    })

    await enter(page, { capture, code, email })

    await test.step('signs in with no Tempo ID page once the browser holds a Tempo ID session', async () => {
      for (const name of appCookies) await context.clearCookies({ name })
      const urls = documents(page)

      await page.goto(silentUrl)

      await expect(page.locator('#session')).toHaveText(`Signed in as ${email}`)
      expect(urls.filter((value) => value.startsWith(TempoId.url))).toEqual([])
      await capture('signed in silently')
    })
  })

  test('asks Tempo ID for a new sign-in after a sign-out from the app, and renders the silent page signed out', async ({
    capture,
    code,
    email,
    page,
  }) => {
    await enter(page, { capture, code, email })

    await test.step('signs out of the app alone', async () => {
      const status = await page.evaluate(
        async () =>
          (await fetch('/api/auth/logout', { method: 'POST' })).status,
      )

      expect(status).toBe(204)
      await capture('signed out of the app')
    })

    await test.step('renders the silent page signed out, though Tempo ID holds a session', async () => {
      await page.goto(silentUrl)

      await expect(page.locator('#session')).toHaveText('Signed out')
      await capture('silent page signed out after the sign-out')
    })

    await test.step('shows Tempo ID’s sign-in page for the page that requires a session', async () => {
      await page.goto(requiredUrl)
      await page.waitForURL(`${TempoId.url}/**`)
      await capture('sign-in page after the sign-out')
      await Playwright.signIn(page, { code, email })
      await page.waitForURL(requiredUrl)

      await expect(page.locator('#session')).toHaveText(`Signed in as ${email}`)
      await capture('signed in again')
    })
  })
})
