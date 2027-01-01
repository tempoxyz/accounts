/**
 * Tests the dialog page of the web test app: Tempo ID's sign-in in a frame on the app's page, the
 * ways that a sign-in ends without a session, the frame's lifecycle, and the access key that each
 * sign-in requests, which the node registers at its first transfer.
 * @module
 */
import * as TestPlaywright from 'accounts/test/playwright'
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts'
import * as Apps from '../Apps.js'
import * as Chain from '../Chain.js'
import * as Playwright from '../Playwright.js'
import { expect, test } from '../Playwright.js'
import * as TempoId from '../TempoId.js'
import * as Web from '../Web.js'

/** The URL of the dialog page. */
const url = `${Apps.web.url}${Apps.web.paths.dialog}`

/** The error of a sign-in that the user closed. */
const closed = {
  message: 'The user closed the sign-in.',
  name: 'AbortError',
}

test.describe('dialog', () => {
  test('signs in through the dialog, sends OUSD with the access key, and signs out', async ({
    capture,
    code,
    email,
    page,
  }) => {
    const recipient = privateKeyToAddress(generatePrivateKey())
    await page.goto(url)

    await test.step('signs in on the Tempo ID page in the dialog', async () => {
      await Playwright.start(page, { name: 'Sign in' })
      await capture('dialog')
      await Playwright.signIn(await Playwright.dialog(page), { code, email })

      const session = await Playwright.outcome(page, { name: 'Sign in' })
      expect(session.value).toMatchObject({ email })
      await expect(page.locator('#status')).toHaveText('signedIn')
      await expect(page.locator('#email')).toHaveText(email)
      await Playwright.uncovered(page)
      await capture('signed in')
    })

    await test.step('sends OUSD with the access key, which the node registers', async () => {
      const account = await page.locator('#account').innerText()
      await Chain.fund({ address: account as `0x${string}` })
      const transfer = await Playwright.send(page, {
        amount: '1.5',
        to: recipient,
      })

      expect(transfer.value.transactionHash).toMatch(/^0x[0-9a-f]{64}$/)
      expect(
        await Chain.balance({ address: recipient, token: Chain.ousd }),
      ).toBe(1_500_000n)
      await capture('sent')
    })

    await test.step('signs out', async () => {
      expect(await Playwright.run(page, { name: 'Sign out' })).toMatchObject({
        state: 'fulfilled',
      })

      await expect(page.locator('#status')).toHaveText('signedOut')
      await expect(page.locator('#email')).toHaveCount(0)
      expect((await Playwright.run(page, { name: 'Session' })).value).toBeNull()
      await capture('signed out')
    })
  })

  test('rejects a sign-in that the user closes with Escape, or with a click outside the dialog', async ({
    capture,
    page,
  }) => {
    await page.goto(url)

    await test.step('closes the dialog with Escape', async () => {
      await Playwright.start(page, { name: 'Sign in' })
      await Playwright.dialog(page)
      await capture('dialog')
      await page.keyboard.press('Escape')

      expect(await Playwright.outcome(page, { name: 'Sign in' })).toMatchObject(
        {
          state: 'rejected',
          value: closed,
        },
      )
      await Playwright.uncovered(page)
      await capture('closed by Escape')
    })

    await test.step('closes the dialog with a click outside it', async () => {
      await Playwright.start(page, { name: 'Sign in' })
      await Playwright.dialog(page)
      await page.mouse.click(8, 8)

      expect(await Playwright.outcome(page, { name: 'Sign in' })).toMatchObject(
        {
          state: 'rejected',
          value: closed,
        },
      )
      await Playwright.uncovered(page)
      await capture('closed')
    })

    await test.step('holds no session', async () => {
      await expect(page.locator('#status')).toHaveText('signedOut')
      expect((await Playwright.run(page, { name: 'Session' })).value).toBeNull()
      await capture('no session')
    })
  })

  test('rejects a sign-in whose signal aborts, with the reason of the signal', async ({
    capture,
    page,
  }) => {
    await page.goto(url)

    await test.step('opens the dialog of a sign-in with a signal', async () => {
      await Playwright.start(page, { name: 'Sign in with a signal' })
      await Playwright.dialog(page)
      await capture('dialog')
    })

    await test.step('closes the dialog and rejects, once the signal aborts', async () => {
      await Playwright.abort(page)

      expect(
        await Playwright.outcome(page, { name: 'Sign in with a signal' }),
      ).toMatchObject({
        state: 'rejected',
        value: { message: 'The page ended the sign-in.', name: 'Error' },
      })
      await Playwright.uncovered(page)
      await expect(page.locator('#status')).toHaveText('signedOut')
      await capture('aborted')
    })
  })

  test('revokes the refresh token of a code that redeems after the signal aborts the sign-in', async ({
    capture,
    code,
    email,
    page,
    request,
  }) => {
    // A pushed request redeems its code on the page, which then holds the token response.
    await page.goto(`${url}?par=1`)
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const issued = new Promise<{ clientId: string; refreshToken: string }>(
      (resolve) => {
        void page.route(`${TempoId.url}/oauth2/token`, async (route) => {
          const form = new URLSearchParams(route.request().postData() ?? '')
          const response = await route.fetch()
          const body = (await response.json()) as { refresh_token: string }
          resolve({
            clientId: form.get('client_id')!,
            refreshToken: body.refresh_token,
          })
          await held
          await route.fulfill({ json: body, response })
        })
      },
    )

    await test.step('signs in in the popup, and holds the redemption of the code', async () => {
      const window = await Playwright.popup(page, {
        open: () => Playwright.start(page, { name: 'Sign in with a signal' }),
      })
      await Playwright.signIn(window, { code, email })
      await issued
      await capture('redeeming')
    })

    await test.step('rejects at once when the signal aborts during the redemption', async () => {
      await Playwright.abort(page)

      expect(
        await Playwright.outcome(page, { name: 'Sign in with a signal' }),
      ).toMatchObject({
        state: 'rejected',
        value: { message: 'The page ended the sign-in.', name: 'Error' },
      })
      await capture('aborted')
    })

    await test.step('revokes the refresh token of the redemption, and keeps no session', async () => {
      const tokens = await issued
      // The response, not the request, shows that Tempo ID revoked the refresh token.
      const revoked = page.waitForResponse(`${TempoId.url}/oauth2/revoke`)
      release()
      expect((await revoked).ok()).toBe(true)

      const refreshed = await request.post(`${TempoId.url}/oauth2/token`, {
        form: {
          client_id: tokens.clientId,
          grant_type: 'refresh_token',
          refresh_token: tokens.refreshToken,
        },
      })
      expect(refreshed.status()).toBe(400)
      await expect(page.locator('#status')).toHaveText('signedOut')
      await capture('revoked')
    })
  })

  test('revokes the refresh token that the frame posts after the user closes the dialog', async ({
    capture,
    code,
    email,
    page,
    request,
  }) => {
    // The frame redeems the code of a request in the web message mode, and posts the token response.
    await page.addInitScript(() => {
      window.addEventListener('message', (event) => {
        const data = event.data as {
          authorization?: { refresh_token?: unknown }
          type?: unknown
        } | null
        const refreshToken = data?.authorization?.refresh_token
        if (
          data?.type === 'tempo-id:embed.result' &&
          typeof refreshToken === 'string'
        )
          sessionStorage.setItem('tempo-id-test:posted', refreshToken)
      })
    })
    await page.goto(url)
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const verifying = new Promise<void>((resolve) => {
      void page.route(`${TempoId.url}/v1/auth/code/verify`, async (route) => {
        const response = await route.fetch()
        resolve()
        await held
        await route.fulfill({ response })
      })
    })

    await test.step('signs in in the frame, and holds the verification of the code', async () => {
      await Playwright.start(page, { name: 'Sign in' })
      // The test holds the verification's response, which `Playwright.signIn` awaits.
      await TestPlaywright.signIn(await Playwright.dialog(page), {
        code,
        email,
      })
      await verifying
      await capture('verifying')
    })

    await test.step('rejects at once when the user closes the dialog', async () => {
      await page.keyboard.press('Escape')

      expect(await Playwright.outcome(page, { name: 'Sign in' })).toMatchObject(
        {
          state: 'rejected',
          value: closed,
        },
      )
      await capture('closed')
    })

    await test.step('revokes the refresh token that the frame posts, and keeps no session', async () => {
      // The response, not the request, shows that Tempo ID revoked the refresh token.
      const revoked = page.waitForResponse(`${TempoId.url}/oauth2/revoke`)
      release()
      expect((await revoked).ok()).toBe(true)

      const refreshToken = await page.evaluate(() =>
        sessionStorage.getItem('tempo-id-test:posted'),
      )
      const refreshed = await request.post(`${TempoId.url}/oauth2/token`, {
        form: {
          client_id: Apps.web.clientId,
          grant_type: 'refresh_token',
          refresh_token: refreshToken!,
        },
      })
      expect(refreshed.status()).toBe(400)
      await expect(page.locator('#status')).toHaveText('signedOut')
      await capture('revoked')
    })
  })

  test('rejects a refused posted authorization at once, and revokes its refresh token beside the rejection', async ({
    capture,
    code,
    email,
    page,
  }) => {
    await page.goto(url)
    // The frame posts the token response of the code that Tempo ID redeemed, with the request's
    // `state`. Another `state` reads as a forged result, which the page refuses. A new user's
    // passkey account posts the response of its creation.
    await page.route(`${TempoId.url}/v1/auth/code/verify`, async (route) => {
      const response = await route.fetch()
      const body = (await response.json()) as {
        result?: { web_message?: { state?: string } }
      }
      if (body.result?.web_message) body.result.web_message.state = 'forged'
      await route.fulfill({ json: body, response })
    })
    await page.route(
      `${TempoId.url}/v1/account/passkey/verify`,
      async (route) => {
        const response = await route.fetch()
        const body = (await response.json()) as {
          web_message?: { state?: string }
        }
        if (body.web_message) body.web_message.state = 'forged'
        await route.fulfill({ json: body, response })
      },
    )
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let revoke = () => {}
    const revoking = new Promise<void>((resolve) => {
      revoke = resolve
    })
    await page.route(`${TempoId.url}/oauth2/revoke`, async (route) => {
      revoke()
      await held
      await route.continue()
    })

    await test.step('signs in in the frame, whose posted authorization names another state', async () => {
      await Playwright.start(page, { name: 'Sign in' })
      await Playwright.signIn(await Playwright.dialog(page), { code, email })
      await revoking
      await capture('revoking')
    })

    await test.step('rejects while the revocation of the refresh token still runs', async () => {
      expect(await Playwright.outcome(page, { name: 'Sign in' })).toMatchObject(
        {
          state: 'rejected',
          value: { code: 'invalid_request', name: 'Accounts.RequestError' },
        },
      )
      await expect(page.locator('#status')).toHaveText('signedOut')
      await capture('rejected')
    })

    await test.step('revokes the refresh token', async () => {
      const revoked = page.waitForResponse(`${TempoId.url}/oauth2/revoke`)
      release()
      expect((await revoked).ok()).toBe(true)
      await capture('revoked')
    })
  })

  test('preloads on a hidden page unless the app chooses to wait for visibility', async ({
    capture,
    page,
  }) => {
    await page.addInitScript(() => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: 'hidden',
      })
    })
    await page.goto(url)
    await expect(Playwright.frame(page)).toHaveCount(1)
    await capture('default preload')

    // The session can show signedOut before the plugin has made its preload decision.
    // Wait for the one-shot visibility listener itself before inspecting or showing the page.
    const session = await page.context().newCDPSession(page)
    const hidden = async () => {
      await page.goto(`${url}?preload=visible`)
      await expect
        .poll(async () => {
          const { result } = await session.send('Runtime.evaluate', {
            expression:
              'getEventListeners(document).visibilitychange?.some(listener => listener.once) === true',
            includeCommandLineAPI: true,
          })
          return result.value
        })
        .toBe(true)
      await expect(Playwright.frame(page)).toHaveCount(0)
    }
    const show = () =>
      page.evaluate(() => {
        Reflect.deleteProperty(document, 'visibilityState')
        document.dispatchEvent(new Event('visibilitychange'))
      })

    await hidden()
    await show()
    await expect(Playwright.frame(page)).toHaveCount(1)
    await capture('visible preload')

    await test.step('keeps the callback from the call even if the app reuses its options', async () => {
      await hidden()
      await Playwright.start(page, { name: 'Defer the isolated callback' })
      await expect(Playwright.frame(page)).toHaveCount(0)
      await show()
      await expect(Playwright.frame(page)).toHaveAttribute(
        'src',
        /redirect_uri=.*isolated/,
      )
      await capture('original callback')
    })

    await hidden()
    await Playwright.start(page, { name: 'Preload the isolated callback' })
    const frame = Playwright.frame(page)
    const src = (await frame.getAttribute('src')) ?? ''
    expect(new URL(src).searchParams.get('redirect_uri')).toBe(
      new URL('/isolated/', url).href,
    )
    await show()
    await expect(frame).toHaveAttribute('src', src)
    await session.detach()
    await capture('newer preload')
  })

  test('keeps the queued frame unloaded from Continue until the popup closes', async ({
    capture,
    page,
  }) => {
    await page.addInitScript(() => {
      Reflect.deleteProperty(IntersectionObserverEntry.prototype, 'isVisible')
    })
    await page.goto(`${url}?preload=0`)
    await expect(page.locator('#status')).toHaveText('signedOut')
    await Playwright.idle(page)
    // CDP without userGesture starts the implicit popup outside a click.
    const session = await page.context().newCDPSession(page)
    await session.send('Runtime.evaluate', {
      expression: `Array.from(document.querySelectorAll('button')).find(button => button.textContent === 'Sign in').click()`,
    })
    await session.detach()
    await Playwright.offered(page)
    await expect(Playwright.prompt(page)).toContainText(
      'Continue in a Tempo ID window',
    )

    let attached = 0
    page.on('frameattached', (frame) => {
      if (frame.parentFrame() === page.mainFrame()) attached++
    })
    for (const name of [
      'Preload the isolated callback',
      'Preload a relative callback',
    ])
      await page.getByText(name, { exact: true }).dispatchEvent('click')
    expect(
      await Playwright.outcome(page, { name: 'Preload a relative callback' }),
    ).toMatchObject({ state: 'rejected', value: { name: 'TypeError' } })

    await Playwright.popup(page, {
      open: () => Playwright.choose(page, { name: 'Continue' }),
    })
    expect(attached).toBe(0)
    await capture('popup without a frame')

    await Playwright.choose(page, { name: 'Cancel' })
    await expect(Playwright.frame(page)).toHaveAttribute(
      'src',
      /redirect_uri=.*isolated/,
    )
    expect(attached).toBe(1)
    await capture('queued frame')
  })

  test('loads the frame before a sign-in, and signs in without it with `preload: false`', async ({
    capture,
    code,
    email,
    page,
  }) => {
    await test.step('holds a hidden frame of Tempo ID before the click', async () => {
      await page.goto(url)

      await expect(Playwright.frame(page)).toHaveAttribute(
        'src',
        new RegExp(`^${TempoId.url}/embed`),
      )
      await Playwright.uncovered(page)
      await capture('hidden frame')
    })

    await test.step('holds no frame with `preload: false`', async () => {
      await page.goto(`${url}?preload=0`)
      await expect(page.locator('#status')).toHaveText('signedOut')

      await expect(Playwright.frame(page)).toHaveCount(0)
      await capture('no frame')
    })

    await test.step('signs in with a frame that loads at the click', async () => {
      await Playwright.start(page, { name: 'Sign in' })
      await Playwright.signIn(await Playwright.dialog(page), { code, email })

      expect(await Playwright.outcome(page, { name: 'Sign in' })).toMatchObject(
        {
          state: 'fulfilled',
          value: { email },
        },
      )
      await capture('signed in')
    })
  })

  test('signs a message in the frame for an instance with `resource`', async ({
    capture,
    code,
    email,
    page,
  }) => {
    const message = 'Sign in to the web test app'
    await page.goto(
      Web.url({
        instanceResource: Apps.mcp.resource,
        message,
        path: Apps.web.paths.dialog,
      }),
    )
    const key =
      await test.step('signs in through the popup for the resource', async () => {
        const window = await Playwright.popup(page, {
          open: () => Playwright.start(page, { name: 'Sign in' }),
        })
        await window.waitForURL(`${TempoId.url}/**`)
        await Playwright.signIn(window, { code, email })
        const session = await Playwright.outcome(page, { name: 'Sign in' })
        expect(session.state).toBe('fulfilled')
        await capture('signed in')
        return session.value.key as Web.Key
      })
    await expect(page.locator('#status')).toHaveText('signedIn')

    await test.step('signs the message in the frame, since the signature keeps no token', async () => {
      await Playwright.start(page, { name: 'Sign a message' })
      await Playwright.approve(await Playwright.dialog(page))

      expect(
        await Playwright.outcome(page, { name: 'Sign a message' }),
      ).toMatchObject({
        state: 'fulfilled',
        value: { address: key.account, message },
      })
      await capture('signed')
    })
  })

  test('signs in twice in the one frame that the page loads', async ({
    capture,
    code,
    email,
    page,
  }) => {
    const loads: string[] = []
    page.on('request', (request) => {
      if (
        request.isNavigationRequest() &&
        request.url().startsWith(`${TempoId.url}/embed`)
      )
        loads.push(request.url())
    })
    await page.goto(url)
    // The page holds its frame before the sign-in, which shows it.
    await expect(Playwright.frame(page)).toHaveAttribute(
      'src',
      new RegExp(`^${TempoId.url}/embed`),
    )

    await test.step('signs in, and signs out', async () => {
      await Playwright.start(page, { name: 'Sign in' })
      await Playwright.signIn(await Playwright.dialog(page), { code, email })
      const first = await Playwright.outcome(page, { name: 'Sign in' })
      expect(first.value).toMatchObject({ email })
      expect(await Playwright.run(page, { name: 'Sign out' })).toMatchObject({
        state: 'fulfilled',
      })
      await expect(page.locator('#status')).toHaveText('signedOut')
      await capture('signed out')
    })

    await test.step('approves the next sign-in, with no code, for a new access key', async () => {
      const first = await Playwright.outcome(page, { name: 'Sign in' })
      await Playwright.start(page, { name: 'Sign in' })
      const target = await Playwright.dialog(page)
      await capture('approval')
      await Playwright.approve(target)

      await expect(page.locator('#status')).toHaveText('signedIn')
      const second = await Playwright.outcome(page, { name: 'Sign in' })
      expect(second).toMatchObject({ state: 'fulfilled', value: { email } })
      expect(second.value.key.id).not.toBe(first.value.key.id)
      await capture('signed in again')
    })

    expect(loads).toHaveLength(1)
  })

  test('loads one frame for a sign-in that starts while the page restores its session', async ({
    capture,
    code,
    email,
    page,
  }) => {
    const loads: string[] = []
    page.on('request', (request) => {
      if (
        request.isNavigationRequest() &&
        request.url().startsWith(`${TempoId.url}/embed`)
      )
        loads.push(request.url())
    })
    // The restore reads the browser's session at Tempo ID, which waits here until the sign-in shows.
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    await page.route(`${TempoId.url}/v1/auth/session*`, async (route) => {
      await held
      await route.continue()
    })

    await test.step('signs in before the restore settles', async () => {
      await page.goto(url)
      await expect(page.locator('#status')).toHaveText('pending')
      await Playwright.start(page, { name: 'Sign in' })
      const target = await Playwright.dialog(page)
      release()
      await expect(page.locator('#status')).toHaveText('signedOut')
      await Playwright.signIn(target, { code, email })

      expect(await Playwright.outcome(page, { name: 'Sign in' })).toMatchObject(
        { state: 'fulfilled', value: { email } },
      )
      await capture('signed in')
    })

    await test.step('keeps the sign-in’s frame for the next one', async () => {
      expect(await Playwright.run(page, { name: 'Sign out' })).toMatchObject({
        state: 'fulfilled',
      })
      await expect(page.locator('#status')).toHaveText('signedOut')
      await expect(Playwright.frame(page)).toHaveCount(1)
      await capture('signed out')
    })

    expect(loads).toHaveLength(1)
  })

  test('loads no frame at a page load that restores the session after the store’s first read', async ({
    capture,
    code,
    email,
    page,
  }) => {
    await Web.enter_dialog(page, { capture, code, email, fund: false })

    await test.step('signs in to another app at its first page load, with no frame', async () => {
      // The store of the other app holds no session, so its first read finds none, but the page's
      // authorization after that read signs the user in.
      const requests: string[] = []
      page.on('request', (request) => {
        const { origin, pathname } = new URL(request.url())
        if (origin === TempoId.url && !pathname.startsWith('/assets/'))
          requests.push(`${request.method()} ${pathname}`)
      })
      await page.goto(
        `${Apps.web.url}/restore/?clientId=${Apps.web.clientIdShortLived}`,
      )

      await expect(page.locator('#status')).toHaveText('signedIn')
      // A frame that loads after the restore would still count, so the page settles first.
      await page.waitForLoadState('networkidle')
      expect(requests).toEqual(['GET /v1/auth/session', 'POST /v1/authorize'])
      await expect(Playwright.frame(page)).toHaveCount(0)
      await capture('signed in')
    })
  })

  test('closes the default dialog when another tab signs out without a stored session', async ({
    capture,
    context,
    page,
  }) => {
    const other = await context.newPage()
    const target = `${url}?default=1`

    await test.step('opens the dialog with both tabs signed out', async () => {
      await Promise.all([page.goto(target), other.goto(target)])
      await expect(other.locator('#status')).toHaveText('signedOut')
      await Playwright.start(page, { name: 'Sign in' })
      await expect(Playwright.frame(page)).toBeVisible()
      await capture('sign-in pending')
    })

    await test.step('signs out in the other tab and closes the dialog', async () => {
      expect(await Playwright.run(other, { name: 'Sign out' })).toMatchObject({
        state: 'fulfilled',
      })
      await Playwright.uncovered(page)
      expect(await Playwright.outcome(page, { name: 'Sign in' })).toMatchObject(
        {
          state: 'rejected',
          value: { name: 'Accounts.SupersededError' },
        },
      )
      await capture('dialog closed')
    })
  })

  test('closes a pending sign-in when another tab signs out', async ({
    capture,
    code,
    context,
    email,
    page,
  }) => {
    await page.goto(url)

    await test.step('signs in on the Tempo ID page in the dialog', async () => {
      await Playwright.start(page, { name: 'Sign in' })
      await Playwright.signIn(await Playwright.dialog(page), { code, email })

      expect(
        (await Playwright.outcome(page, { name: 'Sign in' })).value,
      ).toMatchObject({ email })
      await expect(page.locator('#status')).toHaveText('signedIn')
      await capture('signed in')
    })

    const other = await context.newPage()
    await test.step('opens a second sign-in, and restores the session in another tab', async () => {
      await Playwright.start(page, { name: 'Sign in' })
      await Playwright.dialog(page)
      await other.goto(url)

      await expect(other.locator('#status')).toHaveText('signedIn')
      await capture('sign-in pending')
    })

    await test.step('signs out in the other tab, which ends the pending sign-in', async () => {
      expect(await Playwright.run(other, { name: 'Sign out' })).toMatchObject({
        state: 'fulfilled',
      })

      expect(await Playwright.outcome(page, { name: 'Sign in' })).toMatchObject(
        {
          state: 'rejected',
          value: {
            message:
              'Another sign-in or a sign-out completed while this sign-in was pending. Sign in again.',
            name: 'Accounts.SupersededError',
          },
        },
      )
      await Playwright.uncovered(page)
      await expect(page.locator('#status')).toHaveText('signedOut')
      await capture('signed out')
    })
  })

  for (const [variant, pageUrl] of [
    ['dialog()', url],
    ['the default dialog', `${url}?default=1`],
  ] as const)
    test(`closes a pending sign-in when another tab signs in, with ${variant}`, async ({
      capture,
      code,
      context,
      email,
      page,
    }) => {
      const other = await context.newPage()
      await Promise.all([page.goto(pageUrl), other.goto(pageUrl)])
      await expect(page.locator('#status')).toHaveText('signedOut')
      // The tokens of the other tab's sign-in serve both tabs, so the page requests or revokes none.
      const requests: string[] = []
      page.on('request', (request) => {
        const { origin, pathname } = new URL(request.url())
        if (origin === TempoId.url && pathname.startsWith('/oauth2/'))
          requests.push(`${request.method()} ${pathname}`)
      })

      await test.step('opens a sign-in, and signs in in another tab', async () => {
        await Playwright.start(page, { name: 'Sign in' })
        await Playwright.dialog(page)
        await Playwright.start(other, { name: 'Sign in' })
        await Playwright.signIn(await Playwright.dialog(other), { code, email })

        expect(
          (await Playwright.outcome(other, { name: 'Sign in' })).value,
        ).toMatchObject({ email })
        await capture('signed in in the other tab', other)
      })

      await test.step('ends the pending sign-in, and shows the other tab’s session', async () => {
        expect(
          await Playwright.outcome(page, { name: 'Sign in' }),
        ).toMatchObject({
          state: 'rejected',
          value: { name: 'Accounts.SupersededError' },
        })
        await Playwright.uncovered(page)
        await expect(page.locator('#status')).toHaveText('signedIn')
        await expect(page.locator('#email')).toHaveText(email)
        expect(requests).toEqual([])
        await capture('signed in')
      })
    })

  test('keeps a pending sign-in open at a refresh of the session', async ({
    capture,
    code,
    email,
    page,
  }) => {
    await Web.enter_dialog(page, { capture, code, email, fund: false })

    await test.step('refreshes the session while the next sign-in waits for the user', async () => {
      await Playwright.start(page, { name: 'Sign in' })
      const target = await Playwright.dialog(page)
      // The open dialog covers the page's controls, so the click is the page's own.
      await page
        .getByRole('button', { exact: true, name: 'Refresh' })
        .dispatchEvent('click')
      expect((await Playwright.outcome(page, { name: 'Refresh' })).state).toBe(
        'fulfilled',
      )
      await Playwright.approve(target)

      expect(await Playwright.outcome(page, { name: 'Sign in' })).toMatchObject(
        { state: 'fulfilled', value: { email } },
      )
      await expect(page.locator('#status')).toHaveText('signedIn')
      await capture('signed in again')
    })
  })

  test('keeps a sign-in that started during a restore open at a refresh of the restored session', async ({
    capture,
    code,
    email,
    page,
  }) => {
    await Web.enter_dialog(page, { capture, code, email, fund: false })
    // The restore reads the browser's session at Tempo ID, which waits here until the sign-in shows.
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    await page.route(`${TempoId.url}/v1/auth/session*`, async (route) => {
      await held
      await route.continue()
    })

    await test.step('opens a sign-in while the page restores the session', async () => {
      // The memory store holds no session at a page load, so the page restores Tempo ID's session.
      const restoring = page.waitForRequest((request) =>
        request.url().startsWith(`${TempoId.url}/v1/auth/session`),
      )
      await page.goto(`${url}?reauthorize=1&store=memory`)
      await restoring
      await Playwright.start(page, { name: 'Sign in' })
      const target = await Playwright.dialog(page)
      release()

      await expect(page.locator('#status')).toHaveText('signedIn')
      await capture('restored')

      // The open dialog covers the page's controls, so the click is the page's own.
      await page
        .getByRole('button', { exact: true, name: 'Refresh' })
        .dispatchEvent('click')
      expect((await Playwright.outcome(page, { name: 'Refresh' })).state).toBe(
        'fulfilled',
      )
      await Playwright.approve(target)

      expect(await Playwright.outcome(page, { name: 'Sign in' })).toMatchObject(
        { state: 'fulfilled', value: { email } },
      )
      await expect(page.locator('#status')).toHaveText('signedIn')
      await capture('signed in again')
    })
  })

  test('keeps a sign-in that started before the store’s first read open at a refresh of the stored session', async ({
    capture,
    code,
    email,
    page,
  }) => {
    await Web.enter_dialog(page, { capture, code, email, fund: false })
    // The page's store answers its first read only after the spec releases it, so the sign-in
    // starts before the page holds the stored session. With `reauthorize=0`, no authorization runs
    // at that load.
    await page.addInitScript((origin) => {
      if (window.location.origin !== origin) return
      let release = () => {}
      const released = new Promise<void>((resolve) => {
        release = resolve
      })
      Object.assign(window, { releaseStore: release })
      const open = indexedDB.open.bind(indexedDB)
      indexedDB.open = (...parameters) => {
        const request = open(...parameters)
        Object.defineProperty(request, 'onsuccess', {
          set(listener: (event: Event) => void) {
            request.addEventListener('success', (event) => {
              void released.then(() => listener.call(request, event))
            })
          },
        })
        return request
      }
    }, Apps.web.url)

    await test.step('opens a sign-in before the store’s first read, and refreshes the session', async () => {
      await page.goto(`${url}?reauthorize=0`)
      await expect(page.locator('#status')).toHaveText('pending')
      await Playwright.start(page, { name: 'Sign in' })
      await page.evaluate(() =>
        (window as unknown as { releaseStore: () => void }).releaseStore(),
      )
      const target = await Playwright.dialog(page)

      await expect(page.locator('#status')).toHaveText('signedIn')
      await capture('loaded')

      // The open dialog covers the page's controls, so the click is the page's own.
      await page
        .getByRole('button', { exact: true, name: 'Refresh' })
        .dispatchEvent('click')
      expect((await Playwright.outcome(page, { name: 'Refresh' })).state).toBe(
        'fulfilled',
      )
      await Playwright.approve(target)

      expect(await Playwright.outcome(page, { name: 'Sign in' })).toMatchObject(
        { state: 'fulfilled', value: { email } },
      )
      await expect(page.locator('#status')).toHaveText('signedIn')
      await capture('signed in again')
    })
  })

  test('shows the dialog as a bottom sheet on a narrow screen', async ({
    capture,
    code,
    email,
    page,
  }) => {
    await page.setViewportSize({ height: 844, width: 390 })
    await page.goto(url)

    const target =
      await test.step('shows the dialog along the bottom of the screen', async () => {
        await Playwright.start(page, { name: 'Sign in' })
        const target = await Playwright.dialog(page)
        const box = await Playwright.prompt(page).boundingBox()

        expect(box).toMatchObject({ width: 390, x: 0 })
        expect(box!.y + box!.height).toBe(844)
        await capture('bottom sheet')
        return target
      })

    await test.step('signs in in the sheet', async () => {
      await Playwright.signIn(target, { code, email })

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

  test('offers a popup when the frame fails to load, and signs in there', async ({
    capture,
    code,
    email,
    errors,
    page,
  }) => {
    await page.route(`${TempoId.url}/embed**`, (route) => route.abort())
    await page.goto(url)

    await test.step('offers a popup in place of the frame', async () => {
      await Playwright.start(page, { name: 'Sign in' })

      await expect(Playwright.prompt(page)).toContainText(
        'Sign in with Tempo in a new window.',
      )
      await capture('offer')
    })

    await test.step('signs in on the Tempo ID page in the popup', async () => {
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
      await expect(page.locator('#status')).toHaveText('signedIn')
      await capture('signed in')
    })

    // The browser logs the load that the test aborted.
    errors.splice(0)
  })

  test('replaces a preloaded frame that failed to load, and signs in in the dialog', async ({
    capture,
    code,
    email,
    errors,
    page,
  }) => {
    // The preload's page fails, as at a 503 of a proxy while the page loads. Later loads pass.
    let loads = 0
    await page.route(`${TempoId.url}/embed**`, (route) =>
      loads++ === 0
        ? route.fulfill({ body: 'Service unavailable', status: 503 })
        : route.fallback(),
    )
    await page.goto(url)

    await test.step('holds no frame once the preload fails', async () => {
      await expect.poll(() => loads).toBe(1)
      await expect(Playwright.frame(page)).toHaveCount(0)
      await capture('failed preload')
    })

    await test.step('loads a new frame at the click, and offers no popup', async () => {
      await Playwright.start(page, { name: 'Sign in' })
      await expect(Playwright.frame(page)).toHaveCount(1)
      await Playwright.signIn(await Playwright.dialog(page), { code, email })

      expect(await Playwright.outcome(page, { name: 'Sign in' })).toMatchObject(
        {
          state: 'fulfilled',
          value: { email },
        },
      )
      expect(loads).toBe(2)
      await capture('signed in')
    })

    // The browser logs the load that the test refused.
    expect(errors.splice(0)).toEqual([Web.consoleErrors[503]])
  })

  test('rejects a sign-in in a browser without a connection at once, and offers no popup', async ({
    capture,
    context,
    errors,
    page,
  }) => {
    await page.goto(url)
    await context.setOffline(true)

    await test.step('rejects with server_error and status 0, and opens no dialog', async () => {
      await Playwright.start(page, { name: 'Sign in' })

      expect(
        await Playwright.outcome(page, { name: 'Sign in', timeout: 2_000 }),
      ).toMatchObject({
        state: 'rejected',
        value: {
          code: 'server_error',
          message:
            'The browser is offline, so the sign-in receives no response. Check the connection, then sign in again.',
          name: 'Accounts.RequestError',
          status: 0,
        },
      })
      await expect(
        page.locator('dialog[data-tempo-id-dialog][open]'),
      ).toHaveCount(0)
      await expect(page.locator('#status')).toHaveText('signedOut')
      await capture('offline')
    })

    await context.setOffline(false)
    // The browser logs the loads that failed offline.
    errors.splice(0)
  })

  test('rejects a sign-in of the default dialog in a browser without a connection, after a reload that restores the session', async ({
    capture,
    code,
    context,
    email,
    errors,
    page,
  }) => {
    await page.goto(Web.url({ default: '1', path: Apps.web.paths.dialog }))

    await test.step('signs in, and restores the session at a reload', async () => {
      await Playwright.start(page, { name: 'Sign in' })
      await Playwright.signIn(await Playwright.dialog(page), { code, email })
      expect(
        (await Playwright.outcome(page, { name: 'Sign in' })).value,
      ).toMatchObject({ email })

      await page.reload()
      await expect(page.locator('#status')).toHaveText('signedIn')
      await capture('restored')
    })

    await test.step('rejects with server_error and status 0, and opens no dialog', async () => {
      await context.setOffline(true)
      await Playwright.start(page, { name: 'Sign in' })

      expect(
        await Playwright.outcome(page, { name: 'Sign in', timeout: 2_000 }),
      ).toMatchObject({
        state: 'rejected',
        value: {
          code: 'server_error',
          message:
            'The browser is offline, so the sign-in receives no response. Check the connection, then sign in again.',
          name: 'Accounts.RequestError',
          status: 0,
        },
      })
      await expect(
        page.locator('dialog[data-tempo-id-dialog][open]'),
      ).toHaveCount(0)
      await expect(page.locator('#status')).toHaveText('signedIn')
      await capture('offline')
    })

    await context.setOffline(false)
    // The browser logs the load of the dialog's code that failed offline.
    errors.splice(0)
  })

  test('rejects a sign-in of the default dialog whose code fails to load in a browser that reports a connection, and signs in at the next click', async ({
    capture,
    code,
    email,
    errors,
    page,
  }) => {
    const chunk = /\/DefaultDialogLoader(?:-[^/]+)?\.js(?:$|\?)/
    await page.route(chunk, (route) => route.abort('connectionreset'))
    await page.goto(Web.url({ default: '1', path: Apps.web.paths.dialog }))

    await test.step('rejects with server_error and status 0, and opens no dialog', async () => {
      expect(await page.evaluate(() => navigator.onLine)).toBe(true)
      await Playwright.start(page, { name: 'Sign in' })

      expect(await Playwright.outcome(page, { name: 'Sign in' })).toMatchObject(
        {
          state: 'rejected',
          value: {
            code: 'server_error',
            message:
              'The code of the sign-in did not load. Check the connection, then load the app again.',
            name: 'Accounts.RequestError',
            status: 0,
          },
        },
      )
      await expect(
        page.locator('dialog[data-tempo-id-dialog][open]'),
      ).toHaveCount(0)
      await capture('code failed to load')
    })

    await test.step('signs in once the code loads', async () => {
      await page.unroute(chunk)
      await Playwright.start(page, { name: 'Sign in' })
      await Playwright.signIn(await Playwright.dialog(page), { code, email })

      expect(
        (await Playwright.outcome(page, { name: 'Sign in' })).value,
      ).toMatchObject({ email })
      await capture('signed in')
    })

    // The browser logs each load of the dialog's code that failed.
    errors.splice(0)
  })

  test('loads no default dialog chunk while mount reauthorization restores a session, and preloads after sign-out', async ({
    capture,
    code,
    email,
    page,
  }) => {
    await page.goto(Web.url({ default: '1', path: Apps.web.paths.dialog }))

    await test.step('signs in on the default dialog', async () => {
      await Playwright.start(page, { name: 'Sign in' })
      await Playwright.signIn(await Playwright.dialog(page), { code, email })
      expect(
        (await Playwright.outcome(page, { name: 'Sign in' })).value,
      ).toMatchObject({ email })
      await capture('signed in')
    })

    const chunks: string[] = []
    page.on('request', (request) => {
      if (/\/DefaultDialogLoader(?:-[^/]+)?\.js(?:$|\?)/.test(request.url()))
        chunks.push(request.url())
    })

    await test.step('restores the session at mount on an empty memory store without loading the default dialog chunk', async () => {
      await page.goto(`${url}?default=1&reauthorize=1&store=memory`)
      await expect(page.locator('#status')).toHaveText('signedIn')
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            if (typeof requestIdleCallback === 'function')
              requestIdleCallback(() => resolve(), { timeout: 1_500 })
            else setTimeout(resolve, 0)
          }),
      )
      expect(chunks).toEqual([])
      await expect(Playwright.frame(page)).toHaveCount(0)
      await capture('restored without default dialog')
    })

    await test.step('loads the default dialog and preloads the frame after sign-out', async () => {
      await Playwright.start(page, { name: 'Sign out' })
      await expect(page.locator('#status')).toHaveText('signedOut')
      await expect(Playwright.frame(page)).toHaveCount(1)
      expect(chunks).toHaveLength(1)
      await capture('preloaded after sign-out')
    })
  })

  test('pushes the request of a sign-in with `par`, and signs in in a popup', async ({
    capture,
    code,
    email,
    page,
  }) => {
    const pushed: string[] = []
    page.on('request', (request) => {
      if (request.url() === `${TempoId.url}/oauth2/par`)
        pushed.push(request.method())
    })
    await page.goto(`${url}?par=1`)

    await test.step('loads no frame before the sign-in', async () => {
      await expect(page.locator('#status')).toHaveText('signedOut')
      await expect(Playwright.frame(page)).toHaveCount(0)
      await capture('no frame')
    })

    const window =
      await test.step('opens a popup with the pushed request', async () => {
        const window = await Playwright.popup(page, {
          open: () => Playwright.start(page, { name: 'Sign in' }),
        })
        await window.waitForURL(/request_uri=/)
        await capture('popup', window)
        return window
      })

    await test.step('signs in in the popup, after one push', async () => {
      await Playwright.signIn(window, { code, email })

      expect(await Playwright.outcome(page, { name: 'Sign in' })).toMatchObject(
        {
          state: 'fulfilled',
          value: { email },
        },
      )
      expect(pushed).toEqual(['POST'])
      await capture('signed in')
    })
  })

  test('signs in without an access key, then adds one with a second sign-in', async ({
    capture,
    code,
    email,
    page,
  }) => {
    const recipient = privateKeyToAddress(generatePrivateKey())
    await page.goto(url)

    await test.step('holds a session without an access key', async () => {
      await Playwright.start(page, { name: 'Sign in without an access key' })
      await Playwright.signIn(await Playwright.dialog(page), { code, email })

      expect(
        await Playwright.outcome(page, {
          name: 'Sign in without an access key',
        }),
      ).toMatchObject({ state: 'fulfilled', value: { email, key: null } })
      await expect(page.locator('#status')).toHaveText('signedIn')
      await expect(page.locator('#account')).toHaveCount(0)
      await capture('without an access key')
    })

    await test.step('holds an access key after a sign-in that requests one', async () => {
      await Playwright.start(page, { name: 'Sign in' })
      await Playwright.approve(await Playwright.dialog(page))

      await expect(page.locator('#account')).toBeVisible()
      const session = await Playwright.outcome(page, { name: 'Sign in' })
      expect(session.value.key.id).toMatch(/^0x[0-9a-f]{40}$/i)
      await capture('with an access key')
    })

    await test.step('sends OUSD with the access key', async () => {
      const account = await page.locator('#account').innerText()
      await Chain.fund({ address: account as `0x${string}` })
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

  test('requests the access key of the call in place of the instance’s', async ({
    capture,
    code,
    email,
    page,
  }) => {
    const recipient = privateKeyToAddress(generatePrivateKey())
    await page.goto(url)

    const key =
      await test.step('signs in with the limit of the call', async () => {
        await Playwright.start(page, { name: 'Sign in with a limit of 5' })
        await Playwright.signIn(await Playwright.dialog(page), { code, email })

        const session = await Playwright.outcome(page, {
          name: 'Sign in with a limit of 5',
        })
        expect(session.state).toBe('fulfilled')
        await capture('signed in')
        return session.value.key
      })

    await test.step('sends 1 OUSD, and the node holds the rest of the limit of 5', async () => {
      await Chain.fund({ address: key.account })
      const transfer = await Playwright.send(page, {
        amount: '1',
        to: recipient,
      })

      expect(transfer.state).toBe('fulfilled')
      // The fee of the transfer spends the limit too, so less than 4 OUSD remains of the 5.
      const remaining = await Chain.remaining({
        accessKey: key.id,
        address: key.account,
        token: Chain.ousd,
      })
      expect(remaining).toBeLessThan(4_000_000n)
      expect(remaining).toBeGreaterThan(3_900_000n)
      await capture('sent')
    })
  })

  test('shows the dialog while the store still writes, and signs in once it wrote', async ({
    capture,
    code,
    email,
    page,
  }) => {
    await page.goto(`${url}?default=1`)
    await expect(Playwright.frame(page)).toHaveCount(1)

    await test.step('shows the dialog while another transaction holds the store', async () => {
      // An open transaction of the page's origin, such as another tab's, holds back each later write.
      await page.evaluate(
        () =>
          new Promise<void>((resolve, reject) => {
            const opened = indexedDB.open('tempo-id')
            opened.onerror = () => reject(opened.error)
            opened.onsuccess = () => {
              let held = true
              window.addEventListener('test-app-web:release', () => {
                held = false
              })
              const store = opened.result
                .transaction('store', 'readwrite')
                .objectStore('store')
              const hold = () => {
                if (!held) return
                store.get('held').onsuccess = hold
              }
              store.get('held').onsuccess = () => {
                hold()
                resolve()
              }
            }
          }),
      )
      await Playwright.start(page, { name: 'Sign in' })
      await expect(
        page.locator('dialog[data-tempo-id-dialog][open]'),
      ).toBeVisible()
      await capture('dialog')
    })

    await test.step('signs in once the transaction ends', async () => {
      await page.evaluate(() =>
        window.dispatchEvent(new Event('test-app-web:release')),
      )
      await Playwright.signIn(await Playwright.dialog(page), { code, email })

      expect(await Playwright.outcome(page, { name: 'Sign in' })).toMatchObject(
        { state: 'fulfilled', value: { email } },
      )
      await capture('signed in')
    })
  })

  test('shows the dialog at the first click with no wait for a script of the app', async ({
    capture,
    code,
    email,
    page,
  }) => {
    // The page loads the dialog's code and its frame before the click, once it found no session.
    await page.goto(`${url}?default=1&store=memory`)
    await expect(Playwright.frame(page)).toHaveCount(1)
    await page.waitForLoadState('networkidle')

    const held = Promise.withResolvers<void>()
    await page.route(`${Apps.web.url}/assets/**`, async (route) => {
      await held.promise
      await route.continue()
    })

    await test.step('shows the dialog while each later script of the app waits', async () => {
      await Playwright.start(page, { name: 'Sign in' })

      await expect(
        page.locator('dialog[data-tempo-id-dialog][open]'),
      ).toBeVisible()
      await capture('dialog')
    })

    await test.step('signs in once the scripts load', async () => {
      held.resolve()
      await Playwright.signIn(await Playwright.dialog(page), { code, email })

      expect(await Playwright.outcome(page, { name: 'Sign in' })).toMatchObject(
        { state: 'fulfilled', value: { email } },
      )
      await capture('signed in')
    })
  })

  test('deletes the item of a sign-in whose page closed, once the item expired', async ({
    capture,
    page,
  }) => {
    /** Runs `fn` on the store's items of dialogs, and returns the count of items before it. */
    const items = (age: boolean) =>
      page.evaluate(
        (age) =>
          new Promise<number>((resolve, reject) => {
            const opened = indexedDB.open('tempo-id')
            opened.onerror = () => reject(opened.error)
            opened.onsuccess = () => {
              const transaction = opened.result.transaction(
                'store',
                'readwrite',
              )
              const store = transaction.objectStore('store')
              const range = IDBKeyRange.bound(
                'tempo-id:dialog:',
                'tempo-id:dialog:\uffff',
              )
              const keys = store.getAllKeys(range)
              keys.onsuccess = () => {
                if (age) for (const key of keys.result) store.put(1, key)
              }
              transaction.oncomplete = () => {
                opened.result.close()
                resolve(keys.result.length)
              }
              transaction.onabort = () => reject(transaction.error)
            }
          }),
        age,
      )

    await page.goto(`${url}?default=1`)

    await test.step('leaves the item of each sign-in that a page load ends', async () => {
      for (let count = 0; count < 2; count++) {
        await Playwright.start(page, { name: 'Sign in' })
        await Playwright.dialog(page)
        await capture(`sign-in ${count + 1}`)
        await page.reload()
      }
      // The page writes an expiry of the past, as a day after the page load.
      expect(await items(true)).toBe(2)
      await capture('reloaded')
    })

    await test.step('holds only its own item at the next sign-in', async () => {
      await Playwright.start(page, { name: 'Sign in' })
      await Playwright.dialog(page)
      expect(await items(false)).toBe(1)
      await capture('next sign-in')
    })

    await test.step('holds no item once the sign-in ends', async () => {
      await page.keyboard.press('Escape')
      expect(await Playwright.outcome(page, { name: 'Sign in' })).toMatchObject(
        { state: 'rejected', value: closed },
      )
      await expect.poll(() => items(false)).toBe(0)
      await capture('closed')
    })
  })

  test('rejects an access key without limits before the dialog or a popup shows, and sends no request', async ({
    capture,
    context,
    page,
  }) => {
    const popups: string[] = []
    context.on('page', (popup) => popups.push(popup.url()))
    const requests: string[] = []
    context.on('request', (request) => {
      const { pathname } = new URL(request.url())
      if (['/i/embed/request', '/oauth2/authorize'].includes(pathname))
        requests.push(pathname)
    })
    await page.goto(
      Web.url({
        accessKey: { expiry: '1d' },
        default: '1',
        path: Apps.web.paths.dialog,
      }),
    )

    for (const name of ['Sign in', 'Sign in in a popup'])
      await test.step(`rejects "${name}" with the reason`, async () => {
        expect(await Playwright.run(page, { name })).toMatchObject({
          state: 'rejected',
          value: {
            code: 'invalid_authorization_details',
            name: 'Accounts.RequestError',
            reason: 'missing_permissions',
            status: 0,
          },
        })
        await Playwright.uncovered(page)
        await capture(name)
      })

    expect({ popups, requests }).toEqual({ popups: [], requests: [] })
  })

  test('centers the dialog on a page whose CSS reset removes every margin', async ({
    capture,
    page,
  }) => {
    await page.goto(url)
    // A reset of this shape, such as Tailwind's preflight, overrides the browser's margin of a modal dialog.
    await page.addStyleTag({
      content: '@layer reset { *, ::backdrop { margin: 0; } }',
    })

    await test.step('opens the dialog as a 400-pixel card in the middle of the viewport', async () => {
      await Playwright.start(page, { name: 'Sign in' })
      await Playwright.dialog(page)

      const box = await page
        .locator('dialog[data-tempo-id-dialog][open]:not([data-closing])')
        .boundingBox()
      const viewport = page.viewportSize()
      expect(box).not.toBeNull()
      expect(viewport).not.toBeNull()
      if (!box || !viewport) return
      expect(box.width).toBe(400)
      expect(Math.round(box.x * 2 + box.width)).toBe(viewport.width)
      expect(Math.round(box.y * 2 + box.height)).toBe(viewport.height)
      await capture('centered')
    })
  })
})
