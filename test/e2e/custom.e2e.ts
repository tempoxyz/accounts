/**
 * Tests a sign-in with the app's own form on the custom page of the web test app: the `email` plugin
 * sends a code and signs in with no page of Tempo ID, and registers the passkey that owns a new
 * user's Tempo Account, and the `passkey` plugin signs in with that passkey.
 * A virtual authenticator of the browser holds each passkey, and answers each ceremony.
 * @module
 */
import * as Assert from 'node:assert/strict'
import type { Page } from '@playwright/test'
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts'
import * as Apps from '../Apps.js'
import * as Chain from '../Chain.js'
import * as Playwright from '../Playwright.js'
import { expect, test } from '../Playwright.js'
import * as TempoId from '../TempoId.js'
import * as Web from '../Web.js'

/**
 * The rejection of a passkey ceremony that the authenticator refused, as the page shows it. The
 * browser rejects it with a `NotAllowedError`, as a closed prompt, so the call throws an `AbortError`.
 */
const closed = {
  message: 'The user closed the passkey prompt.',
  name: 'AbortError',
}

/**
 * Returns the requests of `page` to Tempo ID's passkey routes, as the method and the path of each.
 * The list grows as the page sends them.
 */
function ceremonies(page: Page) {
  const requests: string[] = []
  page.on('request', (request) => {
    const { origin, pathname } = new URL(request.url())
    if (origin === TempoId.url && pathname.startsWith('/v1/auth/passkey/'))
      requests.push(`${request.method()} ${pathname}`)
  })
  return requests
}

/**
 * Returns the passkeys that each options response of Tempo ID to `page` allows, as their count, or
 * `all` for every passkey of the relying party. The list grows as the page receives them.
 */
function offered(page: Page) {
  const counts: string[] = []
  page.on('response', async (response) => {
    const { origin, pathname } = new URL(response.url())
    if (origin !== TempoId.url || pathname !== '/v1/auth/passkey/options')
      return
    const body = (await response.json()) as {
      options: { publicKey: { allowCredentials?: readonly unknown[] } }
    }
    const allowed = body.options.publicKey.allowCredentials
    counts.push(allowed ? String(allowed.length) : 'all')
  })
  return counts
}

/**
 * Returns each request that `page` sends to Tempo ID from now on, as `METHOD /path`, in order. The
 * list grows as the requests leave.
 */
function record(page: Page) {
  const requests: string[] = []
  page.on('request', (request) => {
    const { origin, pathname } = new URL(request.url())
    if (origin === TempoId.url) requests.push(`${request.method()} ${pathname}`)
  })
  return requests
}

/**
 * Sends 2.5 OUSD from the session of the test app on `page` to a new address, and asserts that the
 * node holds the amount for it.
 */
async function sent(page: Page) {
  const recipient = privateKeyToAddress(generatePrivateKey())
  const transfer = await Playwright.send(page, { amount: '2.5', to: recipient })

  expect(transfer.state).toBe('fulfilled')
  expect(await Chain.balance({ address: recipient, token: Chain.ousd })).toBe(
    2_500_000n,
  )
}

/** Compares one JSON value with its inline snapshot. Playwright stores text snapshots in separate files. */
function snapshot(value: unknown, expected: string) {
  Assert.strictEqual(JSON.stringify(value), expected)
}

/** Returns the number of assertions that the one passkey of `authenticator` signed. */
async function signed(authenticator: Playwright.authenticator.ReturnType) {
  const [passkey] = await authenticator.credentials()
  return passkey?.signCount
}

/**
 * The URL of the custom page, for the app that holds `tempo-id:sign`. Only such an app's own form
 * creates the passkey account of a new user, whose proof signs the access key.
 */
const url = Web.url({ clientId: Apps.web.clientIdSign })

test.describe('custom', () => {
  test('signs in with the app’s own form, and sends OUSD with the access key', async ({
    capture,
    code,
    email,
    page,
  }) => {
    const recipient = privateKeyToAddress(generatePrivateKey())
    await page.goto(url)

    const account =
      await test.step('signs in with a code, on a page that holds no frame of Tempo ID', async () => {
        const session = await Playwright.signIn_custom(page, { code, email })

        expect(session).toMatchObject({
          state: 'fulfilled',
          value: {
            email,
            key: {
              account: expect.stringMatching(/^0x/),
              chainId: Chain.chain.id,
            },
            upgradeAvailable: false,
          },
        })
        // The user holds one Tempo Account, which the access key acts for.
        expect(session.value.accounts).toEqual([session.value.key.account])
        await expect(page.locator('#status')).toHaveText('signedIn')
        await expect(Playwright.frame(page)).toHaveCount(0)
        await capture('signed in')
        return session.value.key.account as `0x${string}`
      })

    await test.step('sends OUSD with the access key, which the node registers', async () => {
      await Chain.fund({ address: account })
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

  test('reads the stored session beside the stored chain at a page load, and restores it with no request', async ({
    capture,
    code,
    email,
    page,
  }) => {
    await page.goto(url)
    const session = await Playwright.signIn_custom(page, { code, email })
    expect(session.state).toBe('fulfilled')

    await test.step('starts both reads of the store before either answers', async () => {
      // Each read of the stored chain and of the stored session, and each answer, in order, as
      // `get <kind>` and `done <kind>`. Both reads leave at the instance's creation, before a mount.
      await page.addInitScript(() => {
        const reads: string[] = []
        Object.assign(window, { reads })
        const prototype = IDBObjectStore.prototype
        prototype.get = new Proxy<IDBObjectStore['get']>(
          Reflect.get(prototype, 'get'),
          {
            apply(get, store, args: [IDBValidKey]) {
              const request = Reflect.apply(get, store, args)
              const name = String(args[0])
              if (!name.startsWith('tempo-id:session:')) return request
              const kind = name.endsWith(':chain') ? 'chain' : 'session'
              reads.push(`get ${kind}`)
              request.addEventListener('success', () =>
                reads.push(`done ${kind}`),
              )
              return request
            },
          },
        )
      })
      const requests = record(page)
      await page.reload()

      await expect(page.locator('#history')).toHaveText('pending signedIn')
      expect(
        await page.evaluate(() => (window as { reads?: string[] }).reads),
      ).toEqual(['get chain', 'get session', 'done chain', 'done session'])
      expect(requests).toEqual([])
      await capture('restored')
    })
  })

  test('restores a user without a Tempo Account at a page load on `Store.memory`, without an access key', async ({
    capture,
    code,
    email,
    errors,
    page,
  }) => {
    await page.goto(Web.url({ reauthorize: '1', store: 'memory' }))

    await test.step('signs in with the app’s own form, with no access key', async () => {
      const session = await Playwright.signIn_custom(page, {
        code,
        email,
        name: 'Sign in without an access key',
      })

      expect(session).toMatchObject({
        state: 'fulfilled',
        value: { account: null, email, key: null },
      })
      await capture('signed in')
    })

    await test.step('restores the session at the next page load, though the instance names an access key', async () => {
      await page.reload()

      await expect(page.locator('#history')).toHaveText('pending signedIn')
      await expect(page.locator('#email')).toHaveText(email)
      // Tempo ID refuses the access key, since no account signs it, and the page authorizes without it.
      expect(errors.splice(0)).toEqual([Web.consoleErrors[400]])
      await capture('restored')
    })
  })

  test('refuses a wrong code, then signs in with the code of the inbox', async ({
    capture,
    code,
    email,
    errors,
    page,
  }) => {
    await page.goto(url)
    await page.getByLabel('Email').fill(email)
    expect(await Playwright.run(page, { name: 'Send code' })).toMatchObject({
      state: 'fulfilled',
    })
    const right = await code(email)

    await test.step('rejects a code that the inbox does not hold, with the refusal’s reason', async () => {
      const wrong = `${right.slice(0, -1)}${right.endsWith('0') ? '1' : '0'}`
      await page.getByLabel('Code', { exact: true }).fill(wrong)
      const session = await Playwright.run(page, { name: 'Sign in' })

      expect(session).toMatchObject({
        state: 'rejected',
        value: {
          code: 'invalid_grant',
          name: 'Accounts.RequestError',
          reason: 'invalid_code',
          status: 401,
        },
      })
      expect(errors.splice(0)).toEqual([Web.consoleErrors[401]])
      await expect(page.locator('#status')).toHaveText('signedOut')
      await capture('refused')
    })

    await test.step('signs in with the code of the inbox, which the refusal did not spend', async () => {
      await page.getByLabel('Code', { exact: true }).fill(right)
      const session = await Playwright.run(page, { name: 'Sign in' })

      expect(session).toMatchObject({ state: 'fulfilled', value: { email } })
      await expect(page.locator('#status')).toHaveText('signedIn')
      await capture('signed in')
    })
  })

  test('keeps the sign-in of one tab during the revocation of another tab’s sign-out with `everywhere`, which then sends no logout', async ({
    capture,
    code,
    context,
    email,
    page,
  }) => {
    const other = `other-${email}`
    const custom = Web.url()
    const tab = await context.newPage()
    await Promise.all([page.goto(custom), tab.goto(custom)])
    const requests = record(page)

    await test.step('signs the first user in, in both tabs', async () => {
      await page.getByLabel('Email').fill(email)
      await Playwright.run(page, { name: 'Send code' })
      await page.getByLabel('Code', { exact: true }).fill(await code(email))
      expect(
        await Playwright.run(page, { name: 'Sign in without an access key' }),
      ).toMatchObject({ state: 'fulfilled', value: { email } })
      await expect(tab.locator('#email')).toHaveText(email)
      await capture('signed in')
    })

    await test.step('signs another user in, in the second tab, while the revocation has no answer', async () => {
      await tab.getByLabel('Email').fill(other)
      await Playwright.run(tab, { name: 'Send code' })
      await tab.getByLabel('Code', { exact: true }).fill(await code(other))

      let release = () => {}
      const held = new Promise<void>((resolve) => (release = resolve))
      await page.route(`${TempoId.url}/oauth2/revoke`, async (route) => {
        await held
        await route.continue()
      })
      await Playwright.start(page, { name: 'Sign out everywhere' })
      await expect(tab.locator('#status')).toHaveText('signedOut')
      await expect
        .poll(() => requests.filter((entry) => entry.includes('/revoke')))
        .toHaveLength(1)
      expect(
        await Playwright.run(tab, { name: 'Sign in without an access key' }),
      ).toMatchObject({ state: 'fulfilled', value: { email: other } })
      release()

      expect(
        (await Playwright.outcome(page, { name: 'Sign out everywhere' })).state,
      ).toBe('fulfilled')
      expect(requests).not.toContain('POST /v1/auth/logout')
      await expect(page.locator('#email')).toHaveText(other)
      await capture('second user signed in')
    })

    await test.step('refreshes the tokens of the second user', async () => {
      expect(await Playwright.run(tab, { name: 'Refresh' })).toMatchObject({
        state: 'fulfilled',
        value: { email: other },
      })
      await capture('refreshed', tab)
    })
  })

  test('rejects a code request and a sign-in without a response after 25 seconds, then signs in with the same form', async ({
    capture,
    code,
    email,
    page,
  }) => {
    await page.goto(url)
    await page.getByLabel('Email').fill(email)
    await page.clock.install()

    for (const { name, path } of [
      { name: 'Send code', path: '/v1/auth/code' },
      { name: 'Sign in', path: '/v1/auth/code/verify' },
    ])
      await test.step(`rejects "${name}" once its request times out`, async () => {
        // Tempo ID accepts the request, and never answers it, as over a stalled connection.
        await page.route(`${TempoId.url}${path}`, () => {})
        const request = page.waitForRequest(`${TempoId.url}${path}`)
        await Playwright.start(page, { name })
        await request
        await page.clock.runFor(25_000)

        expect(await Playwright.outcome(page, { name })).toMatchObject({
          state: 'rejected',
          value: {
            code: 'server_error',
            name: 'Accounts.RequestError',
            status: 0,
          },
        })
        await expect(page.locator('#status')).toHaveText('signedOut')
        await capture(`${name} timed out`)

        await page.unroute(`${TempoId.url}${path}`)
        if (name === 'Sign in') return
        expect((await Playwright.run(page, { name })).state).toBe('fulfilled')
        await page.getByLabel('Code', { exact: true }).fill(await code(email))
      })

    await test.step('signs in with the code, which no request spent', async () => {
      const session = await Playwright.run(page, { name: 'Sign in' })

      expect(session).toMatchObject({ state: 'fulfilled', value: { email } })
      await expect(page.locator('#status')).toHaveText('signedIn')
      await capture('signed in')
    })
  })

  test.describe('passkeys', () => {
    test('registers a passkey account for a new user, then signs in with it, and sends OUSD', async ({
      authenticator,
      capture,
      code,
      email,
      page,
    }) => {
      const passkey = await Web.enroll(page, {
        authenticator,
        capture,
        code,
        email,
      })

      await test.step('signs in with the passkey after a sign-out, with no code and one assertion', async () => {
        await Playwright.run(page, { name: 'Sign out' })
        await expect(page.locator('#status')).toHaveText('signedOut')
        const before = await signed(authenticator)
        const session = await Playwright.run(page, {
          name: 'Sign in with a passkey',
        })

        expect(session).toMatchObject({
          state: 'fulfilled',
          value: {
            email,
            key: { account: passkey.account, chainId: Chain.chain.id },
            upgradeAvailable: false,
          },
        })
        expect(await signed(authenticator)).toBe(before! + 1)
        await expect(page.locator('#status')).toHaveText('signedIn')
        await expect(Playwright.frame(page)).toHaveCount(0)
        await capture('signed in with the passkey')
      })

      await test.step('sends OUSD from the passkey’s account with the access key', async () => {
        await Chain.fund({ address: passkey.account })

        await sent(page)
        await capture('sent')
      })
    })

    test('throws SupersededError with no passkey prompt and no assertion when a sign-out completes during the options request of a passkey sign-in', async ({
      authenticator,
      capture,
      code,
      email,
      page,
    }) => {
      await Web.enroll(page, {
        authenticator,
        capture,
        code,
        email,
      })
      const requests = ceremonies(page)
      const before = await signed(authenticator)
      // Holds the options response until the sign-out completes.
      const held = Promise.withResolvers<void>()
      await page.route(
        (url) =>
          url.origin === TempoId.url &&
          url.pathname === '/v1/auth/passkey/options',
        async (route) => {
          const response = await route.fetch()
          await held.promise
          await route.fulfill({ response })
        },
      )

      await test.step('rejects the sign-in that the sign-out overtook, before the ceremony', async () => {
        await Playwright.start(page, { name: 'Sign in with a passkey' })
        await expect.poll(() => requests.length).toBe(1)
        await Playwright.run(page, { name: 'Sign out' })
        held.resolve()
        const result = await Playwright.outcome(page, {
          name: 'Sign in with a passkey',
        })

        expect(result).toMatchObject({
          state: 'rejected',
          value: {
            message:
              'Another sign-in or a sign-out completed while this sign-in was pending. Sign in again.',
            name: 'Accounts.SupersededError',
          },
        })
        expect(requests).toEqual(['POST /v1/auth/passkey/options'])
        expect(await signed(authenticator)).toBe(before)
        await expect(page.locator('#status')).toHaveText('signedOut')
        await capture('rejected with no prompt')
      })
    })

    test('registers a passkey without an access key, whose account on the chain of the instance signs in with no upgrade, and sends OUSD', async ({
      capture,
      code,
      email,
      page,
    }) => {
      await test.step('signs in with an emailed code, which creates no account', async () => {
        await page.goto(Web.url({ clientId: Apps.web.clientIdSign }))
        const session = await Playwright.signIn_custom(page, {
          code,
          email,
          name: 'Sign in without an access key',
        })

        expect(session).toMatchObject({
          state: 'fulfilled',
          value: { account: null, email },
        })
        await capture('signed in without an account')
      })

      const { address } =
        await test.step('registers a passkey, and returns the address of its account', async () => {
          const registered = await Playwright.run(page, {
            name: 'Register a passkey',
          })

          expect(registered.state).toBe('fulfilled')
          await capture('registered a passkey')
          return registered.value as { address: `0x${string}` }
        })

      await test.step('signs in with the passkey, whose access key acts for that account', async () => {
        const session = await Playwright.run(page, {
          name: 'Sign in with a passkey',
        })

        expect(session).toMatchObject({
          state: 'fulfilled',
          value: {
            key: { account: address, chainId: Chain.chain.id },
            upgradeAvailable: false,
          },
        })
        await capture('signed in with the passkey')
      })

      await test.step('sends OUSD from the account with the access key', async () => {
        await Chain.fund({ address })

        await sent(page)
        await capture('sent')
      })
    })

    for (const user of ['new', 'returning'] as const)
      test(`throws SupersededError with no passkey prompt when a sign-out completes during the emailed-code sign-in of a ${user} user`, async ({
        authenticator,
        capture,
        code,
        email,
        page,
      }) => {
        if (user === 'returning') {
          await Web.enroll(page, { authenticator, capture, code, email })
          await Playwright.run(page, { name: 'Sign out everywhere' })
        } else await page.goto(url)
        await page.getByLabel('Email').fill(email)
        await Playwright.run(page, { name: 'Send code' })
        await page.getByLabel('Code', { exact: true }).fill(await code(email))
        const before = await authenticator.credentials()
        const requests = record(page)
        // Holds the sign-in's response until the sign-out completes.
        const held = Promise.withResolvers<void>()
        await page.route(
          `${TempoId.url}/v1/auth/code/verify`,
          async (route) => {
            const response = await route.fetch()
            await held.promise
            await route.fulfill({ response })
          },
        )

        await test.step('rejects the sign-in that the sign-out overtook, with no prompt', async () => {
          await Playwright.start(page, { name: 'Sign in' })
          await expect.poll(() => requests.length).toBe(1)
          await Playwright.run(page, { name: 'Sign out' })
          held.resolve()
          const result = await Playwright.outcome(page, { name: 'Sign in' })

          expect(result).toMatchObject({
            state: 'rejected',
            value: { name: 'Accounts.SupersededError' },
          })
          expect(requests).toEqual(['POST /v1/auth/code/verify'])
          // No passkey was created, and none signed.
          expect(await authenticator.credentials()).toEqual(before)
          await expect(page.locator('#status')).toHaveText('signedOut')
          await capture('rejected with no prompt')
        })
      })

    test('rejects a second passkey on an authenticator that holds the user’s passkey, and keeps the session', async ({
      authenticator,
      capture,
      code,
      email,
      page,
    }) => {
      const passkey = await Web.enroll(page, {
        authenticator,
        capture,
        code,
        email,
      })

      await test.step('rejects with an `InvalidStateError`, since the options exclude the passkey', async () => {
        const result = await Playwright.run(page, {
          name: 'Register a passkey',
        })

        expect(result).toMatchObject({
          state: 'rejected',
          value: {
            message:
              'The authenticator already holds a passkey of the user. Sign in with that passkey, or register on another authenticator.',
            name: 'InvalidStateError',
          },
        })
        expect(await authenticator.credentials()).toHaveLength(1)
        await capture('rejected the second passkey')
      })

      await test.step('keeps the session of the email', async () => {
        const session = await Playwright.run(page, { name: 'Session' })

        expect(session).toMatchObject({
          state: 'fulfilled',
          value: { email, key: { account: passkey.account } },
        })
        await expect(page.locator('#status')).toHaveText('signedIn')
        await capture('session of the email')
      })
    })

    test('signs in from the passkey button while an autofill sign-in waits, which ends the autofill', async ({
      authenticator,
      capture,
      code,
      email,
      page,
    }) => {
      const passkey = await Web.enroll(page, {
        authenticator,
        capture,
        code,
        email,
      })

      await test.step('starts an autofill sign-in, which waits for the user', async () => {
        await Playwright.run(page, { name: 'Sign out everywhere' })
        await expect(page.locator('#status')).toHaveText('signedOut')
        await authenticator.presence(false)
        await Promise.all([
          page.waitForResponse(
            (response) =>
              new URL(response.url()).pathname === '/v1/auth/passkey/options',
          ),
          Playwright.run(page, { name: 'Start an autofill sign-in' }),
        ])
        await capture('autofill waits')
      })

      await test.step('signs in from the button', async () => {
        await authenticator.presence(true)
        const session = await Playwright.run(page, {
          name: 'Sign in with a passkey',
        })

        expect(session).toMatchObject({
          state: 'fulfilled',
          value: { email, key: { account: passkey.account } },
        })
        await expect(page.locator('#status')).toHaveText('signedIn')
        await capture('signed in from the button')
      })

      await test.step('ends the autofill sign-in with an `AbortError`', async () => {
        const autofill = await Playwright.run(page, {
          name: 'Autofill sign-in',
        })

        expect(autofill).toMatchObject({
          state: 'rejected',
          value: { name: 'AbortError' },
        })
        await capture('autofill ended')
      })
    })

    test('requests the options of a passkey sign-in before the click, which then sends one request', async ({
      authenticator,
      capture,
      code,
      email,
      page,
    }) => {
      const passkey = await Web.enroll(page, {
        authenticator,
        capture,
        code,
        email,
      })
      const requests = ceremonies(page)

      await test.step('reports that the page’s origin and browser take a passkey', async () => {
        expect(
          await Playwright.run(page, { name: 'Passkey available' }),
        ).toEqual({ state: 'fulfilled', value: true })
        await capture('available')
      })

      await test.step('requests the options once the browser holds no session of Tempo ID', async () => {
        await Playwright.run(page, { name: 'Sign out everywhere' })
        await expect(page.locator('#status')).toHaveText('signedOut')
        const prepared = await Playwright.run(page, {
          name: 'Prepare a passkey sign-in',
        })

        expect(prepared).toEqual({
          state: 'fulfilled',
          value: { available: true },
        })
        // The earlier read answered `true`, so the handle resolves before its options request.
        await expect
          .poll(() => requests)
          .toEqual(['POST /v1/auth/passkey/options'])
        requests.splice(0)
        await capture('prepared')
      })

      await test.step('signs in with the prepared options, and sends OUSD', async () => {
        const session = await Playwright.run(page, {
          name: 'Sign in with the prepared passkey',
        })

        expect(session).toMatchObject({
          state: 'fulfilled',
          value: { email, key: { account: passkey.account } },
        })
        expect(requests).toEqual(['POST /v1/auth/passkey/verify'])
        await Chain.fund({ address: passkey.account })
        await sent(page)
        await capture('signed in and sent')
      })
    })

    for (const kind of ['duration', 'timestamp'] as const)
      test(`discards prepared options when the access key's ${kind} expires`, async ({
        authenticator,
        capture,
        code,
        email,
        page,
      }) => {
        await Web.enroll(page, { authenticator, capture, code, email })
        await Playwright.run(page, { name: 'Sign out everywhere' })
        await expect(page.locator('#status')).toHaveText('signedOut')
        await page.goto(
          Web.url({
            accessKey: {
              expiry:
                kind === 'duration' ? '5s' : Math.floor(Date.now() / 1000) + 12,
            },
            clientId: Apps.web.clientIdSign,
          }),
        )
        const requests = ceremonies(page)
        const before = await signed(authenticator)

        await test.step('waits for the requested access key to expire', async () => {
          const [response, prepared] = await Promise.all([
            page.waitForResponse(
              (response) =>
                response.request().method() === 'POST' &&
                response.url() ===
                  new URL('/v1/auth/passkey/options', TempoId.url).href,
            ),
            Playwright.run(page, { name: 'Prepare a passkey sign-in' }),
          ])
          snapshot(prepared.state, '"fulfilled"')
          snapshot(prepared.value.available, 'true')
          snapshot(response.ok(), 'true')
          const request = response.request().postDataJSON()
          const expiry = Number(
            request.continue.authorize.key_authorization.expiry,
          )
          snapshot(Number.isFinite(expiry), 'true')
          await expect
            .poll(() => Date.now(), { timeout: 20_000 })
            .toBeGreaterThanOrEqual(expiry * 1000)
          snapshot(requests.splice(0), '["POST /v1/auth/passkey/options"]')
          await capture('prepared access key expired')
        })

        await test.step('signs in only with a fresh expiry', async () => {
          const result = await Playwright.run(page, {
            name: 'Sign in with the prepared passkey',
          })
          if (kind === 'duration') {
            snapshot(result.state, '"fulfilled"')
            snapshot(result.value.email === email, 'true')
            snapshot(
              requests,
              '["POST /v1/auth/passkey/options","POST /v1/auth/passkey/verify"]',
            )
            expect(await signed(authenticator)).toBeGreaterThan(before!)
          } else {
            snapshot(result.state, '"rejected"')
            snapshot(result.value.reason, '"expiry_passed"')
            snapshot(requests, '[]')
            snapshot((await signed(authenticator)) === before, 'true')
          }
          await capture('sign-in result')
        })
      })

    test('offers every passkey after a sign-out that keeps the session of Tempo ID, also through a prepared sign-in', async ({
      authenticator,
      capture,
      code,
      email,
      page,
    }) => {
      const passkey = await Web.enroll(page, {
        authenticator,
        capture,
        code,
        email,
      })
      const allowed = offered(page)

      await test.step('offers every passkey at the sign-in after the sign-out', async () => {
        await Playwright.run(page, { name: 'Sign out' })
        await expect(page.locator('#status')).toHaveText('signedOut')
        const session = await Playwright.run(page, {
          name: 'Sign in with a passkey',
        })

        expect(session).toMatchObject({
          state: 'fulfilled',
          value: { email, key: { account: passkey.account } },
        })
        await expect.poll(() => allowed).toEqual(['all'])
        await capture('signed in with every passkey offered')
      })

      await test.step('offers every passkey at the prepared sign-in after the sign-out', async () => {
        await Playwright.run(page, { name: 'Sign out' })
        await expect(page.locator('#status')).toHaveText('signedOut')
        await Playwright.run(page, { name: 'Prepare a passkey sign-in' })
        const session = await Playwright.run(page, {
          name: 'Sign in with the prepared passkey',
        })

        expect(session).toMatchObject({
          state: 'fulfilled',
          value: { email, key: { account: passkey.account } },
        })
        await expect.poll(() => allowed).toEqual(['all', 'all'])
        await capture('signed in through the prepared sign-in')
      })

      await test.step('offers every passkey at a sign-in prepared before the sign-out', async () => {
        await expect(page.locator('#status')).toHaveText('signedIn')
        await Playwright.run(page, { name: 'Prepare a passkey sign-in' })
        await expect.poll(() => allowed).toEqual(['all', 'all', '1'])
        await Playwright.run(page, { name: 'Sign out' })
        await expect(page.locator('#status')).toHaveText('signedOut')
        const session = await Playwright.run(page, {
          name: 'Sign in with the prepared passkey',
        })

        expect(session).toMatchObject({
          state: 'fulfilled',
          value: { email, key: { account: passkey.account } },
        })
        await expect.poll(() => allowed).toEqual(['all', 'all', '1', 'all'])
        await capture(
          'signed in through a sign-in prepared before the sign-out',
        )
      })
    })

    test('rejects a passkey sign-in and a registration of an offline browser with server_error, then sends its request once the browser is online, also through a sign-in prepared offline', async ({
      authenticator,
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
      const requests = ceremonies(page)
      await page.goto(url)
      await expect(page.locator('#status')).toHaveText('signedOut')
      // The page loaded no script of the passkey flow, which the first call loads.
      await context.setOffline(true)

      await test.step('refuses the sign-in', async () => {
        expect(
          await Playwright.run(page, { name: 'Sign in with a passkey' }),
        ).toMatchObject(refused)
        await expect(page.locator('#status')).toHaveText('signedOut')
        await capture('sign-in refused')
      })

      await test.step('refuses the registration', async () => {
        expect(
          await Playwright.run(page, { name: 'Register a passkey' }),
        ).toMatchObject({
          state: 'rejected',
          value: {
            code: 'server_error',
            message:
              'The browser is offline, so the registration receives no response. Check the connection, then try again.',
            name: 'Accounts.RequestError',
            status: 0,
          },
        })
        await capture('registration refused')
      })

      await test.step('prepares a sign-in with no uncaught error, and refuses it', async () => {
        expect(
          await Playwright.run(page, { name: 'Prepare a passkey sign-in' }),
        ).toEqual({ state: 'fulfilled', value: { available: false } })
        expect(
          await Playwright.run(page, {
            name: 'Sign in with the prepared passkey',
          }),
        ).toMatchObject(refused)
        // The browser logs only the loads that failed offline.
        expect(
          errors
            .splice(0)
            .filter((error) => !error.includes('ERR_INTERNET_DISCONNECTED')),
        ).toEqual([])
        expect(requests).toEqual([])
        await capture('prepared sign-in refused')
      })

      await test.step('requests the options of each sign-in once the browser is online', async () => {
        await context.setOffline(false)
        // Without a passkey, each ceremony ends as a closed prompt.
        expect(await authenticator.credentials()).toEqual([])

        for (const name of [
          'Sign in with the prepared passkey',
          'Sign in with a passkey',
        ]) {
          requests.splice(0)
          expect(await Playwright.run(page, { name })).toMatchObject({
            state: 'rejected',
            value: closed,
          })
          expect(requests).toEqual(['POST /v1/auth/passkey/options'])
        }
        await capture('requested online')
      })
    })

    test('rejects a passkey sign-in that the authenticator refuses, then signs in once it verifies the user', async ({
      authenticator,
      capture,
      code,
      email,
      page,
    }) => {
      await page.goto(url)

      await test.step('rejects on an authenticator that holds no passkey', async () => {
        const session = await Playwright.run(page, {
          name: 'Sign in with a passkey',
        })

        expect(session).toMatchObject({ state: 'rejected', value: closed })
        await expect(page.locator('#status')).toHaveText('signedOut')
        await capture('no passkey')
      })

      const passkey = await Web.enroll(page, {
        authenticator,
        capture,
        code,
        email,
      })

      await test.step('rejects while the authenticator does not verify the user, as a dismissed prompt does', async () => {
        await Playwright.run(page, { name: 'Sign out' })
        await expect(page.locator('#status')).toHaveText('signedOut')
        const before = await signed(authenticator)
        await authenticator.verifies(false)
        const session = await Playwright.run(page, {
          name: 'Sign in with a passkey',
        })

        expect(session).toMatchObject({ state: 'rejected', value: closed })
        expect(await signed(authenticator)).toBe(before)
        expect(await Playwright.run(page, { name: 'Session' })).toEqual({
          state: 'fulfilled',
          value: null,
        })
        await capture('dismissed')
      })

      await test.step('signs in once the authenticator verifies the user', async () => {
        await authenticator.verifies(true)
        const session = await Playwright.run(page, {
          name: 'Sign in with a passkey',
        })

        expect(session).toMatchObject({
          state: 'fulfilled',
          value: { email, key: { account: passkey.account } },
        })
        await capture('signed in')
      })
    })

    for (const [authorization, switched] of [
      ['inline', false],
      ['inline', true],
      ['separate', false],
      ['separate', true],
    ] as const) {
      test(`closes the access key prompt of the ${authorization} authorization after the session user ${switched ? 'changes' : 'stays the same'}`, async ({
        authenticator,
        capture,
        code,
        email,
        page,
      }) => {
        await Web.enroll(page, { authenticator, capture, code, email })
        await page.reload()
        await expect(page.locator('#status')).toHaveText('signedIn')
        const original = await Playwright.run(page, { name: 'Session' })

        await page.route(`${TempoId.url}/v1/auth/passkey/options`, (route) => {
          const body = route.request().postDataJSON()
          const { authorize } = body.continue
          // An app-only sign-in returns signed_in, so the SDK posts its authorization separately.
          // For the inline route, a witness asks Tempo ID for a second assertion instead.
          if (authorization === 'separate')
            body.continue = { client_id: authorize.client_id, type: 'app' }
          else authorize.key_authorization.witness = `0x${'11'.repeat(32)}`
          return route.continue({ postData: JSON.stringify(body) })
        })
        await page.route(
          `${TempoId.url}/v1/auth/passkey/verify`,
          async (route) => {
            await authenticator.presence(false)
            await route.continue()
          },
        )

        // Both ceremonies run in Chromium. Give the second native request a cancel signal so
        // the test can leave it open across a sign-in and then dismiss it.
        await page.evaluate(() => {
          const get = navigator.credentials.get.bind(navigator.credentials)
          let count = 0
          navigator.credentials.get = (options) => {
            if (++count !== 2) return get(options)
            const controller = new AbortController()
            window.addEventListener('close-passkey', () => controller.abort(), {
              once: true,
            })
            const pending = get({ ...options, signal: controller.signal })
            document.documentElement.dataset.passkey = 'pending'
            return pending
          }
        })
        const name = switched
          ? 'Sign in with the prepared passkey'
          : 'Sign in with a passkey'
        await test.step('verifies the sign-in passkey and opens the access key prompt', async () => {
          if (switched)
            expect(
              (
                await Playwright.run(page, {
                  name: 'Prepare a passkey sign-in',
                })
              ).state,
            ).toBe('fulfilled')
          await Playwright.start(page, { name })
          await expect(page.locator('html')).toHaveAttribute(
            'data-passkey',
            'pending',
          )
          await capture('access key prompt pending')
        })

        const kept = switched
          ? await test.step('signs another user in while the prompt is open', async () => {
              const other = email.replace('@', '+other@')
              const session = await Playwright.signIn_custom(page, {
                code,
                email: other,
                name: 'Sign in without an access key',
              })
              expect(session).toMatchObject({
                state: 'fulfilled',
                value: { email: other },
              })
              await capture('session switched')
              return session
            })
          : original

        await test.step('dismisses the prompt and keeps the current session', async () => {
          await page.evaluate(() =>
            window.dispatchEvent(new Event('close-passkey')),
          )
          expect(await Playwright.outcome(page, { name })).toMatchObject({
            state: 'rejected',
            value: switched
              ? { name: 'Accounts.RequestError', reason: 'webauthn_required' }
              : closed,
          })
          expect(await Playwright.run(page, { name: 'Session' })).toEqual(kept)
          await capture('current session kept')
        })
      })
    }

    test('registers a passkey for the user of the session, not with the options of a sign-in whose user another tab replaced', async ({
      authenticator,
      capture,
      code,
      context,
      email,
      page,
    }) => {
      await Web.enroll(page, { authenticator, capture, code, email })
      const other = email.replace('@', '+other@')

      await test.step('receives the registration options with the next sign-in', async () => {
        await Playwright.run(page, { name: 'Sign out everywhere' })
        await expect(page.locator('#status')).toHaveText('signedOut')
        const session = await Playwright.signIn_custom(page, {
          code,
          email,
          name: 'Sign in for a passkey registration',
        })
        expect(session).toMatchObject({
          state: 'fulfilled',
          value: { email, registration: true },
        })
        await capture('received the options')
      })

      await test.step('signs another user in, in a second tab', async () => {
        const second = await context.newPage()
        await second.goto(url)
        await Playwright.run(second, { name: 'Sign out everywhere' })
        const session = await Playwright.signIn_custom(second, {
          code,
          email: other,
        })
        expect(session).toMatchObject({
          state: 'fulfilled',
          value: { email: other },
        })
        await capture('signed another user in', second)
        await second.close()
      })

      await test.step('requests the options of the other user, and registers the passkey', async () => {
        await expect
          .poll(async () => {
            const session = await Playwright.run(page, { name: 'Session' })
            return session.value?.email
          })
          .toBe(other)
        // Tempo ID excludes the user's passkeys, so the authenticator drops them first.
        const passkeys = await authenticator.credentials()
        await page.evaluate(
          (ids) =>
            Promise.all(
              ids.map((credentialId) =>
                PublicKeyCredential.signalUnknownCredential({
                  credentialId,
                  rpId: 'localhost',
                }),
              ),
            ),
          passkeys.map(({ id }) =>
            Buffer.from(id, 'base64').toString('base64url'),
          ),
        )
        await expect.poll(() => authenticator.credentials()).toEqual([])
        const requests: string[] = []
        page.on('request', (request) => {
          const { origin, pathname } = new URL(request.url())
          if (
            origin === TempoId.url &&
            pathname.startsWith('/v1/account/passkey')
          )
            requests.push(`${request.method()} ${pathname}`)
        })
        const passkey = await Playwright.run(page, {
          name: 'Register a passkey',
        })

        expect(passkey).toMatchObject({ state: 'fulfilled' })
        expect(requests).toEqual([
          'POST /v1/account/passkey/options',
          'POST /v1/account/passkey/verify',
        ])
        expect(await authenticator.credentials()).toHaveLength(1)
        await capture('registered the passkey')
      })
    })

    test('refuses a passkey registration with an access key for an app without `tempo-id:sign`', async ({
      authenticator,
      capture,
      code,
      email,
      errors,
      page,
    }) => {
      // The app's own form creates no passkey account for an app without `tempo-id:sign`, so the
      // dialog's sign-in creates it, and the custom page restores the session.
      const key = await Web.enter_dialog(page, { capture, code, email })
      await page.goto(Web.url())
      await expect(page.locator('#status')).toHaveText('signedIn')

      await test.step('rejects with the refusal’s reason, and keeps the session', async () => {
        const passkey = await Playwright.run(page, {
          name: 'Register a passkey with an access key',
        })

        expect(passkey).toMatchObject({
          state: 'rejected',
          value: {
            code: 'unauthorized_client',
            name: 'Accounts.RequestError',
            reason: 'passkey_register_not_permitted',
            status: 403,
          },
        })
        expect(errors.splice(0)).toEqual([Web.consoleErrors[403]])
        // The authenticator holds only the passkey of the sign-in.
        expect(await authenticator.credentials()).toHaveLength(1)
        const session = await Playwright.run(page, { name: 'Session' })
        expect(session.value.key).toEqual(key)
        await capture('refused')
      })
    })

    test('throws SupersededError with no creation prompt and no verify request when a sign-out completes during the options request of a passkey registration', async ({
      authenticator,
      capture,
      code,
      email,
      page,
    }) => {
      await Web.enter(page, {
        capture,
        clientId: Apps.web.clientIdSign,
        code,
        email,
      })
      const requests: string[] = []
      page.on('request', (request) => {
        const { origin, pathname } = new URL(request.url())
        if (
          origin === TempoId.url &&
          pathname.startsWith('/v1/account/passkey')
        )
          requests.push(`${request.method()} ${pathname}`)
      })
      // Holds the options response until the sign-out completes.
      const held = Promise.withResolvers<void>()
      await page.route(
        (url) =>
          url.origin === TempoId.url &&
          url.pathname === '/v1/account/passkey/options',
        async (route) => {
          const response = await route.fetch()
          await held.promise
          await route.fulfill({ response })
        },
      )

      await test.step('rejects the registration that the sign-out overtook, before the creation', async () => {
        await Playwright.start(page, {
          name: 'Register a passkey with an access key',
        })
        await expect.poll(() => requests.length).toBe(1)
        await Playwright.run(page, { name: 'Sign out' })
        held.resolve()
        const result = await Playwright.outcome(page, {
          name: 'Register a passkey with an access key',
        })

        expect(result).toMatchObject({
          state: 'rejected',
          value: { name: 'Accounts.SupersededError' },
        })
        expect(requests).toEqual(['POST /v1/account/passkey/options'])
        // The authenticator holds only the passkey of the sign-in.
        expect(await authenticator.credentials()).toHaveLength(1)
        await expect(page.locator('#status')).toHaveText('signedOut')
        await capture('rejected with no prompt')
      })
    })
  })

  test.describe('app whose first account is a passkey', () => {
    test('registers a passkey account at the sign-in of a new user, which Tempo ID does not upgrade', async ({
      authenticator,
      capture,
      code,
      email,
      errors,
      page,
    }) => {
      const account =
        await test.step('signs in with the code, and registers the passkey that signs the access key', async () => {
          await page.goto(Web.url({ clientId: Apps.web.clientIdPasskey }))
          const session = await Playwright.signIn_custom(page, { code, email })

          expect(session).toMatchObject({
            state: 'fulfilled',
            value: {
              email,
              key: { chainId: Chain.chain.id },
              upgradeAvailable: false,
            },
          })
          const account: `0x${string}` = session.value.key.account
          // The registration signs once, and the proof of the access key once more.
          expect(await signed(authenticator)).toBe(2)
          expect(await Playwright.run(page, { name: 'Account' })).toEqual({
            state: 'fulfilled',
            value: { address: account, owner: 'webAuthn' },
          })
          await capture('signed in')
          return account
        })

      await test.step('sends OUSD from the passkey’s account with the access key', async () => {
        await Chain.fund({ address: account })

        await sent(page)
        await capture('sent')
      })

      await test.step('rejects an upgrade of the account, since the chain holds no configurable accounts', async () => {
        const upgraded = await Playwright.run(page, {
          name: 'Upgrade the account',
        })

        expect(upgraded).toMatchObject({
          state: 'rejected',
          value: {
            code: 'invalid_request',
            name: 'Accounts.RequestError',
            reason: 'configurable_accounts_disabled',
            status: 400,
          },
        })
        expect(errors.splice(0)).toEqual([Web.consoleErrors[400]])
        expect(await Playwright.run(page, { name: 'Account' })).toEqual({
          state: 'fulfilled',
          value: { address: account, owner: 'webAuthn' },
        })
        await capture('not upgraded')
      })
    })
  })
})
