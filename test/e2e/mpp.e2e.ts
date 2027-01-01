/**
 * Tests the MPP page of the web test app: the payments that the session's access key signs for the
 * routes of the MPP test app, a merchant that answers a request without a payment with a 402
 * challenge. The cases cover a charge that the merchant broadcasts and one that the page
 * broadcasts, a proof of the account, the maximum of a call, which rejects before a signature, a
 * charge above the limit of the access key, which Tempo ID's payment page pays from the account, a
 * charge whose challenge follows another tab's sign-out, a backend's charge after a reverted charge
 * that registered the access key, and one
 * in each mode whose transaction waits for its fill at a sign-out, which reject too, the screen for
 * a charge above the limit that remains, a session that pays each request with a voucher of one
 * channel, and a subscription that the merchant charges after one approval. Each case reads the
 * payment in the transaction that the receipt names.
 * @module
 */
import type { Page } from '@playwright/test'
import { Accounts, Session, Store } from 'accounts'
import { mpp } from 'accounts/mpp'
import { viem } from 'accounts/plugins'
import { Challenge, Credential } from 'mppx'
import { Mppx, Store as MppxStore, tempo } from 'mppx/server'
import { Methods } from 'mppx/tempo'
import { Address, Secp256k1 } from 'ox'
import { KeyAuthorization, TxEnvelopeTempo } from 'ox/tempo'
import { createClient, http, parseUnits } from 'viem'
import { Account, Actions } from 'viem/tempo'
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts'
import * as Apps from '../Apps.js'
import * as Chain from '../Chain.js'
import * as Playwright from '../Playwright.js'
import { expect, test } from '../Playwright.js'
import * as Web from '../Web.js'

/** The amount of each route, in the base units of OUSD. */
const amounts = {
  charge: parseUnits(Apps.mpp.amounts.charge, 6),
  chargeLarge: parseUnits(Apps.mpp.amounts.chargeLarge, 6),
  chargeMedium: parseUnits(Apps.mpp.amounts.chargeMedium, 6),
  session: parseUnits(Apps.mpp.amounts.session, 6),
  sessionDeposit: parseUnits(Apps.mpp.amounts.sessionDeposit, 6),
  subscription: parseUnits(Apps.mpp.amounts.subscription, 6),
}

/** The content of each route, which the merchant returns for a payment. */
const content = {
  charge: { fortune: 'Your code compiles on the first try.' },
  proof: { proven: true },
  session: { content: 'Paid with a voucher.' },
  subscription: { fortune: 'Your next build is green.' },
}

/** More than the fee of one transaction of the suite, in the base units of OUSD: 0.02. */
const fee = 20_000n

/** The merchant's account, which receives each payment. */
const payee = privateKeyToAddress(Apps.mpp.payee)

/** The time that a payment takes at most, in milliseconds: its transaction adds a block or two. */
const timeout = 30_000

/** Returns the OUSD of `address` on the node. */
function balance(address: `0x${string}`) {
  return Chain.balance({ address, token: Chain.ousd })
}

/**
 * Asserts that `errors` holds only the console error of a 402 challenge, which the browser logs for
 * each payment, and removes them.
 */
function challenged(errors: string[]) {
  expect(
    errors.splice(0).filter((error) => !error.includes('status of 402')),
  ).toEqual([])
}

/** pathUSD, a dev genesis token that the faucet drips, which each backend charge pays in. */
const pathUsd = '0x20c0000000000000000000000000000000000000'

/**
 * Returns a backend's session for the Tempo Account of `owner`, whose access key the owner
 * authorizes with `limit` of pathUSD for an hour, as a sign-in at Tempo ID returns it. Without
 * `limit`, the access key has no limits.
 */
function backendSession(options: {
  limit?: bigint | undefined
  owner: `0x${string}`
}) {
  const { limit, owner } = options
  const privateKey = Secp256k1.randomPrivateKey()
  const authorization = KeyAuthorization.from({
    address: Address.fromPublicKey(Secp256k1.getPublicKey({ privateKey })),
    chainId: BigInt(Chain.chain.id),
    expiry: Math.floor(Date.now() / 1000) + 3600,
    ...(limit === undefined ? {} : { limits: [{ limit, token: pathUsd }] }),
    type: 'secp256k1',
  })
  const signature = Secp256k1.sign({
    payload: KeyAuthorization.getSignPayload(authorization),
    privateKey: owner,
  })
  return Session.from({
    accessKey: {
      account: privateKeyToAddress(owner),
      chainId: Chain.chain.id,
      keyAuthorization: KeyAuthorization.toRpc(
        KeyAuthorization.from(authorization, { signature }),
      ),
      privateKey,
    },
    accessToken: 'access-token',
    expiresAt: Date.now() + 3_600_000,
    user: { email: 'user@example.org', id: 'user_1' },
  })
}

/**
 * Returns the `fetch` of a merchant that charges the amount of each request's path in pathUSD to
 * `recipient`, and broadcasts each charge's transaction on the node. A paid request of the amount
 * `together` waits until a second one arrives, so both fill before either broadcasts.
 */
function merchant(options: {
  recipient: `0x${string}`
  together?: string | undefined
}) {
  // The paid requests of the amount `together` that wait for the second one.
  const waiting: (() => void)[] = []
  const payment = Mppx.create({
    methods: [
      tempo.charge({
        chainId: Chain.chain.id,
        currency: pathUsd,
        getClient: () =>
          createClient({ chain: Chain.chain, transport: http(Chain.rpcUrl) }),
        recipient: options.recipient,
        store: MppxStore.memory(),
      }),
    ],
    realm: 'merchant.test',
    secretKey: crypto.randomUUID(),
  })
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const amount = new URL(request.url).pathname.slice(1)
    if (amount === options.together && request.headers.has('authorization')) {
      const { promise, resolve } = Promise.withResolvers<void>()
      waiting.push(resolve)
      if (waiting.length === 2)
        for (const release of waiting.splice(0)) release()
      await promise
    }
    const result = await payment.tempo.charge({ amount })(request)
    if (result.status === 402) return result.challenge
    return result.withReceipt(new Response('paid'))
  }) as typeof globalThis.fetch
}

/**
 * Returns the payer of a backend's session, with a merchant that broadcasts the charges of 0.6
 * only once two of them arrive.
 */
function backendPayer(options: {
  /** Who broadcasts a charge's transaction. Defaults to the merchant, `'pull'`. */
  mode?: 'pull' | 'push' | undefined
  session: Session.Session
}) {
  const accounts = Accounts.create({
    chain: Chain.chain.id,
    clientId: 'https://app.example.com',
    plugins: [
      viem({ transport: http(Chain.rpcUrl) }),
      mpp({
        fetch: merchant({
          recipient: privateKeyToAddress(generatePrivateKey()),
          together: '0.6',
        }),
        mode: options.mode,
      }),
    ],
    store: Store.memory(),
  })
  return accounts.mpp({ session: options.session })
}

/** Shows each outcome of a backend's charges on `page`, so a capture holds it. */
async function show(page: Page, outcomes: readonly string[]) {
  await page.setContent(
    `<ul>${outcomes.map((value) => `<li>${value.replaceAll('<', '&lt;')}</li>`).join('')}</ul>`,
  )
}

/**
 * Pays two charges of 0.6 at once, and returns the status or the error of each, sorted.
 */
async function together(payer: { fetch: typeof globalThis.fetch }) {
  const outcomes = await Promise.allSettled(
    [0, 1].map(() =>
      payer
        .fetch('https://merchant.test/0.6')
        .then((response) => response.status),
    ),
  )
  return outcomes
    .map((outcome) =>
      outcome.status === 'fulfilled'
        ? String(outcome.value)
        : `${(outcome.reason as Error).name}: ${(outcome.reason as Error).message}`,
    )
    .sort()
}

/** Runs the control `name` of the MPP page, and returns what its payment returned or threw. */
function pay(page: Page, name: string) {
  return Playwright.run(page, { name, timeout })
}

test.describe('mpp', () => {
  // A session opens and closes a channel, and a subscription waits for its next period.
  test.setTimeout(120_000)

  test.describe('charge', () => {
    test('pays a charge that the merchant broadcasts, one that the page broadcasts, and proves the account', async ({
      capture,
      code,
      email,
      errors,
      page,
    }) => {
      const key = await Web.enter_dialog(page, {
        capture,
        code,
        email,
        path: Apps.web.paths.mpp,
      })

      await test.step('pays 0.01 OUSD with a transaction that the merchant broadcasts', async () => {
        const paid = await pay(page, 'Pay a charge')

        expect(paid).toMatchObject({
          state: 'fulfilled',
          value: {
            body: content.charge,
            receipt: { method: 'tempo', status: 'success' },
            status: 200,
          },
        })
        expect(
          await Chain.transfers({ hash: paid.value.receipt.reference }),
        ).toContainEqual({
          amount: amounts.charge,
          from: key.account,
          to: payee,
        })
        await capture('paid in pull mode')
      })

      await test.step('pays 0.01 OUSD with a transaction that the page broadcasts', async () => {
        const first = await Playwright.outcome(page, { name: 'Pay a charge' })
        const paid = await pay(page, 'Pay a charge in push mode')

        expect(paid).toMatchObject({
          state: 'fulfilled',
          value: {
            body: content.charge,
            receipt: { method: 'tempo', status: 'success' },
            status: 200,
          },
        })
        expect(paid.value.receipt.reference).not.toBe(
          first.value.receipt.reference,
        )
        expect(
          await Chain.transfers({ hash: paid.value.receipt.reference }),
        ).toContainEqual({
          amount: amounts.charge,
          from: key.account,
          to: payee,
        })
        await capture('paid in push mode')
      })

      await test.step('proves the account with a signature of the access key, which moves nothing', async () => {
        const before = await balance(key.account)
        const proven = await pay(page, 'Prove the account')

        expect(proven).toMatchObject({
          state: 'fulfilled',
          value: { body: content.proof, status: 200 },
        })
        expect(await balance(key.account)).toBe(before)
        await capture('proven')
      })

      challenged(errors)
    })

    test('rejects a charge above the maximum of the call before a signature, and pays one above the limit of the access key on the payment page', async ({
      capture,
      code,
      email,
      errors,
      page,
    }) => {
      const key = await Web.enter_dialog(page, {
        capture,
        code,
        email,
        path: Apps.web.paths.mpp,
      })
      const before = await balance(key.account)

      await test.step('rejects a charge of 0.01 OUSD for a call with a maximum of 0.001', async () => {
        const paid = await pay(page, 'Pay a charge with a maximum of 0.001')

        expect(paid).toMatchObject({
          state: 'rejected',
          value: { name: 'mpp.MaxAmountError' },
        })
        expect(await balance(key.account)).toBe(before)
        await capture('above the maximum')
      })

      await test.step('shows the payment page for a charge of 150 OUSD with an access key of a limit of 100, and rejects the charge on Reject', async () => {
        await Playwright.start(page, { name: 'Pay the large charge' })
        const payment = await Playwright.payment(await Playwright.dialog(page))

        await expect(payment.pay).toHaveText('Pay $150.00')
        await capture('payment page')
        await payment.reject.click()
        const paid = await Playwright.outcome(page, {
          name: 'Pay the large charge',
          timeout,
        })

        expect(paid).toMatchObject({
          state: 'rejected',
          value: { code: 'access_denied', name: 'Accounts.RequestError' },
        })
        await Playwright.uncovered(page)
        expect(await balance(key.account)).toBe(before)
        await capture('rejected on the payment page')
      })

      await test.step('pays the charge of 150 OUSD on the payment page, from the account', async () => {
        await Playwright.start(page, { name: 'Pay the large charge' })
        const payment = await Playwright.payment(await Playwright.dialog(page))

        await payment.pay.click()
        const paid = await Playwright.outcome(page, {
          name: 'Pay the large charge',
          timeout,
        })

        expect(paid).toMatchObject({
          state: 'fulfilled',
          value: {
            body: content.charge,
            receipt: { method: 'tempo', status: 'success' },
            status: 200,
          },
        })
        await Playwright.uncovered(page)
        expect(
          await Chain.transfers({ hash: paid.value.receipt.reference }),
        ).toContainEqual({
          amount: amounts.chargeLarge,
          from: key.account,
          to: payee,
        })
        await capture('paid on the payment page')
      })

      await test.step('pays the charge of 0.01 OUSD with no maximum', async () => {
        const paid = await pay(page, 'Pay a charge')

        expect(paid).toMatchObject({
          state: 'fulfilled',
          value: { receipt: { status: 'success' }, status: 200 },
        })
        expect(await balance(key.account)).toBeLessThan(before)
        await capture('paid')
      })

      challenged(errors)
    })

    test('rejects a charge whose challenge follows a sign-out in another tab, before a signature', async ({
      capture,
      code,
      context,
      email,
      errors,
      page,
    }) => {
      const key = await Web.enter_dialog(page, {
        capture,
        code,
        email,
        path: Apps.web.paths.mpp,
      })
      const before = await balance(key.account)
      const tab = await context.newPage()
      await tab.goto(Web.url({ path: Apps.web.paths.mpp }))
      await expect(tab.locator('#status')).toHaveText('signedIn')

      // The merchant's challenge waits until the session ended. `credentials` holds whether each
      // request of the charge carries a credential.
      const credentials: boolean[] = []
      let release = () => {}
      const held = new Promise<void>((resolve) => (release = resolve))
      await context.route(`${Apps.mpp.url}/charge`, async (route) => {
        const headers = await route.request().allHeaders()
        credentials.push('authorization' in headers)
        await held
        await route.continue()
      })

      await test.step('rejects the charge of a request that waits for its challenge at the sign-out', async () => {
        await Playwright.start(page, { name: 'Pay a charge' })
        await expect.poll(() => credentials).toEqual([false])
        const signedOut = await Playwright.run(tab, { name: 'Sign out' })
        await expect(page.locator('#status')).toHaveText('signedOut')
        release()
        const paid = await Playwright.outcome(page, {
          name: 'Pay a charge',
          timeout,
        })

        expect(signedOut.state).toBe('fulfilled')
        expect(paid).toMatchObject({
          state: 'rejected',
          value: { name: 'Accounts.SignedOutError' },
        })
        expect(credentials).toEqual([false])
        expect(await balance(key.account)).toBe(before)
        await capture('signed out in the other tab', tab)
        await capture('rejected')
      })

      challenged(errors)
    })

    // The control of each mode of a charge: the merchant broadcasts in pull mode, the page in push mode.
    for (const { mode, name } of [
      { mode: 'pull', name: 'Pay a charge' },
      { mode: 'push', name: 'Pay a charge in push mode' },
    ] as const)
      test(`rejects a charge in ${mode} mode whose transaction waits for its fill at a sign-out, before a signature`, async ({
        capture,
        code,
        email,
        errors,
        page,
      }) => {
        const key = await Web.enter_dialog(page, {
          capture,
          code,
          email,
          path: Apps.web.paths.mpp,
        })
        const before = await balance(key.account)

        // The node's fill of the charge's transaction, which follows the challenge, waits until the
        // session ended. In push mode, Viem's action of the page signs after the fill. `credentials` holds whether each request of the charge carries a credential.
        const credentials: boolean[] = []
        const fills: string[] = []
        let release = () => {}
        const held = new Promise<void>((resolve) => (release = resolve))
        await page.route(`${Apps.mpp.url}/charge`, async (route) => {
          const headers = await route.request().allHeaders()
          credentials.push('authorization' in headers)
          await route.continue()
        })
        await page.route(Chain.rpcUrl, async (route) => {
          const body = route.request().postData() ?? ''
          if (body.includes('eth_fillTransaction')) {
            fills.push('eth_fillTransaction')
            await held
          }
          await route.continue()
        })

        await test.step('rejects the charge of a transaction that waits for its fill at the sign-out', async () => {
          await Playwright.start(page, { name })
          await expect.poll(() => fills).toEqual(['eth_fillTransaction'])
          const signedOut = await Playwright.run(page, { name: 'Sign out' })
          release()
          const paid = await Playwright.outcome(page, {
            name,
            timeout,
          })

          expect(signedOut.state).toBe('fulfilled')
          expect(paid).toMatchObject({
            state: 'rejected',
            value: { name: 'Accounts.SignedOutError' },
          })
          expect(credentials).toEqual([false])
          expect(await balance(key.account)).toBe(before)
          await capture('rejected')
        })

        challenged(errors)
      })

    test('requests a new access key for a charge above the limit that remains, and pays it', async ({
      capture,
      code,
      email,
      errors,
      page,
    }) => {
      const key = await Web.enter_dialog(page, {
        capture,
        code,
        email,
        name: 'Sign in with a limit of 5',
        path: Apps.web.paths.mpp,
      })

      await test.step('sends 4 OUSD within the limit of 5', async () => {
        const transfer = await Playwright.send(page, {
          amount: '4',
          to: privateKeyToAddress(generatePrivateKey()),
        })

        expect(transfer.state).toBe('fulfilled')
        await capture('sent within the limit')
      })

      await test.step('opens the sign-in for a new limit at a charge of 2 OUSD', async () => {
        await Playwright.start(page, { name: 'Pay the medium charge' })
        const frame = await Playwright.dialog(page)

        await expect(Playwright.grant(frame)).toContainText(['Spend $5'])
        await capture('new limit')
      })

      await test.step('pays the charge with the access key that the user approves', async () => {
        await Playwright.approve(await Playwright.dialog(page))
        const paid = await Playwright.outcome(page, {
          name: 'Pay the medium charge',
          timeout,
        })

        expect(paid).toMatchObject({
          state: 'fulfilled',
          value: {
            body: content.charge,
            receipt: { status: 'success' },
            status: 200,
          },
        })
        const session = await Playwright.run(page, { name: 'Session' })
        expect(session.value.key.id).not.toBe(key.id)
        expect(
          await Chain.transfers({ hash: paid.value.receipt.reference }),
        ).toContainEqual({
          amount: amounts.chargeMedium,
          from: key.account,
          to: payee,
        })
        await capture('paid')
      })

      challenged(errors)
    })
  })

  test.describe('backend', () => {
    test('rejects a charge with LimitError once a concurrent charge of the access key spent the limit', async ({
      capture,
      page,
    }) => {
      // A Worker or Node server pays the requests of one user in parallel with one access key. The
      // limit covers one charge of 0.6 after the first of 0.1. The merchant broadcasts neither
      // charge of 0.6 before both credentials arrive, so both fill and one reverts on the chain.
      const owner = generatePrivateKey()
      await Chain.fund({ address: privateKeyToAddress(owner) })
      const payer = backendPayer({
        session: backendSession({ limit: parseUnits('1', 6), owner }),
      })

      await test.step('pays a first charge of 0.1', async () => {
        expect((await payer.fetch('https://merchant.test/0.1')).status).toBe(
          200,
        )
        await show(page, ['200'])
        await capture('paid 0.1')
      })

      await test.step('pays two charges of 0.6 at once, and rejects the reverted one', async () => {
        const outcomes = await together(payer)
        await show(page, outcomes)
        expect(
          outcomes.map((value) =>
            value.replace(/limit of [\d.]+ left/, 'limit of <left> left'),
          ),
        ).toEqual([
          '200',
          `mpp.LimitError: The charge of 0.6 exceeds the access key's limit of <left> left for token ${pathUsd}. Sign in with an access key whose limit covers the charge.`,
        ])
        await capture('rejected with LimitError')
      })
    })

    test('rejects a charge in push mode with LimitError once its fee spends part of the limit', async ({
      capture,
      page,
    }) => {
      // The charge leaves one base unit of the limit, which the network fee in the same token exceeds,
      // so the transaction that the server broadcasts lands and reverts.
      const owner = generatePrivateKey()
      await Chain.fund({ address: privateKeyToAddress(owner) })
      const payer = backendPayer({
        mode: 'push',
        session: backendSession({ limit: parseUnits('1', 6), owner }),
      })

      await test.step('rejects a charge that leaves less than its fee with LimitError', async () => {
        const outcome = await payer
          .fetch('https://merchant.test/0.999999')
          .then(
            (response) => String(response.status),
            (error: Error) => error.name,
          )
        await show(page, [outcome])

        expect(outcome).toBe('mpp.LimitError')
        await capture('rejected with LimitError')
      })
    })

    test('rejects the deposit of a session above the limit with LimitError', async ({
      capture,
      page,
    }) => {
      const owner = generatePrivateKey()
      await Chain.fund({ address: privateKeyToAddress(owner) })
      const session = backendSession({ limit: parseUnits('1', 6), owner })
      // The merchant suggests a deposit of 2, which the node refuses before any credential.
      const challenge = Challenge.fromMethod(Methods.session, {
        id: 'deposit',
        realm: 'merchant.test',
        request: {
          amount: '0.01',
          chainId: Chain.chain.id,
          currency: pathUsd,
          decimals: 6,
          recipient: privateKeyToAddress(generatePrivateKey()),
          sessionProtocol: 'v2',
          suggestedDeposit: '2',
          unitType: 'request',
        },
      })
      const accounts = Accounts.create({
        chain: Chain.chain.id,
        clientId: 'https://app.example.com',
        plugins: [
          viem({ transport: http(Chain.rpcUrl) }),
          mpp({
            fetch: () =>
              Promise.resolve(
                new Response(null, {
                  headers: {
                    'WWW-Authenticate': Challenge.serialize(challenge),
                  },
                  status: 402,
                }),
              ),
          }),
        ],
        store: Store.memory(),
      })

      await test.step('rejects a deposit of 2 with LimitError, which names the limit of 1', async () => {
        const outcome = await accounts
          .mpp({ session })
          .session()
          .fetch('https://merchant.test/content')
          .then(
            (response) => String(response.status),
            (error: Error) => `${error.name}: ${error.message}`,
          )
        await show(page, [outcome])

        expect(outcome.toLowerCase()).toBe(
          `mpp.LimitError: The deposit of 2 exceeds the access key's limit of 1 left for token ${pathUsd}. Sign in with an access key whose limit covers the deposit.`.toLowerCase(),
        )
        await capture('rejected with LimitError')
      })
    })

    test('rejects a charge above the limit with AccessKeyRequiredError once the owner revokes the access key', async ({
      capture,
      page,
    }) => {
      const owner = generatePrivateKey()
      const address = privateKeyToAddress(owner)
      await Chain.fund({ address })
      const session = backendSession({ limit: parseUnits('0.5', 6), owner })
      const payer = backendPayer({ session })

      await test.step('pays a charge of 0.1, whose transaction registers the access key', async () => {
        const response = await payer.fetch('https://merchant.test/0.1')
        await show(page, [String(response.status)])

        expect(response.status).toBe(200)
        await capture('paid 0.1')
      })

      await test.step('rejects a charge of 1 with AccessKeyRequiredError after the revocation', async () => {
        await Actions.accessKey.revokeSync(
          createClient({
            account: Account.fromSecp256k1(owner),
            chain: Chain.chain,
            transport: http(Chain.rpcUrl),
          }),
          { accessKey: session.accessKey!.keyAuthorization.keyId! },
        )
        const outcome = await payer.fetch('https://merchant.test/1').then(
          (response) => String(response.status),
          (error: Error) => error.name,
        )
        await show(page, [outcome])

        expect(outcome).toBe('Accounts.AccessKeyRequiredError')
        await capture('rejected with AccessKeyRequiredError')
      })
    })

    test('attaches no key authorization to the charge after a charge whose transaction registered the access key and reverted', async ({
      capture,
      page,
    }) => {
      // The charge leaves one base unit of the limit, which the network fee in the same token exceeds,
      // so its transaction lands and reverts. The chain still applies its key authorization. The payer
      // refuses a charge of the whole limit before it signs.
      const owner = generatePrivateKey()
      await Chain.fund({ address: privateKeyToAddress(owner) })
      const session = backendSession({ limit: parseUnits('1', 6), owner })
      // The JSON-RPC methods that the payer sends to the node.
      const methods: string[] = []
      const charge = merchant({
        recipient: privateKeyToAddress(generatePrivateKey()),
      })
      // Whether the transaction of each credential carries the key authorization.
      const carried: boolean[] = []
      const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const header = new Request(input, init).headers.get('authorization')
        if (header) {
          const signed = Credential.deserialize<{ signature: `0x${string}` }>(
            header,
          ).payload.signature as TxEnvelopeTempo.Serialized
          carried.push(!!TxEnvelopeTempo.deserialize(signed).keyAuthorization)
        }
        return charge(input, init)
      }) as typeof globalThis.fetch
      const payer = Accounts.create({
        chain: Chain.chain.id,
        clientId: 'https://app.example.com',
        plugins: [
          viem({
            transport: http(Chain.rpcUrl, {
              async onFetchRequest(request) {
                const body = (await request.clone().json()) as
                  | { method: string }
                  | readonly { method: string }[]
                for (const entry of Array.isArray(body) ? body : [body])
                  methods.push(entry.method)
              },
            }),
          }),
          mpp({ fetch }),
        ],
        store: Store.memory(),
      }).mpp({ session })

      await test.step('rejects a charge that leaves less than its fee with LimitError, and the chain holds the access key', async () => {
        const outcome = await payer
          .fetch('https://merchant.test/0.999999')
          .then(
            (response) => String(response.status),
            (error: Error) => error.name,
          )
        await show(page, [outcome])

        expect(outcome).toBe('mpp.LimitError')
        // The transaction carried the key authorization, and the node holds the access key, where
        // it returns the zero address for one that it does not hold.
        expect(carried[0]).toBe(true)
        const metadata = await Chain.accessKey({
          accessKey: session.accessKey.keyAuthorization.keyId!,
          address: session.accessKey.account,
        })
        expect(metadata.isRevoked).toBe(false)
        expect(
          Address.isEqual(
            metadata.address,
            session.accessKey.keyAuthorization.keyId!,
          ),
        ).toBe(true)
        await capture('rejected with LimitError')
      })

      await test.step('pays a charge of 0.5 with one fill, which attaches no key authorization', async () => {
        carried.length = 0
        methods.length = 0
        const response = await payer.fetch('https://merchant.test/0.5')
        await show(page, [String(response.status)])

        expect(response.status).toBe(200)
        expect(carried).toEqual([false])
        // A fill that attaches the key authorization again fails with `KeyAlreadyExists`, and Viem
        // fills a second time.
        expect(
          methods.filter((method) => method === 'eth_fillTransaction'),
        ).toEqual(['eth_fillTransaction'])
        await capture('paid 0.5')
      })
    })

    test('attaches the key authorization of a new access key to one charge at a time across instances on one store', async ({
      capture,
      page,
    }) => {
      // The instances of a Node or Worker server's requests share one `Store.memory`. Each pays
      // its first charge with the same access key, which the chain does not hold yet. The node
      // keeps one transaction that carries the key authorization, so only one may carry it.
      const owner = generatePrivateKey()
      await Chain.fund({ address: privateKeyToAddress(owner) })
      const session = backendSession({ owner })
      const store = Store.memory()
      const recipient = privateKeyToAddress(generatePrivateKey())
      const charge = merchant({ recipient })
      // Whether the transaction of each credential carries the key authorization.
      const carried: boolean[] = []
      const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const header = new Request(input, init).headers.get('authorization')
        if (header) {
          const signed = Credential.deserialize<{ signature: `0x${string}` }>(
            header,
          ).payload.signature as TxEnvelopeTempo.Serialized
          carried.push(!!TxEnvelopeTempo.deserialize(signed).keyAuthorization)
        }
        return charge(input, init)
      }) as typeof globalThis.fetch
      const payers = [0, 1, 2].map(() =>
        Accounts.create({
          chain: Chain.chain.id,
          clientId: 'https://app.example.com',
          plugins: [viem({ transport: http(Chain.rpcUrl) }), mpp({ fetch })],
          store,
        }).mpp({ session }),
      )

      await test.step('pays one charge of 0.1 from each of three instances at once', async () => {
        const started = Date.now()
        const statuses = await Promise.all(
          payers.map(async (payer) => {
            const response = await payer.fetch('https://merchant.test/0.1')
            return response.status
          }),
        )
        const elapsed = Date.now() - started
        await show(page, statuses.map(String))

        expect(statuses).toEqual([200, 200, 200])
        expect(carried.filter(Boolean)).toEqual([true])
        await expect
          .poll(() => Chain.balance({ address: recipient, token: pathUsd }))
          .toBe(parseUnits('0.3', 6))
        // A dropped transaction holds its send for about 20 seconds.
        expect(elapsed).toBeLessThan(10_000)
        expect(
          await Chain.accessKey({
            accessKey: session.accessKey.keyAuthorization.keyId!,
            address: session.accessKey.account,
          }),
        ).toMatchObject({ isRevoked: false })
        await capture('paid from each instance')
      })
    })

    test('releases a canceled registration wait and pays the next charge on the shared store', async ({
      capture,
      page,
    }) => {
      const owner = generatePrivateKey()
      await Chain.fund({ address: privateKeyToAddress(owner) })
      const session = backendSession({ owner })
      const recipient = privateKeyToAddress(generatePrivateKey())
      const fetch = merchant({ recipient })
      const memory = Store.memory()
      const release = Promise.withResolvers<void>()
      const queued = Promise.withResolvers<AbortSignal>()
      // Hold the real store lock ahead of the canceled payment, so it cannot fill by chance.
      const waiting = Store.from({
        ...memory,
        lock(key, fn, options) {
          if (key.endsWith(':hold')) {
            void memory.lock!(key, () => release.promise)
            queued.resolve(options!.signal!)
          }
          return memory.lock!(key, fn, options)
        },
      })
      const payer = (store: Store.Store) =>
        Accounts.create({
          chain: Chain.chain.id,
          clientId: 'https://app.example.com',
          plugins: [viem({ transport: http(Chain.rpcUrl) }), mpp({ fetch })],
          store,
        }).mpp({ session })

      await test.step('cancels the queued charge before the store lock opens', async () => {
        const controller = new AbortController()
        const canceled = payer(waiting).fetch('https://merchant.test/0.6', {
          signal: controller.signal,
        })
        const result = Promise.allSettled([canceled])
        try {
          const lock = await queued.promise
          controller.abort()
          await expect.poll(() => lock.aborted).toBe(true)
          expect(await result).toMatchObject([
            { status: 'rejected', reason: controller.signal.reason },
          ])
        } finally {
          release.resolve()
        }
        await show(page, ['canceled'])
        await capture('canceled before filling')
      })

      await test.step('settles only the next charge on the chain', async () => {
        const response = await payer(memory).fetch('https://merchant.test/0.1')
        expect(response.status).toBe(200)
        await expect
          .poll(() => Chain.balance({ address: recipient, token: pathUsd }))
          .toBe(parseUnits('0.1', 6))
        await show(page, [String(response.status)])
        await capture('next charge paid')
      })
    })

    test("returns the endpoint's response for a reverted charge of an access key without limits", async ({
      capture,
      page,
    }) => {
      // Once a first charge registers the access key, the owner holds 1 pathUSD, so of two charges of
      // 0.6 at once, one lands and the other reverts for the balance. The access key has no limits,
      // so no limit refuses the charge.
      const owner = generatePrivateKey()
      await Chain.fund({ address: privateKeyToAddress(owner) })
      const payer = backendPayer({ session: backendSession({ owner }) })

      await test.step('pays a first charge of 0.1, and spends all but 1 pathUSD', async () => {
        expect((await payer.fetch('https://merchant.test/0.1')).status).toBe(
          200,
        )
        const held = await Chain.balance({
          address: privateKeyToAddress(owner),
          token: pathUsd,
        })
        await Chain.send({
          amount: held - parseUnits('1', 6),
          privateKey: owner,
          to: privateKeyToAddress(generatePrivateKey()),
          token: pathUsd,
        })
        await show(page, ['200'])
        await capture('paid 0.1')
      })

      await test.step("pays two charges of 0.6 at once, and returns the endpoint's response", async () => {
        const outcomes = await together(payer)
        await show(page, outcomes)
        expect(outcomes).toEqual(['200', '500'])
        await capture('returned 500')
      })
    })
  })

  test.describe('session', () => {
    test('pays each request with a voucher of one channel, and settles the channel at its close', async ({
      capture,
      code,
      email,
      errors,
      page,
    }) => {
      const key = await Web.enter_dialog(page, {
        capture,
        code,
        email,
        path: Apps.web.paths.mpp,
      })
      const before = await balance(key.account)

      await test.step('opens a channel at the first request, and pays it with a voucher', async () => {
        const opened = await pay(page, 'Pay with a session')

        expect(opened).toMatchObject({
          state: 'fulfilled',
          value: {
            body: content.session,
            receipt: {
              acceptedCumulative: String(amounts.session),
              status: 'success',
              units: 1,
            },
            status: 200,
          },
        })
        await capture('opened')
      })

      await test.step('pays a second request with a voucher of the same channel', async () => {
        const opened = await Playwright.outcome(page, {
          name: 'Pay with a session',
        })
        const paid = await pay(page, 'Pay with a session')

        expect(paid).toMatchObject({
          state: 'fulfilled',
          value: {
            body: content.session,
            receipt: {
              acceptedCumulative: String(2n * amounts.session),
              channelId: opened.value.receipt.channelId,
              spent: String(2n * amounts.session),
              status: 'success',
              units: 2,
            },
            status: 200,
          },
        })
        await capture('paid again')
      })

      await test.step('closes the channel, which pays the merchant the two requests', async () => {
        const closed = await pay(page, 'Close the session')

        expect(closed).toMatchObject({
          state: 'fulfilled',
          value: { receipt: { status: 'success' } },
        })
        const settled = await Chain.transfers({
          hash: closed.value.receipt.txHash,
        })
        expect(settled).toContainEqual(
          expect.objectContaining({ amount: 2n * amounts.session, to: payee }),
        )
        // The channel returns what the requests did not spend of the deposit.
        expect(settled).toContainEqual(
          expect.objectContaining({
            amount: amounts.sessionDeposit - 2n * amounts.session,
            to: key.account,
          }),
        )
        // The payer paid the two requests, and the fee of the channel's opening.
        const spent = before - (await balance(key.account))
        expect(spent).toBeGreaterThan(2n * amounts.session)
        expect(spent).toBeLessThan(2n * amounts.session + fee)
        await capture('closed')
      })

      challenged(errors)
    })
  })

  test.describe('subscription', () => {
    test('subscribes with one approval of the merchant’s access key, and the merchant charges the next period', async ({
      capture,
      code,
      email,
      errors,
      page,
    }) => {
      // The frame redeems the code of each request in the web message mode, and posts the token
      // response. Each entry states whether the response holds a refresh token.
      await page.addInitScript(() => {
        const posted: boolean[] = []
        ;(window as { posted?: boolean[] }).posted = posted
        window.addEventListener('message', (event) => {
          const data = event.data as {
            authorization?: { refresh_token?: unknown }
            type?: unknown
          } | null
          if (data?.type === 'tempo-id:embed.result')
            posted.push(typeof data.authorization?.refresh_token === 'string')
        })
      })
      const key = await Web.enter_dialog(page, {
        capture,
        code,
        email,
        path: Apps.web.paths.mpp,
      })
      const signedIn = await page.evaluate(
        () => (window as { posted?: boolean[] }).posted?.length ?? 0,
      )

      await test.step('shows the amount and the period of the merchant’s access key in the dialog', async () => {
        await Playwright.start(page, { name: 'Subscribe' })
        const frame = await Playwright.dialog(page)

        await expect(Playwright.grant(frame)).toContainText([
          'Spend $0.01 every 5 seconds',
        ])
        await capture('subscription')
      })

      const subscribed =
        await test.step('approves, which pays the first period', async () => {
          await Playwright.approve(await Playwright.dialog(page))
          const subscribed = await Playwright.outcome(page, {
            name: 'Subscribe',
            timeout,
          })

          expect(subscribed).toMatchObject({
            state: 'fulfilled',
            value: {
              body: content.subscription,
              receipt: {
                status: 'success',
                subscriptionId: expect.any(String),
              },
              status: 200,
            },
          })
          // The page's own access key stays, beside the merchant's.
          const session = await Playwright.run(page, { name: 'Session' })
          expect(session.value.key.id).toBe(key.id)
          // The approval asks for no refresh token, since the page keeps only the key authorization.
          expect(
            await page.evaluate(
              (start) =>
                (window as { posted?: boolean[] }).posted?.slice(start),
              signedIn,
            ),
          ).toEqual([false])
          expect(
            await Chain.transfers({ hash: subscribed.value.receipt.reference }),
          ).toContainEqual({
            amount: amounts.subscription,
            from: key.account,
            to: payee,
          })
          await capture('subscribed')
          return subscribed.value.receipt
        })

      await test.step('charges the next period from the merchant, with no approval', async () => {
        let renewed: { reference: `0x${string}` } | null = null
        // A period lasts five seconds on the node, and a period that has not ended charges nothing.
        await expect
          .poll(
            async () => {
              const response = await fetch(
                `${Apps.mpp.url}${Apps.mpp.paths.renew}`,
                {
                  body: JSON.stringify({
                    subscriptionId: subscribed.subscriptionId,
                  }),
                  headers: { 'content-type': 'application/json' },
                  method: 'POST',
                },
              )
              const body = (await response.json()) as {
                receipt: typeof renewed
              }
              return (renewed = body.receipt)
            },
            { timeout },
          )
          .not.toBeNull()

        expect(renewed!.reference).not.toBe(subscribed.reference)
        expect(
          await Chain.transfers({ hash: renewed!.reference }),
        ).toContainEqual({
          amount: amounts.subscription,
          from: key.account,
          to: payee,
        })
        await Playwright.uncovered(page)
        await capture('renewed')
      })

      challenged(errors)
    })
  })
})
