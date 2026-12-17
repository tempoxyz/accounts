/**
 * Tests a sign-in in a popup window of Tempo ID: on the popup pages of the web test app, on the
 * dialog page with `mode: 'popup'`, the ways that the sign-in ends without a session, the browser's
 * popup blocker, and a page whose `Cross-Origin-Opener-Policy` severs the popup's handle to it.
 * @module
 */
import { Json } from 'ox'
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts'
import * as Apps from '../Apps.js'
import * as Chain from '../Chain.js'
import * as Playwright from '../Playwright.js'
import { expect, test } from '../Playwright.js'
import * as TempoId from '../TempoId.js'
import * as Web from '../Web.js'

/** The URL of each page. */
const urls = {
  dialog: `${Apps.web.url}${Apps.web.paths.dialog}`,
  isolated: `${Apps.web.url}${Apps.web.paths.isolated}`,
  popup: `${Apps.web.url}${Apps.web.paths.popup}`,
  severed: `${Apps.web.url}${Apps.web.paths.severed}`,
}

/** The error of a sign-in that the user closed. */
const closed = {
  message: 'The user closed the sign-in.',
  name: 'AbortError',
}

test.describe('popup', () => {
  test('signs in through a popup, and sends OUSD with the access key', async ({
    capture,
    code,
    email,
    page,
  }) => {
    const recipient = privateKeyToAddress(generatePrivateKey())
    await page.goto(urls.popup)

    await test.step('signs in on the Tempo ID page in the popup, which closes', async () => {
      const window = await Playwright.popup(page, {
        open: () => Playwright.start(page, { name: 'Sign in' }),
      })
      await window.waitForURL(`${TempoId.url}/**`)
      await expect(Playwright.prompt(page)).toContainText(
        'Continue in the Tempo ID window.',
      )
      await capture('waiting for the popup')
      const closing = window.waitForEvent('close')
      await Playwright.signIn(window, { code, email })
      await closing

      const session = await Playwright.outcome(page, { name: 'Sign in' })
      expect(session).toMatchObject({ state: 'fulfilled', value: { email } })
      await expect(page.locator('#status')).toHaveText('signedIn')
      await expect(Playwright.prompt(page)).toHaveCount(0)
      await capture('signed in')
    })

    await test.step('sends OUSD with the access key, which the node registers', async () => {
      const account = await page.locator('#account').innerText()
      await Chain.fund({ address: account as `0x${string}` })
      const transfer = await Playwright.send(page, {
        amount: '2.5',
        to: recipient,
      })

      expect(transfer.state).toBe('fulfilled')
      expect(
        await Chain.balance({ address: recipient, token: Chain.ousd }),
      ).toBe(2_500_000n)
      await capture('sent')
    })
  })

  test('signs in through a popup with `mode` on a page that signs in in a frame', async ({
    capture,
    code,
    email,
    page,
  }) => {
    await page.goto(urls.dialog)

    const window =
      await test.step('opens a popup for the one call', async () => {
        const window = await Playwright.popup(page, {
          open: () => Playwright.start(page, { name: 'Sign in in a popup' }),
        })
        await window.waitForURL(`${TempoId.url}/**`)
        await capture('popup', window)
        return window
      })

    await test.step('signs in in the popup', async () => {
      await Playwright.signIn(window, { code, email })

      expect(
        await Playwright.outcome(page, { name: 'Sign in in a popup' }),
      ).toMatchObject({
        state: 'fulfilled',
        value: { email },
      })
      await expect(page.locator('#status')).toHaveText('signedIn')
      await capture('signed in')
    })
  })

  test('fills the email field of the sign-in in a popup with `loginHint`', async ({
    capture,
    code,
    email,
    page,
  }) => {
    await page.goto(Web.url({ loginHint: email, path: Apps.web.paths.dialog }))

    const window = await Playwright.popup(page, {
      open: () => Playwright.start(page, { name: 'Sign in in a popup' }),
    })
    await window.waitForURL(`${TempoId.url}/**`)

    await test.step('fills the email field with the hint', async () => {
      await expect(Playwright.form(window)).toHaveValue(email)
      await capture('filled', window)
    })

    await test.step('signs in with the filled address', async () => {
      // The helper fills the same address, so the step above shows what the page filled.
      await Playwright.signIn(window, { code, email })

      expect(
        await Playwright.outcome(page, { name: 'Sign in in a popup' }),
      ).toMatchObject({ state: 'fulfilled', value: { email } })
      await expect(page.locator('#status')).toHaveText('signedIn')
      await capture('signed in')
    })
  })

  test('signs in through a popup for a request with `resource` on a page that signs in in a frame, and receives a token for the resource', async ({
    capture,
    code,
    email,
    page,
  }) => {
    await page.goto(
      Web.url({ path: Apps.web.paths.dialog, resource: Apps.mcp.resource }),
    )

    await test.step('opens a popup, since the frame reports no support of resources', async () => {
      const window = await Playwright.popup(page, {
        open: () => Playwright.start(page, { name: 'Sign in' }),
      })
      await window.waitForURL(`${TempoId.url}/**`)
      await Playwright.signIn(window, { code, email })

      expect(await Playwright.outcome(page, { name: 'Sign in' })).toMatchObject(
        { state: 'fulfilled', value: { email } },
      )
      await capture('signed in')
    })

    await test.step('holds an access token whose audience is the resource', async () => {
      const proof = await Playwright.run(page, { name: 'Proof' })
      const [, payload] = (
        proof.value as { accessToken: string }
      ).accessToken.split('.')
      const claims = JSON.parse(Buffer.from(payload!, 'base64url').toString())

      expect([claims.aud].flat()).toContain(Apps.mcp.resource)
      expect([claims.aud].flat()).not.toContain(TempoId.url)
    })
  })

  test('rejects when the user closes the blank popup during a pending challenge', async ({
    capture,
    page,
  }) => {
    const name = 'Sign in with a pending challenge'
    await page.goto(`${urls.popup}?default=1`)

    await test.step('closes the popup while the app prepares the message', async () => {
      const window = await Playwright.popup(page, {
        open: () => Playwright.start(page, { name }),
      })
      await expect(page.locator('body')).toHaveAttribute(
        'data-challenge',
        'pending',
      )
      await window.close()

      expect(await Playwright.outcome(page, { name })).toEqual({
        state: 'rejected',
        value: expect.objectContaining(closed),
      })
      await expect(page.locator('body')).toHaveAttribute(
        'data-challenge',
        'aborted',
      )
      await expect(Playwright.prompt(page)).toHaveCount(0)
      await expect(page.locator('#status')).toHaveText('signedOut')
      await capture('challenge aborted')
    })
  })

  test('rejects a sign-in whose popup the user closes, or cancels on the page', async ({
    capture,
    page,
  }) => {
    await page.goto(urls.popup)

    await test.step('rejects once the popup closes', async () => {
      const window = await Playwright.popup(page, {
        open: () => Playwright.start(page, { name: 'Sign in' }),
      })
      await window.waitForURL(`${TempoId.url}/**`)
      await window.close()

      expect(await Playwright.outcome(page, { name: 'Sign in' })).toEqual({
        state: 'rejected',
        value: expect.objectContaining(closed),
      })
      await expect(Playwright.prompt(page)).toHaveCount(0)
      await expect(page.locator('#status')).toHaveText('signedOut')
      await capture('popup closed')
    })

    await test.step('closes the popup at Cancel on the page', async () => {
      const window = await Playwright.popup(page, {
        open: () => Playwright.start(page, { name: 'Sign in' }),
      })
      await window.waitForURL(`${TempoId.url}/**`)
      const closing = window.waitForEvent('close')
      await Playwright.choose(page, { name: 'Cancel' })
      await closing

      expect(await Playwright.outcome(page, { name: 'Sign in' })).toEqual({
        state: 'rejected',
        value: expect.objectContaining(closed),
      })
      await expect(page.locator('#status')).toHaveText('signedOut')
      await capture('cancelled')
    })
  })

  test('rejects a sign-in whose popup the user closes before its page loads, such as offline', async ({
    capture,
    context,
    page,
  }) => {
    await page.goto(urls.popup)
    // Tempo ID's page never loads in the popup, so it reports nothing to the page.
    await context.route(`${TempoId.url}/**`, (route) =>
      route.request().frame().page() === page
        ? route.fallback()
        : route.abort('internetdisconnected'),
    )

    // The page's clock runs past the time that the popup takes to count as open, and past the
    // close's grace for a late callback.
    await page.clock.install()

    const window =
      await test.step('opens the popup, which shows an error page', async () => {
        const window = await Playwright.popup(page, {
          open: () => Playwright.start(page, { name: 'Sign in' }),
        })
        // The popup shows the browser's error page in place of Tempo ID's.
        await expect.poll(() => window.url()).toMatch(/^chrome-error:/)
        await page.clock.runFor(1_000)
        await capture('offline popup', window)
        return window
      })

    await test.step('rejects once the popup closes', async () => {
      await window.close()
      await page.clock.runFor(2_000)

      expect(await Playwright.outcome(page, { name: 'Sign in' })).toEqual({
        state: 'rejected',
        value: expect.objectContaining(closed),
      })
      await expect(Playwright.prompt(page)).toHaveCount(0)
      await expect(page.locator('#status')).toHaveText('signedOut')
      await capture('popup closed')
    })
  })

  test('closes the popup of a sign-in whose signal aborts', async ({
    capture,
    page,
  }) => {
    await page.goto(urls.popup)

    const window =
      await test.step('opens the popup of a sign-in with a signal', async () => {
        const window = await Playwright.popup(page, {
          open: () => Playwright.start(page, { name: 'Sign in with a signal' }),
        })
        await expect(Playwright.form(window)).toBeVisible()
        await capture('popup', window)
        return window
      })

    await test.step('closes the popup and rejects, once the signal aborts', async () => {
      await Promise.all([window.waitForEvent('close'), Playwright.abort(page)])

      expect(
        await Playwright.outcome(page, { name: 'Sign in with a signal' }),
      ).toEqual({
        state: 'rejected',
        value: expect.objectContaining({
          message: 'The page ended the sign-in.',
          name: 'Error',
        }),
      })
      await expect(Playwright.prompt(page)).toHaveCount(0)
      await expect(page.locator('#status')).toHaveText('signedOut')
      await capture('aborted')
    })
  })

  test('rejects a sign-in in a popup that the browser blocks, outside a click', async ({
    capture,
    page,
  }) => {
    const windows: string[] = []
    page.on('popup', (window) => windows.push(window.url()))
    await page.goto(urls.popup)

    await test.step('rejects the sign-in, and opens no window', async () => {
      await Playwright.call(page, { name: 'Sign in' })

      expect(await Playwright.outcome(page, { name: 'Sign in' })).toEqual({
        state: 'rejected',
        value: expect.objectContaining({ name: 'Actions.dialog.BlockedError' }),
      })
      expect(windows).toEqual([])
      await expect(page.locator('#status')).toHaveText('signedOut')
      await capture('blocked')
    })
  })

  test('offers the popup of a sign-in that starts outside a click', async ({
    capture,
    code,
    email,
    page,
  }) => {
    // A pushed request signs in with a popup, which the frame's mode falls back to.
    await page.goto(`${urls.dialog}?par=1`)

    await test.step('offers the popup in a dialog', async () => {
      await Playwright.call(page, { name: 'Sign in' })

      await expect(Playwright.prompt(page)).toContainText(
        'Continue in a Tempo ID window to finish signing in.',
      )
      await capture('offer')
    })

    await test.step('signs in after a click on Continue', async () => {
      const window = await Playwright.popup(page, {
        open: () => Playwright.choose(page, { name: 'Continue' }),
      })
      await Playwright.signIn(window, { code, email })

      expect(await Playwright.outcome(page, { name: 'Sign in' })).toMatchObject(
        {
          state: 'fulfilled',
          value: { email },
        },
      )
      await capture('signed in')
    })
  })

  test('redeems the code on a page that names its `Cross-Origin-Opener-Policy`', async ({
    capture,
    code,
    email,
    page,
  }) => {
    const recipient = privateKeyToAddress(generatePrivateKey())
    const response = await page.goto(urls.isolated)
    expect(response?.headers()['cross-origin-opener-policy']).toBe(
      'same-origin',
    )

    await test.step('signs in with the callback that the popup posts from the page’s own URL', async () => {
      const window = await Playwright.popup(page, {
        open: () => Playwright.start(page, { name: 'Sign in' }),
      })
      const returned = window.waitForRequest(
        (request) =>
          request.isNavigationRequest() &&
          request.url().startsWith(`${urls.isolated}?`),
      )
      await Playwright.signIn(window, { code, email })
      expect(new URL((await returned).url()).searchParams.has('code')).toBe(
        true,
      )

      expect(await Playwright.outcome(page, { name: 'Sign in' })).toMatchObject(
        {
          state: 'fulfilled',
          value: { email },
        },
      )
      await expect(page.locator('#status')).toHaveText('signedIn')
      await capture('signed in')
    })

    await test.step('sends OUSD with the access key', async () => {
      const account = await page.locator('#account').innerText()
      await Chain.fund({ address: account as `0x${string}` })
      const transfer = await Playwright.send(page, {
        amount: '1',
        to: recipient,
      })

      expect(transfer.state).toBe('fulfilled')
      expect(
        await Chain.balance({ address: recipient, token: Chain.ousd }),
      ).toBe(1_000_000n)
      await capture('sent')
    })
  })

  test('signs in again with a code on a page that severs the popup and names no policy', async ({
    capture,
    code,
    email,
    page,
  }) => {
    await page.goto(urls.severed)

    await test.step('receives no response of the first popup, and offers a second', async () => {
      const window = await Playwright.popup(page, {
        open: () => Playwright.start(page, { name: 'Sign in' }),
      })
      // The page's second attempt starts outside the click, as it does once a user took the
      // seconds of a sign-in.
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

      expect(await Playwright.outcome(page, { name: 'Sign in' })).toMatchObject(
        {
          state: 'fulfilled',
          value: { email },
        },
      )
      await expect(page.locator('#status')).toHaveText('signedIn')
      await capture('signed in')
    })
  })

  test('completes the second popup on a severed page after the default dialog reserves the first', async ({
    capture,
    code,
    email,
    page,
  }) => {
    let release!: () => void
    const hold = new Promise<void>((resolve) => (release = resolve))
    await page.route('**/assets/DefaultDialogLoader-*.js', async (route) => {
      await hold
      await route.continue()
    })

    try {
      await page.goto(`${urls.severed}?default=1`)

      await test.step('reserves the first popup before the chunk loads, then offers a second popup', async () => {
        const window = await Playwright.popup(page, {
          open: () => Playwright.start(page, { name: 'Sign in' }),
        })
        expect(window.url()).toBe('about:blank')
        release()
        await window.waitForURL(`${TempoId.url}/**`)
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
        ).toMatchObject({
          state: 'fulfilled',
          value: { email },
        })
        await expect(page.locator('#status')).toHaveText('signedIn')
        await capture('signed in')
      })
    } finally {
      release()
    }
  })

  test('offers a popup for a pushed default-dialog sign-in started outside a click', async ({
    capture,
    code,
    email,
    page,
  }) => {
    let release!: () => void
    const hold = new Promise<void>((resolve) => (release = resolve))
    await page.route('**/assets/DefaultDialogLoader-*.js', async (route) => {
      await hold
      await route.continue()
    })

    try {
      const windows: string[] = []
      page.on('popup', (window) => windows.push(window.url()))
      await page.goto(`${urls.dialog}?default=1&par=1`)

      await test.step('offers the popup in a dialog without throwing BlockedError', async () => {
        await Playwright.call(page, { name: 'Sign in' })
        release()
        // Each of Playwright's own reads of the page holds a gesture. The loaded sign-in would open
        // its popup within it, so the spec waits for the offer with no gesture.
        await Playwright.offered(page)

        // Playwright's own reads hold a gesture, within which the loaded chunk would open the popup.
        expect(await Playwright.offered(page)).toContain(
          'Continue in a Tempo ID window to finish signing in.',
        )
        expect(windows).toEqual([])
        await capture('offer')
      })

      await test.step('signs in after a click on Continue', async () => {
        const window = await Playwright.popup(page, {
          open: () => Playwright.choose(page, { name: 'Continue' }),
        })
        await Playwright.signIn(window, { code, email })

        expect(
          await Playwright.outcome(page, { name: 'Sign in' }),
        ).toMatchObject({
          state: 'fulfilled',
          value: { email },
        })
        await capture('signed in')
      })
    } finally {
      release()
    }
  })

  for (const [form, limit] of [
    ['base units', 2n ** 256n],
    [
      'decimal',
      '115792089237316195423570985008687907853269984665640564039457584007913129.639936',
    ],
  ] as const)
    test(`refuses a ${form} limit above 256 bits without a second popup while the default dialog loads`, async ({
      capture,
      page,
    }) => {
      const query = new URLSearchParams({
        accessKey: Json.stringify({
          limits: [{ limit, token: Chain.ousd }],
        }),
        default: '1',
        reauthorize: '0',
      })
      const popups: string[] = []
      page.on('popup', (popup) => popups.push(popup.url()))
      const { promise, resolve } = Promise.withResolvers<void>()
      await page.route('**/assets/DefaultDialogLoader-*.js', async (route) => {
        await promise
        await route.continue()
      })

      try {
        await page.goto(`${urls.dialog}?${query}`)

        await test.step('keeps the first popup and opens no second popup', async () => {
          await Playwright.popup(page, {
            open: () =>
              Playwright.start(page, {
                name: 'Sign in in a popup without an access key',
              }),
          })
          await Playwright.start(page, { name: 'Sign in in a popup' })
          await Playwright.start(page, { name: 'Sign out' })

          expect(popups).toEqual(['about:blank'])
          expect(
            await Playwright.outcome(page, {
              name: 'Sign in in a popup without an access key',
            }),
          ).toMatchObject({
            state: 'rejected',
            value: { name: 'Accounts.SupersededError' },
          })
          await capture('invalid limit')
        })
      } finally {
        resolve()
      }
    })

  test('honors signal abort, popup close, replacement, and sign-out while the default dialog chunk loads', async ({
    capture,
    code,
    email,
    page,
  }) => {
    let release!: () => void
    const hold = new Promise<void>((resolve) => (release = resolve))
    await page.route('**/assets/DefaultDialogLoader-*.js', async (route) => {
      await hold
      await route.continue()
    })

    try {
      // The access key names its token by address, with a limit in base units. So no later sign-in
      // waits for the chunk's token list before it replaces an earlier one.
      await page.goto(
        Web.url({
          accessKey: {
            expiry: '1d',
            limits: [{ limit: 100_000_000n, token: Chain.ousd }],
          },
          default: '1',
          path: Apps.web.paths.dialog,
        }),
      )

      await test.step('rejects at once when the signal aborts while the chunk is held', async () => {
        await Playwright.start(page, { name: 'Sign in with a signal' })
        await Playwright.abort(page)

        expect(
          await Playwright.outcome(page, { name: 'Sign in with a signal' }),
        ).toEqual({
          state: 'rejected',
          value: expect.objectContaining({
            message: 'The page ended the sign-in.',
            name: 'Error',
          }),
        })
        await capture('aborted before chunk load')
      })

      await test.step('rejects when the user closes the reserved popup while the chunk is held', async () => {
        const window = await Playwright.popup(page, {
          open: () => Playwright.start(page, { name: 'Sign in in a popup' }),
        })
        expect(window.url()).toBe('about:blank')
        await window.close()

        expect(
          await Playwright.outcome(page, { name: 'Sign in in a popup' }),
        ).toEqual({
          state: 'rejected',
          value: expect.objectContaining(closed),
        })
        await capture('popup closed before chunk load')
      })

      await test.step('closes the reserved popup when a later cold sign-in replaces it while the chunk is held', async () => {
        const window = await Playwright.popup(page, {
          open: () => Playwright.start(page, { name: 'Sign in in a popup' }),
        })
        expect(window.url()).toBe('about:blank')
        // The page's default access key names a token by its alias. Such a sign-in replaces an
        // earlier one only once the chunk validates it. So each replacing sign-in from here on
        // requests no access key.
        await Promise.all([
          window.waitForEvent('close'),
          Playwright.start(page, {
            name: 'Sign in with a signal and no access key',
          }),
        ])

        expect(
          await Playwright.outcome(page, { name: 'Sign in in a popup' }),
        ).toEqual({
          state: 'rejected',
          value: expect.objectContaining({
            message: 'A later sign-in replaced this one.',
            name: 'AbortError',
          }),
        })
        await Playwright.abort(page)
        await Playwright.outcome(page, {
          name: 'Sign in with a signal and no access key',
        })
        await capture('replaced before chunk load')
      })

      await test.step('shares the pre-load replacement slot between signIn and signMessage', async () => {
        const signInWindow = await Playwright.popup(page, {
          open: () => Playwright.start(page, { name: 'Sign in in a popup' }),
        })
        expect(signInWindow.url()).toBe('about:blank')
        const [messageWindow] = await Promise.all([
          Playwright.popup(page, {
            open: () =>
              Playwright.start(page, { name: 'Sign a message in a popup' }),
          }),
          signInWindow.waitForEvent('close'),
        ])
        expect(messageWindow.url()).toBe('about:blank')
        expect(
          await Playwright.outcome(page, { name: 'Sign in in a popup' }),
        ).toEqual({
          state: 'rejected',
          value: expect.objectContaining({
            message: 'A later sign-in replaced this one.',
            name: 'AbortError',
          }),
        })
        await Promise.all([
          messageWindow.waitForEvent('close'),
          Playwright.start(page, { name: 'Sign a message' }),
        ])
        expect(
          await Playwright.outcome(page, {
            name: 'Sign a message in a popup',
          }),
        ).toEqual({
          state: 'rejected',
          value: expect.objectContaining({
            message: 'A later sign-in replaced this one.',
            name: 'AbortError',
          }),
        })
        await capture('signMessage replaced before chunk load')
      })

      await test.step('closes the reserved popup and rejects on sign-out while the chunk is held', async () => {
        const window = await Playwright.popup(page, {
          open: () =>
            Playwright.start(page, {
              name: 'Sign in in a popup without an access key',
            }),
        })
        expect(window.url()).toBe('about:blank')
        expect(
          await Playwright.outcome(page, { name: 'Sign a message' }),
        ).toEqual({
          state: 'rejected',
          value: expect.objectContaining({
            message: 'A later sign-in replaced this one.',
            name: 'AbortError',
          }),
        })
        await Playwright.start(page, { name: 'Sign in with signed zero limit' })
        expect(window.isClosed()).toBe(false)
        await Promise.all([
          window.waitForEvent('close'),
          Playwright.start(page, { name: 'Sign out' }),
        ])

        expect(
          await Playwright.outcome(page, {
            name: 'Sign in in a popup without an access key',
          }),
        ).toEqual({
          state: 'rejected',
          value: expect.objectContaining({ name: 'Accounts.SupersededError' }),
        })
        expect(
          await Playwright.outcome(page, {
            name: 'Sign in with signed zero limit',
          }),
        ).toEqual({
          state: 'rejected',
          value: expect.objectContaining({ name: 'Accounts.SupersededError' }),
        })
        await capture('superseded before chunk load')
      })

      await test.step('completes a newer cold sign-in after replacing an earlier cold signMessage', async () => {
        const messageWindow = await Playwright.popup(page, {
          open: () =>
            Playwright.start(page, { name: 'Sign a message in a popup' }),
        })
        expect(messageWindow.url()).toBe('about:blank')
        const [signInWindow] = await Promise.all([
          Playwright.popup(page, {
            open: () =>
              Playwright.start(page, {
                name: 'Sign in in a popup without an access key',
              }),
          }),
          messageWindow.waitForEvent('close'),
        ])
        expect(signInWindow.url()).toBe('about:blank')
        expect(
          await Playwright.outcome(page, {
            name: 'Sign a message in a popup',
          }),
        ).toEqual({
          state: 'rejected',
          value: expect.objectContaining({
            message: 'A later sign-in replaced this one.',
            name: 'AbortError',
          }),
        })
        await Playwright.start(page, { name: 'Sign in with an invalid expiry' })
        await Playwright.start(page, {
          name: 'Sign in with duplicate token alias limits',
        })
        // Only the loaded chunk knows that pathUSD is a listed token, so this sign-in reserves its
        // popup but replaces no earlier sign-in until the chunk refuses it.
        const scopeWindow = await Playwright.popup(page, {
          open: () =>
            Playwright.start(page, {
              name: 'Sign in with a scope on pathUSD without its limit',
            }),
        })
        await Playwright.start(page, {
          name: 'Sign in aborting during funding read',
        })
        expect(
          await Playwright.outcome(page, {
            name: 'Sign in aborting during funding read',
          }),
        ).toEqual({
          state: 'rejected',
          value: expect.objectContaining({
            message: 'Aborted during funding read.',
            name: 'Error',
          }),
        })
        expect(signInWindow.isClosed()).toBe(false)
        release()
        expect(
          await Playwright.outcome(page, {
            name: 'Sign in with an invalid expiry',
          }),
        ).toEqual({
          state: 'rejected',
          value: expect.objectContaining({
            name: 'Accounts.RequestError',
            reason: 'invalid_expiry',
          }),
        })
        expect(
          await Playwright.outcome(page, {
            name: 'Sign in with duplicate token alias limits',
          }),
        ).toEqual({
          state: 'rejected',
          value: expect.objectContaining({
            name: 'Accounts.RequestError',
            reason: 'duplicate_limit',
          }),
        })
        expect(
          await Playwright.outcome(page, {
            name: 'Sign in with a scope on pathUSD without its limit',
          }),
        ).toEqual({
          state: 'rejected',
          value: expect.objectContaining({
            name: 'Accounts.RequestError',
            reason: 'scope_without_limit',
          }),
        })
        await expect.poll(() => scopeWindow.isClosed()).toBe(true)
        expect(signInWindow.isClosed()).toBe(false)
        await signInWindow.waitForURL(`${TempoId.url}/**`)
        const closing = signInWindow.waitForEvent('close')
        await Playwright.signIn(signInWindow, { code, email })
        await closing

        expect(
          await Playwright.outcome(page, {
            name: 'Sign in in a popup without an access key',
          }),
        ).toMatchObject({
          state: 'fulfilled',
          value: { email },
        })
        await capture('newer sign-in completed after replacing signMessage')
      })

      await test.step('preserves inherited sign-in parameters across the loaded handoff', async () => {
        const window = await Playwright.popup(page, {
          open: () =>
            Playwright.start(page, {
              name: 'Sign in with inherited popup and signal',
            }),
        })
        await window.waitForURL(`${TempoId.url}/**`)
        await Promise.all([
          window.waitForEvent('close'),
          Playwright.abort(page),
        ])

        expect(
          await Playwright.outcome(page, {
            name: 'Sign in with inherited popup and signal',
          }),
        ).toEqual({
          state: 'rejected',
          value: expect.objectContaining({
            message: 'The page ended the sign-in.',
            name: 'Error',
          }),
        })
        await capture('inherited popup and signal honored')
      })
    } finally {
      release()
    }
  })
})
