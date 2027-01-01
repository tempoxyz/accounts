/**
 * Tests the wagmi page of the web test app: a wagmi app whose wallet is Tempo ID. The cases cover
 * the `tempoId` connector, which signs in through the dialog at wagmi's `connect`, the reads of the
 * chain before the deposit page of an unfunded transfer, a transfer with the hook of `wagmi/tempo`, a batch of transfers above the limit, a message that the access key signs, the connection after a reload, the
 * disconnection, also while the dialog of a higher limit shows, a renewal without a response, a dialog that the user closes, a switch to a second chain of the config, and the
 * config of the `wagmi` plugin over the app's own instance, also its stored connection after a reload.
 * @module
 */
import type { Page } from '@playwright/test'
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts'
import * as Apps from '../Apps.js'
import * as Chain from '../Chain.js'
import * as Playwright from '../Playwright.js'
import { expect, test } from '../Playwright.js'
import * as TempoId from '../TempoId.js'
import * as Verify from '../Verify.js'
import * as Web from '../Web.js'

/** The message that the page's "Sign a message" control signs. */
const message = 'Sign in to the wagmi page'

/** The message of the error of a revocation without an answer, which the wagmi example shows. */
const unanswered =
  'The revocation received no response. Check the connection, and sign out again.'

/**
 * Connects wagmi on the wagmi page with a sign-in of `email` through the dialog, and funds the
 * Tempo Account, as the first step of a test. Returns the Tempo Account that wagmi shows.
 */
function connect(page: Page, options: connect.Options) {
  const {
    capture,
    code,
    email,
    expiry,
    fund = true,
    plugin = false,
    second = false,
  } = options
  return test.step('connects wagmi with a sign-in through the dialog', async () => {
    await page.goto(
      Web.url({
        ...(expiry ? { expiry } : {}),
        message,
        path: Apps.web.paths.wagmi,
        ...(plugin ? { plugin: '1' } : {}),
        ...(second ? { second: '1' } : {}),
      }),
    )
    await expect(status(page)).toHaveText('disconnected')
    await Playwright.start(page, { name: 'Connect' })
    await Playwright.signIn(await Playwright.dialog(page), { code, email })
    const connected = await Playwright.outcome(page, { name: 'Connect' })

    expect(connected).toEqual({
      state: 'fulfilled',
      value: {
        accounts: [expect.stringMatching(/^0x[0-9a-fA-F]{40}$/)],
        chainId: Chain.chain.id,
      },
    })
    const account: `0x${string}` = connected.value.accounts[0]
    await expect(status(page)).toHaveText('connected')
    await expect(page.locator('#account')).toHaveText(account)
    if (fund) await Chain.fund({ address: account })

    await capture('connected')
    return account
  })
}

declare namespace connect {
  type Options = {
    /** Adds a screenshot of the page to the report. */
    capture: (name: string) => Promise<void>
    /** Returns the code that the inbox holds for an address. */
    code: Playwright.Code
    /** The address to sign in. */
    email: string
    /** The expiry of the access key, such as `15s`. Defaults to a day. */
    expiry?: string | undefined
    /** Whether the node funds the Tempo Account. Defaults to `true`. */
    fund?: boolean | undefined
    /** Whether the page's config is the `wagmi` plugin's. Defaults to the connector's. */
    plugin?: boolean | undefined
    /** Whether the config also holds the second node's chain. Defaults to `false`. */
    second?: boolean | undefined
  }
}

/** Returns the element that shows the status of wagmi's connection on `page`. */
function status(page: Page) {
  return page.locator('#status')
}

test.describe('wagmi', () => {
  test.describe('connector', () => {
    test('shows the deposit page for an unfunded transfer after one read of each of the fee token, the token, and the balance', async ({
      capture,
      code,
      email,
      page,
    }) => {
      await connect(page, { capture, code, email, fund: false })

      await test.step('reads the chain three times before the deposit page of a transfer of an unfunded account', async () => {
        // The node's requests before the load of the deposit page, which the retry's reads precede.
        const methods: string[] = []
        let shown = false
        page.on('request', (request) => {
          if (request.isNavigationRequest()) {
            if (new URL(request.url()).pathname === '/embed/deposit')
              shown = true
            return
          }
          if (shown || !request.url().startsWith(Chain.rpcUrl)) return
          const body = request.postDataJSON() as
            | { method?: string }
            | { method?: string }[]
            | undefined
          for (const entry of [body ?? []].flat())
            if (entry.method) methods.push(entry.method)
        })
        await Playwright.submit(page, {
          amount: '1',
          to: privateKeyToAddress(generatePrivateKey()),
        })
        await Playwright.deposit(await Playwright.dialog(page))

        // The fee manager's fee token of the account, the token's currency, and the balance.
        expect(methods.sort()).toEqual([
          'eth_call',
          'eth_call',
          'eth_call',
          'eth_fillTransaction',
        ])
        await capture('deposit page')
      })
    })

    test('connects through the dialog, sends OUSD with the hook of wagmi, and signs a message with the access key', async ({
      capture,
      code,
      email,
      page,
    }) => {
      const recipient = privateKeyToAddress(generatePrivateKey())
      const account = await connect(page, { capture, code, email })

      await test.step('holds the session of the sign-in in the connector’s instance', async () => {
        const session = await Playwright.run(page, { name: 'Session' })

        expect(session).toMatchObject({
          state: 'fulfilled',
          value: { email, key: { account, chainId: Chain.chain.id } },
        })
        await capture('session')
      })

      await test.step('sends OUSD with `useTransferSync`, which the access key signs', async () => {
        const transfer = await Playwright.send(page, {
          amount: '1.5',
          to: recipient,
        })
        const session = await Playwright.run(page, { name: 'Session' })

        expect(transfer).toEqual({
          state: 'fulfilled',
          value: { transactionHash: expect.stringMatching(/^0x[0-9a-f]{64}$/) },
        })
        expect(
          await Chain.balance({ address: recipient, token: Chain.ousd }),
        ).toBe(1_500_000n)
        expect(
          await Chain.transfers({ hash: transfer.value.transactionHash }),
        ).toContainEqual({ amount: 1_500_000n, from: account, to: recipient })
        // The node registers the access key at its first transaction.
        expect(
          await Chain.accessKey({
            accessKey: session.value.key.id,
            address: account,
          }),
        ).toMatchObject({ isRevoked: false })
        await capture('sent')
      })

      await test.step('signs a message with `useSignMessage`, which a verifier accepts with the access token', async () => {
        const signed = await Playwright.run(page, { name: 'Sign a message' })
        const proof = await Playwright.run(page, { name: 'Proof' })

        expect(signed).toMatchObject({
          state: 'fulfilled',
          value: { address: account, message },
        })
        const { signature } = signed.value
        const accessToken: string = proof.value.accessToken
        expect(
          await Verify.accessKey({
            accessToken,
            address: account,
            message,
            signature,
          }),
        ).toBe(true)
        expect(
          await Verify.accessKey({
            accessToken,
            address: account,
            message: `${message} `,
            signature,
          }),
        ).toBe(false)
        // The signature is the access key's, so it counts only with the app's access token.
        expect(
          await Verify.accessKey({ address: account, message, signature }),
        ).toBe(false)
        await capture('signed')
      })
    })

    test('requests a limit that covers the sum of a batch above the limit, and sends the batch after one approval', async ({
      capture,
      code,
      email,
      page,
    }) => {
      const account = await connect(page, { capture, code, email })

      await test.step('sends 1 OUSD within the limit of 100', async () => {
        const transfer = await Playwright.send(page, {
          amount: '1',
          to: privateKeyToAddress(generatePrivateKey()),
        })

        expect(transfer.state).toBe('fulfilled')
        await capture('sent within the limit')
      })

      await test.step('sends 70 and 80 OUSD in one transaction after one approval of a limit of 250', async () => {
        const name = 'Send 70 and 80 OUSD at once'
        await Playwright.start(page, { name })
        const dialog = await Playwright.dialog(page)
        await expect(Playwright.grant(dialog)).toContainText(['Spend $250'])
        await capture('new limit')
        await Playwright.approve(dialog)
        const batch = await Playwright.outcome(page, { name })

        expect(batch).toMatchObject({
          state: 'fulfilled',
          value: { status: 'success' },
        })
        expect(
          await Chain.balance({ address: batch.value.to, token: Chain.ousd }),
        ).toBe(150_000_000n)
        await expect(page.locator('#account')).toHaveText(account)
        await capture('sent')
      })
    })

    test('restores the wagmi example without showing the sign-in button', async ({
      capture,
      code,
      email,
      page,
    }) => {
      const account = await connect(page, { capture, code, email, fund: false })

      await test.step('opens the example with the saved connection', async () => {
        // The button can disappear before a locator sees it.
        await page.addInitScript(() => {
          new MutationObserver(() => {
            if (
              document.querySelector('button')?.textContent ===
              'Connect with Tempo'
            )
              performance.mark('sign-in')
          }).observe(document, { childList: true, subtree: true })
        })
        await page.goto(Web.url({ example: '1', path: Apps.web.paths.wagmi }))

        await expect(page.getByText(`Tempo Account ${account}`)).toBeVisible()
        expect(
          await page.evaluate(
            () => performance.getEntriesByName('sign-in').length,
          ),
        ).toBe(0)
        await capture('restored example')
      })
    })

    test('shows the error of a disconnection offline in the wagmi example, and disconnects at the retry', async ({
      capture,
      code,
      context,
      email,
      errors,
      page,
    }) => {
      const account = await connect(page, { capture, code, email, fund: false })

      await test.step('shows the error of the disconnection, and stays connected', async () => {
        await page.goto(Web.url({ example: '1', path: Apps.web.paths.wagmi }))
        await expect(page.getByText(`Tempo Account ${account}`)).toBeVisible()
        // The browser's offline event pauses a mutation of TanStack Query's default network mode.
        await context.setOffline(true)

        await page.getByRole('button', { name: 'Disconnect' }).click()

        await expect(page.getByText(unanswered)).toBeVisible()
        await expect(page.getByText(`Tempo Account ${account}`)).toBeVisible()
        await expect(
          page.getByRole('button', { name: 'Disconnect' }),
        ).toBeEnabled()
        // The browser logs each load that failed offline, such as the revocation.
        expect(new Set(errors.splice(0))).toEqual(
          new Set(['Failed to load resource: net::ERR_INTERNET_DISCONNECTED']),
        )
        await capture('disconnection offline')
      })

      await test.step('disconnects at the retry', async () => {
        await context.setOffline(false)

        await page.getByRole('button', { name: 'Disconnect' }).click()

        await expect(
          page.getByRole('button', { name: 'Connect with Tempo' }),
        ).toBeVisible()
        await capture('disconnected at the retry')
      })
    })

    test('drops the error of a failed disconnection in the wagmi example at a connection of another account', async ({
      capture,
      code,
      context,
      email,
      errors,
      page,
    }) => {
      const account = await connect(page, { capture, code, email, fund: false })
      const other = `accounts-test+${crypto.randomUUID()}@example.org`

      await test.step('shows the error of a disconnection offline', async () => {
        await page.goto(Web.url({ example: '1', path: Apps.web.paths.wagmi }))
        await expect(page.getByText(`Tempo Account ${account}`)).toBeVisible()
        await context.setOffline(true)

        await page.getByRole('button', { name: 'Disconnect' }).click()

        await expect(page.getByText(unanswered)).toBeVisible()
        await context.setOffline(false)
        // The browser logs each load that failed offline, such as the revocation.
        expect(new Set(errors.splice(0))).toEqual(
          new Set(['Failed to load resource: net::ERR_INTERNET_DISCONNECTED']),
        )
        await capture('disconnection offline')
      })

      const second =
        await test.step('connects another account in another tab', async () => {
          const tab = await context.newPage()
          await tab.goto(Web.url({ path: Apps.web.paths.wagmi }))
          // The failed disconnection ended the stored session, which only the example's wagmi holds.
          await expect(status(tab)).toHaveText('disconnected')
          // Tempo ID shows its sign-in form only to a browser without its session, and the app holds no
          // cookie.
          await context.clearCookies()

          await Playwright.start(tab, { name: 'Connect' })
          await Playwright.signIn(await Playwright.dialog(tab), {
            code,
            email: other,
          })
          const connected = await Playwright.outcome(tab, { name: 'Connect' })

          expect(connected.state).toBe('fulfilled')
          await capture('connected in the other tab', tab)
          const address: `0x${string}` = connected.value.accounts[0]
          return address
        })

      await test.step('shows the other account, and no error of the last one', async () => {
        await expect(page.getByText(`Tempo Account ${second}`)).toBeVisible()
        await expect(page.getByText(unanswered)).toHaveCount(0)
        await capture('other account')
      })
    })

    test('connects again after a reload with no sign-in, and ends the session at a disconnection', async ({
      capture,
      code,
      email,
      page,
    }) => {
      const account = await connect(page, { capture, code, email })

      await test.step('connects after a reload, with no dialog and no request of a sign-in', async () => {
        const requests: string[] = []
        page.on('request', (request) => {
          const url = new URL(request.url())
          if (url.origin === new URL(TempoId.url).origin)
            requests.push(url.pathname)
        })
        await page.reload()

        await expect(status(page)).toHaveText('connected')
        await expect(page.locator('#account')).toHaveText(account)
        expect(await Playwright.run(page, { name: 'Session' })).toMatchObject({
          state: 'fulfilled',
          value: { email },
        })
        await Playwright.uncovered(page)
        expect(requests).toEqual([])
        await capture('connected after a reload')
      })

      await test.step('sends OUSD with the access key of the stored session', async () => {
        const recipient = privateKeyToAddress(generatePrivateKey())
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

      await test.step('disconnects, which signs the user out of the instance', async () => {
        const disconnected = await Playwright.run(page, { name: 'Disconnect' })

        expect(disconnected.state).toBe('fulfilled')
        await expect(status(page)).toHaveText('disconnected')
        await expect(page.locator('#account')).toHaveCount(0)
        expect(await Playwright.run(page, { name: 'Session' })).toEqual({
          state: 'fulfilled',
          value: null,
        })
        await capture('disconnected')
      })

      await test.step('stays disconnected after a reload', async () => {
        await page.reload()

        await expect(
          page.getByRole('button', { exact: true, name: 'Connect' }),
        ).toBeVisible()
        await expect(status(page)).toHaveText('disconnected')
        expect(await Playwright.run(page, { name: 'Session' })).toEqual({
          state: 'fulfilled',
          value: null,
        })
        await capture('disconnected after a reload')
      })
    })

    test('closes the dialog of a transfer above the limit at a disconnection, and rejects the transfer with no approval', async ({
      capture,
      code,
      email,
      page,
    }) => {
      await connect(page, { capture, code, email })

      await test.step('opens the dialog of a higher limit for a transfer above the limit', async () => {
        await Playwright.submit(page, {
          amount: '150',
          to: privateKeyToAddress(generatePrivateKey()),
        })
        await Playwright.dialog(page)
        await capture('dialog')
      })

      await test.step('disconnects, which closes the dialog and rejects the transfer', async () => {
        const requests: string[] = []
        page.on('request', (request) => {
          const url = new URL(request.url())
          if (
            url.origin === new URL(TempoId.url).origin &&
            request.method() === 'POST'
          )
            requests.push(`POST ${url.pathname}`)
        })
        // The open dialog makes the page inert, so the page's own script clicks the control.
        await page
          .getByRole('button', { exact: true, name: 'Disconnect' })
          .evaluate((button: HTMLButtonElement) => button.click())

        expect(
          await Playwright.outcome(page, { name: 'Send OUSD' }),
        ).toMatchObject({
          state: 'rejected',
          value: { name: 'Accounts.SignedOutError' },
        })
        await Playwright.uncovered(page)
        await expect(status(page)).toHaveText('disconnected')
        expect(await Playwright.run(page, { name: 'Session' })).toEqual({
          state: 'fulfilled',
          value: null,
        })
        expect(requests).toEqual(['POST /oauth2/revoke'])
        await capture('disconnected')
      })
    })

    test('ends a stored session whose access key expired at a return to the page, since only the passkey renews it', async ({
      capture,
      code,
      email,
      errors,
      page,
    }) => {
      // Tempo ID refuses an expiry that passed, so the expiry leaves time for a slow sign-in.
      await connect(page, {
        capture,
        code,
        email,
        expiry: '15s',
      })
      const before = (await Playwright.run(page, { name: 'Session' })).value
      const url = page.url()

      await test.step('leaves the page, and waits for the expiry of the access key', async () => {
        // A returning user closed the page before the expiry, so wagmi's storage keeps the
        // connection.
        await page.goto('about:blank')
        await expect
          .poll(() => Date.now() / 1000 > before.key.expiry, {
            timeout: 30_000,
          })
          .toBe(true)
        await capture('expired')
      })

      await test.step('disconnects at the return, after one refused authorization and no dialog', async () => {
        const requests: string[] = []
        page.on('request', (request) => {
          const url = new URL(request.url())
          if (
            url.origin === new URL(TempoId.url).origin &&
            request.method() === 'POST'
          )
            requests.push(`POST ${url.pathname}`)
        })
        await page.goto(url)

        await expect(status(page)).toHaveText('disconnected')
        await Playwright.uncovered(page)
        expect(requests).toContain('POST /v1/authorize')
        // Tempo ID refuses the renewal with `webauthn_required`, which the browser logs.
        expect(errors.splice(0)).toEqual([Web.consoleErrors[403]])
        await capture('disconnected')
      })
    })

    test('disconnects at a return after the expiry of the access key when the renewal receives no response', async ({
      capture,
      code,
      email,
      page,
    }) => {
      // Tempo ID refuses an expiry that passed, so the expiry leaves time for a slow sign-in.
      await connect(page, { capture, code, email, expiry: '15s', fund: false })
      const before = (await Playwright.run(page, { name: 'Session' })).value
      const url = page.url()

      await test.step('leaves the page, and waits for the expiry of the access key', async () => {
        await page.goto('about:blank')
        await expect
          .poll(() => Date.now() / 1000 > before.key.expiry, {
            timeout: 30_000,
          })
          .toBe(true)
        await capture('expired')
      })

      await test.step('reconnects while the renewal waits', async () => {
        // Tempo ID accepts the renewal, and never answers it, as over a stalled connection.
        await page.route(`${TempoId.url}/v1/authorize`, () => {})
        await page.clock.install()
        const renewal = page.waitForRequest(`${TempoId.url}/v1/authorize`)
        await page.goto(url)
        await renewal

        await expect(status(page)).toHaveText('reconnecting')
        await capture('reconnecting')
      })

      await test.step('disconnects once the renewal times out, with no dialog', async () => {
        await page.clock.runFor(25_000)

        await expect(status(page)).toHaveText('disconnected')
        await Playwright.uncovered(page)
        await capture('disconnected')
      })
    })

    test('ends a stored session whose access key expired at a return to two tabs at once, since only the passkey renews it', async ({
      capture,
      code,
      context,
      email,
      errors,
      page,
    }) => {
      // Tempo ID refuses an expiry that passed, so the expiry leaves time for a slow sign-in.
      await connect(page, {
        capture,
        code,
        email,
        expiry: '15s',
      })
      const before = (await Playwright.run(page, { name: 'Session' })).value
      const url = page.url()
      const other = await context.newPage()

      await test.step('opens the page in another tab, leaves both tabs, and waits for the expiry of the access key', async () => {
        await other.goto(url)
        await expect(status(other)).toHaveText('connected')
        await Promise.all([page.goto('about:blank'), other.goto('about:blank')])
        await expect
          .poll(() => Date.now() / 1000 > before.key.expiry, {
            timeout: 30_000,
          })
          .toBe(true)
        await capture('expired')
      })

      await test.step('returns to both tabs at once, and disconnects both after a refused authorization, and revokes the expired session', async () => {
        const requests: string[] = []
        const refusals: Promise<{ reason: unknown; status: number }>[] = []
        context.on('request', (request) => {
          const { origin, pathname } = new URL(request.url())
          if (origin === TempoId.url && request.method() === 'POST')
            requests.push(`POST ${pathname}`)
        })
        context.on('response', (response) => {
          const { origin, pathname } = new URL(response.url())
          if (
            origin !== TempoId.url ||
            pathname !== '/v1/authorize' ||
            response.request().method() !== 'POST'
          )
            return
          refusals.push(
            response
              .json()
              .then((body: { reason?: unknown }) => ({
                reason: body.reason,
                status: response.status(),
              }))
              .catch(() => ({ reason: undefined, status: response.status() })),
          )
        })
        // The `errors` fixture reads only the first tab.
        const logged: string[] = []
        other.on('console', (message) => {
          if (message.type() !== 'error') return
          // The `id-dev` image at times responds 502 to a static asset, which its next load serves.
          if (
            message.location().url.startsWith(`${TempoId.url}/assets/`) &&
            message.text().includes('status of 502')
          )
            return
          logged.push(message.text())
        })
        other.on('pageerror', (error) => logged.push(error.message))
        await Promise.all([page.goto(url), other.goto(url)])

        await expect(status(page)).toHaveText('disconnected')
        await expect(status(other)).toHaveText('disconnected')
        await Playwright.uncovered(page)
        await Playwright.uncovered(other)
        // A tab that loads the expired session revokes its refresh token, whether or not a renewal
        // follows.
        await expect.poll(() => requests).toContain('POST /oauth2/revoke')
        // The tabs may share one renewal, or each run its own, and Tempo ID refuses each.
        await expect.poll(() => refusals.length).toBeGreaterThan(0)
        for (const refusal of await Promise.all(refusals))
          expect(refusal).toEqual({ reason: 'webauthn_required', status: 403 })
        // The browser logs each refusal, in this tab or in the other.
        for (const tab of [errors, logged])
          expect(
            tab.splice(0).filter((error) => error !== Web.consoleErrors[403]),
          ).toEqual([])
        await capture('disconnected', page)
        await capture('disconnected in the other tab', other)
      })
    })

    test('rejects a connection with code 4001 when the user closes the dialog', async ({
      capture,
      page,
    }) => {
      await page.goto(Web.url({ path: Apps.web.paths.wagmi }))

      await test.step('opens the dialog at wagmi’s `connect`', async () => {
        await Playwright.start(page, { name: 'Connect' })
        await Playwright.dialog(page)
        await capture('dialog')
      })

      await test.step('closes the dialog, and wagmi stays disconnected', async () => {
        await page.keyboard.press('Escape')

        expect(
          await Playwright.outcome(page, { name: 'Connect' }),
        ).toMatchObject({
          state: 'rejected',
          value: { code: 4001, name: 'UserRejectedRequestError' },
        })
        await Playwright.uncovered(page)
        await expect(status(page)).toHaveText('disconnected')
        expect(await Playwright.run(page, { name: 'Session' })).toEqual({
          state: 'fulfilled',
          value: null,
        })
        await capture('closed')
      })
    })

    test('shows no error in the wagmi example when the user closes the dialog', async ({
      capture,
      page,
    }) => {
      await page.goto(Web.url({ example: '1', path: Apps.web.paths.wagmi }))

      await test.step('opens the dialog at the example’s Connect', async () => {
        await Playwright.start(page, { name: 'Connect with Tempo' })
        await Playwright.dialog(page)
        await capture('dialog')
      })

      await test.step('closes the dialog, and the example shows Connect again with no error', async () => {
        await page.keyboard.press('Escape')

        await Playwright.uncovered(page)
        await expect(
          page.getByRole('button', { name: 'Connect with Tempo' }),
        ).toBeEnabled()
        await expect(page.getByRole('status')).toHaveText('')
        await capture('closed')
      })
    })

    test('connects a third-party app over a session without an access key, and refuses a connection without one with no dialog', async ({
      capture,
      code,
      email,
      page,
    }) => {
      const origin = Apps.thirdParty.url

      await test.step('refuses a connection without an access key before the dialog opens', async () => {
        const requests: string[] = []
        page.on('request', (request) => {
          const url = new URL(request.url())
          if (url.origin === TempoId.url && request.method() === 'POST')
            requests.push(url.pathname)
        })
        await page.goto(Web.url({ origin, path: Apps.thirdParty.paths.wagmi }))
        const refused = await Playwright.run(page, {
          name: 'Connect without an access key',
        })

        expect(refused).toMatchObject({
          state: 'rejected',
          value: { name: 'wagmi.AccountUnavailableError' },
        })
        await Playwright.uncovered(page)
        expect(requests).toEqual([])
        await capture('refused')
      })

      await test.step('signs in without an access key on another page of the app', async () => {
        await page.goto(
          Web.url({
            accessKey: false,
            origin,
            path: Apps.thirdParty.paths.dialog,
          }),
        )
        await Playwright.start(page, { name: 'Sign in' })
        await Playwright.signIn(await Playwright.dialog(page), { code, email })

        expect(
          (await Playwright.outcome(page, { name: 'Sign in' })).state,
        ).toBe('fulfilled')
        await capture('signed in without an access key')
      })

      await test.step('opens the dialog at `connect` over the session, and connects with an access key', async () => {
        await page.goto(Web.url({ origin, path: Apps.thirdParty.paths.wagmi }))
        await expect(status(page)).toHaveText('disconnected')
        await Playwright.start(page, { name: 'Connect' })
        await Playwright.approve(await Playwright.dialog(page), { held: true })

        expect(await Playwright.outcome(page, { name: 'Connect' })).toEqual({
          state: 'fulfilled',
          value: {
            accounts: [expect.stringMatching(/^0x[0-9a-fA-F]{40}$/)],
            chainId: Chain.chain.id,
          },
        })
        await expect(status(page)).toHaveText('connected')
        await capture('connected')
      })
    })

    test('connects the session of another tab’s sign-in that closes the dialog of `connect`', async ({
      capture,
      code,
      context,
      email,
      page,
    }) => {
      const other = await context.newPage()
      const wagmi = Web.url({ path: Apps.web.paths.wagmi })
      await Promise.all([page.goto(wagmi), other.goto(wagmi)])
      await expect(status(page)).toHaveText('disconnected')

      await test.step('opens the dialog at wagmi’s `connect`, and connects in another tab', async () => {
        await Playwright.start(page, { name: 'Connect' })
        await Playwright.dialog(page)
        await Playwright.start(other, { name: 'Connect' })
        await Playwright.signIn(await Playwright.dialog(other), {
          code,
          email,
        })

        expect(
          (await Playwright.outcome(other, { name: 'Connect' })).state,
        ).toBe('fulfilled')
        await capture('connected in the other tab', other)
      })

      await test.step('closes the dialog, and connects the other tab’s session', async () => {
        const connected = await Playwright.outcome(page, { name: 'Connect' })

        expect(connected).toMatchObject({
          state: 'fulfilled',
          value: { chainId: Chain.chain.id },
        })
        await Playwright.uncovered(page)
        await expect(status(page)).toHaveText('connected')
        await capture('connected')
      })
    })

    test('rejects a `connect` with its own access key when another tab’s sign-in closes the dialog', async ({
      capture,
      code,
      context,
      email,
      page,
    }) => {
      const other = await context.newPage()
      const wagmi = Web.url({ path: Apps.web.paths.wagmi })
      await Promise.all([page.goto(wagmi), other.goto(wagmi)])
      await expect(status(page)).toHaveText('disconnected')

      await test.step('opens the dialog at a `connect` with an access key, and connects in another tab', async () => {
        await Playwright.start(page, { name: 'Connect with an access key' })
        await Playwright.dialog(page)
        await Playwright.start(other, { name: 'Connect' })
        await Playwright.signIn(await Playwright.dialog(other), {
          code,
          email,
        })

        expect(
          (await Playwright.outcome(other, { name: 'Connect' })).state,
        ).toBe('fulfilled')
        await capture('connected in the other tab', other)
      })

      await test.step('closes the dialog, and rejects, since the other tab’s access key differs', async () => {
        expect(
          await Playwright.outcome(page, {
            name: 'Connect with an access key',
          }),
        ).toMatchObject({
          state: 'rejected',
          value: { name: 'Accounts.SupersededError' },
        })
        await Playwright.uncovered(page)
        await capture('rejected')
      })
    })

    test('switches to a second chain of the config, and sends OUSD there with a new access key', async ({
      capture,
      code,
      email,
      page,
    }) => {
      const recipient = privateKeyToAddress(generatePrivateKey())
      const second = Chain.second.chain.id
      const account = await connect(page, {
        capture,
        code,
        email,
        second: true,
      })

      await test.step('switches wagmi and the connector’s instance to the second chain', async () => {
        await expect(page.locator('#chain')).toHaveText(String(Chain.chain.id))
        const switched = await Playwright.run(page, {
          name: 'Switch to the second chain',
        })
        const session = await Playwright.run(page, { name: 'Session' })

        expect(switched).toEqual({
          state: 'fulfilled',
          value: { chainId: second },
        })
        await expect(page.locator('#chain')).toHaveText(String(second))
        await expect(status(page)).toHaveText('connected')
        await expect(page.locator('#account')).toHaveText(account)
        // The session holds no access key on the second chain before its first transaction there.
        expect(session).toMatchObject({
          state: 'fulfilled',
          value: { email, key: null },
        })
        await Chain.fund({ address: account, chainId: second })
        await capture('switched')
      })

      await test.step('sends OUSD on the second chain with the access key that the user approves', async () => {
        await Playwright.submit(page, { amount: '1.5', to: recipient })
        await Playwright.approve(await Playwright.dialog(page))
        const transfer = await Playwright.outcome(page, { name: 'Send OUSD' })
        const session = await Playwright.run(page, { name: 'Session' })

        expect(transfer.state).toBe('fulfilled')
        expect(
          await Chain.balance({
            address: recipient,
            chainId: second,
            token: Chain.ousd,
          }),
        ).toBe(1_500_000n)
        expect(
          await Chain.balance({ address: recipient, token: Chain.ousd }),
        ).toBe(0n)
        expect(session).toMatchObject({
          state: 'fulfilled',
          value: { key: { account, chainId: second } },
        })
        expect(
          await Chain.accessKey({
            accessKey: session.value.key.id,
            address: account,
            chainId: second,
          }),
        ).toMatchObject({ isRevoked: false })
        await capture('sent on the second chain')
      })
    })
  })

  test.describe('plugin', () => {
    test('connects the app’s own instance through its config, sends OUSD, and disconnects at a sign-out of the instance', async ({
      capture,
      code,
      email,
      page,
    }) => {
      const recipient = privateKeyToAddress(generatePrivateKey())
      const account = await connect(page, {
        capture,
        code,
        email,
        plugin: true,
      })

      await test.step('sends OUSD with `useTransferSync` from the instance’s session', async () => {
        const transfer = await Playwright.send(page, {
          amount: '2',
          to: recipient,
        })
        const session = await Playwright.run(page, { name: 'Session' })

        expect(transfer.state).toBe('fulfilled')
        expect(session).toMatchObject({
          state: 'fulfilled',
          value: { email, key: { account } },
        })
        expect(
          await Chain.transfers({ hash: transfer.value.transactionHash }),
        ).toContainEqual({ amount: 2_000_000n, from: account, to: recipient })
        await capture('sent')
      })

      await test.step('shows the stored connection from the first render after a reload, with no request to Tempo ID', async () => {
        const requests: string[] = []
        page.on('request', (request) => {
          const url = new URL(request.url())
          if (url.origin === new URL(TempoId.url).origin)
            requests.push(url.pathname)
        })
        // Records each status that the page renders, from its first render.
        await page.addInitScript(() => {
          const statuses: string[] = []
          Object.assign(window, { statuses })
          new MutationObserver(() => {
            const text = document.querySelector('#status')?.textContent
            if (text && statuses.at(-1) !== text) statuses.push(text)
          }).observe(document, {
            characterData: true,
            childList: true,
            subtree: true,
          })
        })
        await page.reload()

        await expect(status(page)).toHaveText('connected')
        await expect(page.locator('#account')).toHaveText(account)
        expect(
          await page.evaluate(
            () => (window as unknown as { statuses: string[] }).statuses,
          ),
        ).toEqual(['reconnecting', 'connected'])
        expect(requests).toEqual([])
        await capture('connected after a reload')
      })

      await test.step('signs out with the instance’s own action, which disconnects wagmi', async () => {
        const signedOut = await Playwright.run(page, {
          name: 'Sign out of the instance',
        })

        expect(signedOut.state).toBe('fulfilled')
        await expect(status(page)).toHaveText('disconnected')
        await expect(page.locator('#account')).toHaveCount(0)
        expect(await Playwright.run(page, { name: 'Session' })).toEqual({
          state: 'fulfilled',
          value: null,
        })
        await capture('signed out')
      })

      await test.step('stays disconnected after a reload', async () => {
        await page.reload()

        await expect(
          page.getByRole('button', { exact: true, name: 'Connect' }),
        ).toBeVisible()
        await expect(status(page)).toHaveText('disconnected')
        await capture('disconnected after a reload')
      })
    })
  })
})
