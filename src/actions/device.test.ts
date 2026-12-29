/**
 * Tests the parts of a claim through the device grant that run without Tempo ID: the claim that the
 * code request sends, the decoding of a pending claim, and the check of its transaction before the
 * owner key signs it, and the machine of the claim's submission. The grant against Tempo ID runs in Tempo ID's integration tests.
 * @module
 */
import { Base64, type Hex } from 'ox'
import { AccountConfig, TxEnvelopeTempo } from 'ox/tempo'
import { Account, Actions, Addresses } from 'viem/tempo'
import { describe, expect, test } from 'vite-plus/test'
import { createActor } from 'xstate'
import { getShortestPaths } from 'xstate/graph'
import * as Accounts from '../Accounts.js'
import * as Api from '../internal/Api.js'
import * as Claim from '../internal/Claim.js'
import * as DeviceActions from './device.js'
import { machines } from './device.js'

const owner = Account.fromSecp256k1(
  '0x5c6c8a8c1e1bf2d6f9c6f0e1d9a7b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4',
)

const account = Account.fromConfig({
  owners: [{ owner, weight: 1 }],
  salt: '0x0000000000000000000000000000000000000000000000000000000000000001',
  threshold: 1,
})

/** The passkey that the claim hands the account to. */
const passkey = '0x3333333333333333333333333333333333333333'

/** A code response with an interval of 200 milliseconds. */
const code = {
  device_code: 'device_1',
  expires_in: 60,
  interval: 0.2,
  user_code: 'ABCD-EFGH',
  verification_uri: 'https://id.tempo.xyz/device',
  verification_uri_complete: 'https://id.tempo.xyz/device?code=ABCD-EFGH',
}

/** An instance whose Tempo ID no request reaches, so a request fails with `server_error`. */
const auth = Accounts.from({
  clientId: 'cli:acme-example',
  url: 'http://127.0.0.1:9',
})

/**
 * The `authorizeKey` call that Tempo ID sends for the claim of `Claim.verify`'s tests, as recorded
 * bytes: the owner key, allowed any call without limits until 1767225600. Viem has no action that
 * builds the call, and precompile calls are never encoded here.
 */
const authorizeKey =
  '0x980a6025000000000000000000000000d73a9a3aacee8df5151f80a5f1d2bf5500191d8e00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000060000000000000000000000000000000000000000000000000000000006955b900000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000a0000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000000c000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000' as const

/** Returns the transaction of `claim`, as Tempo ID builds it, and the digest that the owner key signs. */
function transaction(
  claim: Claim.Claim,
  options: {
    authorization?: Hex.Hex | undefined
    calls?: ((calls: readonly Call[]) => readonly Call[]) | undefined
    digest?: Hex.Hex | undefined
    envelope?: Partial<TxEnvelopeTempo.TxEnvelopeTempo> | undefined
  } = {},
) {
  const config = AccountConfig.from(claim.config)
  const calls: Call[] = [
    {
      data: options.authorization ?? authorizeKey,
      to: Addresses.accountKeychain,
    },
    Actions.accounts.updateConfig.call({
      currentConfig: config,
      nextConfig: { owners: [{ owner: passkey, weight: 1 }], threshold: 1 },
    }),
  ]
  // Tempo ID's transaction expires 270 seconds after it builds it, with a fee of 0.02 USD at most.
  const envelope = TxEnvelopeTempo.from({
    calls: [...(options.calls ? options.calls(calls) : calls)],
    chainId: claim.chain,
    gas: 1_000_000n,
    maxFeePerGas: 20_000_000_000n,
    maxPriorityFeePerGas: 0n,
    nonce: 0n,
    validBefore: Math.floor(Date.now() / 1000) + 270,
    ...options.envelope,
  } as TxEnvelopeTempo.TxEnvelopeTempo)
  const digest = AccountConfig.getSignPayload({
    account: claim.account,
    config,
    payload: TxEnvelopeTempo.getSignPayload(envelope),
  })
  return {
    digest: options.digest ?? digest,
    transaction: TxEnvelopeTempo.serialize(envelope),
  }
}

type Call = { data: Hex.Hex; to: Hex.Hex; value?: bigint | undefined }

/** Returns the message and the reason of each refusal of `pendings`. */
async function refusals(
  pendings: readonly ReturnType<typeof transaction>[],
  claim: Claim.Claim,
) {
  const errors = await Promise.all(
    pendings.map(
      (pending) =>
        Claim.verify(pending, claim).catch(
          (error: unknown) => error,
        ) as Promise<Accounts.RequestError>,
    ),
  )
  return errors.map((error) => ({
    message: error.message,
    reason: error.reason,
  }))
}

describe('Claim.from', () => {
  test('returns the claim of the owner key with the permissions of `accessKey`, and its key authorization', async () => {
    const claimed = await Claim.from(auth, {
      accessKey: {
        expiry: 4102444800,
        limits: [{ limit: '5', token: 'ousd' }],
      },
      account,
    })

    expect(JSON.parse(Base64.toString(Claim.encode(claimed.claim)))).toEqual(
      Claim.toJson(claimed.claim),
    )
    expect(Claim.toJson(claimed.claim)).toMatchInlineSnapshot(`
      {
        "access_key": {
          "address": "0xd73A9A3AACee8Df5151F80a5F1D2bf5500191d8E",
          "expiry": 4102444800,
          "limits": [
            {
              "limit": "0x4c4b40",
              "token": "0x20c0000000000000000000006a37DA5C996874BE",
            },
          ],
          "scopes": [
            {
              "address": "0x20c0000000000000000000006a37DA5C996874BE",
              "selector": "0xa9059cbb",
            },
            {
              "address": "0x20c0000000000000000000006a37DA5C996874BE",
              "selector": "0x95777d59",
            },
            {
              "address": "0x4d50500000000000000000000000000000000000",
              "selector": "0xedc53b00",
            },
            {
              "address": "0x4d50500000000000000000000000000000000000",
              "selector": "0xdc48471e",
            },
          ],
        },
        "account": "0x5B281df0DB7d8b032038C9946c150dAa3dEC2BC8",
        "chain": 4217,
        "config": {
          "owners": [
            {
              "owner": "0xd73A9A3AACee8Df5151F80a5F1D2bf5500191d8E",
              "weight": 1,
            },
          ],
          "salt": "0x0000000000000000000000000000000000000000000000000000000000000001",
          "threshold": 1,
        },
      }
    `)
    expect({
      keyId: claimed.keyAuthorization.keyId,
      owner: claimed.owner.address,
    }).toEqual({ keyId: owner.address, owner: owner.address })
  })

  test('refuses an `accessKey` that names another access key', async () => {
    const error = (await Claim.from(auth, {
      accessKey: { expiry: '1d', publicKey: '0x04' } as never,
      account,
    }).catch((error: unknown) => error)) as Accounts.RequestError

    expect({
      message: error.message,
      reason: error.reason,
    }).toMatchInlineSnapshot(`
      {
        "message": "Conflicting options: \`accessKey\` names an access key, but a claim keeps the account owner key as its access key. Remove \`accessKey.account\`, \`accessKey.address\`, or \`accessKey.publicKey\`.",
        "reason": "invalid_claim",
      }
    `)
  })
})

describe('Actions.device.authorize', () => {
  test('throws `invalid_claim` before any request for an account of two owners', async () => {
    const error = (await DeviceActions.authorize(auth, {
      claim: Account.fromConfig({
        owners: [
          { owner, weight: 1 },
          {
            owner: Account.fromSecp256k1(
              '0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
            ),
            weight: 1,
          },
        ],
        salt: '0x0000000000000000000000000000000000000000000000000000000000000001',
        threshold: 1,
      }),
    }).catch((error: unknown) => error)) as Accounts.RequestError

    expect({
      message: error.message,
      reason: error.reason,
      status: error.status,
    }).toMatchInlineSnapshot(`
      {
        "message": "Invalid \`claim\`: the account must hold exactly one owner, as a local account. Pass \`Account.fromConfig({ owners: [{ owner: Account.fromSecp256k1(privateKey), weight: 1 }], salt, threshold: 1 })\`.",
        "reason": "invalid_claim",
        "status": 0,
      }
    `)
  })
})

describe('Actions.device.authorize.wait', () => {
  test('polls one interval after the code response, after a step of the wall clock', async () => {
    // The wall clock steps forward by 5 seconds after the code response, as an adjustment of the
    // host's clock does.
    let skipped = 0
    const requests: number[] = []
    const instance = Accounts.from({
      clientId: 'cli:acme-example',
      deviceCodeNow: () => Date.now() + skipped,
      fetch: (input) => {
        requests.push(performance.now())
        if (new URL(String(input)).pathname === '/device/code')
          return Promise.resolve(Response.json(code))
        return Promise.resolve(
          Response.json({ error: 'access_denied' }, { status: 400 }),
        )
      },
      url: 'https://id.tempo.xyz',
    })

    const device = await DeviceActions.authorize(instance, {
      accessKey: undefined,
    })
    skipped = 5_000
    const error = (await device
      .wait()
      .catch((error: unknown) => error)) as Accounts.RequestError

    expect(error.code).toMatchInlineSnapshot(`"access_denied"`)
    expect(requests[1]! - requests[0]! >= 200).toMatchInlineSnapshot(`true`)
  })

  test('polls one interval after a poll in flight, for a wait that starts while it is in flight', async () => {
    // Tempo ID holds the first poll open until the second wait starts.
    const polls: number[] = []
    let release: (() => void) | undefined
    const instance = Accounts.from({
      clientId: 'cli:acme-example',
      fetch: (input) => {
        if (new URL(String(input)).pathname === '/device/code')
          return Promise.resolve(Response.json(code))
        polls.push(performance.now())
        if (polls.length === 1)
          return new Promise<Response>((resolve) => {
            release = () =>
              resolve(
                Response.json(
                  { error: 'authorization_pending' },
                  { status: 400 },
                ),
              )
          })
        return Promise.resolve(
          Response.json({ error: 'access_denied' }, { status: 400 }),
        )
      },
      url: 'https://id.tempo.xyz',
    })
    const device = await DeviceActions.authorize(instance, {
      accessKey: undefined,
    })
    const controller = new AbortController()
    const first = device
      .wait({ signal: controller.signal })
      .catch((error: unknown) => error)
    await expect.poll(() => polls.length).toBe(1)

    controller.abort()
    const second = device.wait().catch((error: unknown) => error)
    release!()

    expect(((await first) as Error).name).toMatchInlineSnapshot(`"AbortError"`)
    expect(
      ((await second) as Accounts.RequestError).code,
    ).toMatchInlineSnapshot(`"access_denied"`)
    // The fetch records each poll just after the wait marks it, so the bound keeps a margin.
    expect(polls[1]! - polls[0]! >= 180).toMatchInlineSnapshot(`true`)
  })

  test('keeps the doubled interval of a failed poll, for a wait that follows an aborted one', async () => {
    // Tempo ID answers the first poll with a server error, and the first wait aborts while it waits
    // the doubled interval.
    const controller = new AbortController()
    const polls: number[] = []
    const instance = Accounts.from({
      clientId: 'cli:acme-example',
      fetch: (input) => {
        if (new URL(String(input)).pathname === '/device/code')
          return Promise.resolve(Response.json(code))
        polls.push(performance.now())
        if (polls.length > 1)
          return Promise.resolve(
            Response.json({ error: 'access_denied' }, { status: 400 }),
          )
        setTimeout(() => controller.abort(), 50)
        return Promise.resolve(
          Response.json({ error: 'server_error' }, { status: 503 }),
        )
      },
      url: 'https://id.tempo.xyz',
    })
    const device = await DeviceActions.authorize(instance, {
      accessKey: undefined,
    })

    const first = (await device
      .wait({ signal: controller.signal })
      .catch((error: unknown) => error)) as Error
    const second = (await device
      .wait()
      .catch((error: unknown) => error)) as Accounts.RequestError

    expect(first.name).toMatchInlineSnapshot(`"AbortError"`)
    expect(second.code).toMatchInlineSnapshot(`"access_denied"`)
    // The fetch records each poll just after the wait marks it, so the bound keeps a margin.
    expect(polls[1]! - polls[0]! >= 380).toMatchInlineSnapshot(`true`)
  })

  test('polls within 8 intervals of a failed poll after a long outage, so an approval after it signs in soon', async () => {
    // Tempo ID answers no poll of the outage, and the first poll after it.
    const polls: number[] = []
    const instance = Accounts.from({
      clientId: 'cli:acme-example',
      fetch: (input) => {
        if (new URL(String(input)).pathname === '/device/code')
          return Promise.resolve(Response.json({ ...code, interval: 0.05 }))
        polls.push(performance.now())
        if (polls.length <= 5)
          return Promise.reject(new TypeError('fetch failed'))
        return Promise.resolve(
          Response.json({ error: 'access_denied' }, { status: 400 }),
        )
      },
      url: 'https://id.tempo.xyz',
    })
    const device = await DeviceActions.authorize(instance, {
      accessKey: undefined,
    })

    const error = (await device
      .wait()
      .catch((error: unknown) => error)) as Accounts.RequestError
    const wait = polls[5]! - polls[4]!

    expect(error.code).toMatchInlineSnapshot(`"access_denied"`)
    // 8 intervals are 400 milliseconds. A wait that doubles without a limit reaches 1,600.
    expect({ backsOff: wait >= 380, limited: wait < 1_000 })
      .toMatchInlineSnapshot(`
      {
        "backsOff": true,
        "limited": true,
      }
    `)
  })

  test.each([
    { answer: { error: 'server_error' }, delay: 400, status: 503 },
    { answer: { error: 'slow_down' }, delay: 5_200, status: 400 },
  ])(
    'keeps the wait that a poll in flight sets, $answer.error, for a wait that follows its aborted wait',
    async ({ answer, delay, status }) => {
      // Tempo ID holds the first poll open until the first wait aborts.
      const polls: number[] = []
      let release: (() => void) | undefined
      const instance = Accounts.from({
        clientId: 'cli:acme-example',
        fetch: (input) => {
          if (new URL(String(input)).pathname === '/device/code')
            return Promise.resolve(Response.json(code))
          polls.push(performance.now())
          if (polls.length === 1)
            return new Promise<Response>((resolve) => {
              release = () => resolve(Response.json(answer, { status }))
            })
          return Promise.resolve(
            Response.json({ error: 'access_denied' }, { status: 400 }),
          )
        },
        url: 'https://id.tempo.xyz',
      })
      const device = await DeviceActions.authorize(instance, {
        accessKey: undefined,
      })
      const controller = new AbortController()
      const pending = device
        .wait({ signal: controller.signal })
        .catch((error: unknown) => error)
      await expect.poll(() => polls.length).toBe(1)

      controller.abort()
      const released = performance.now()
      release!()
      const first = (await pending) as Error
      const second = (await device
        .wait()
        .catch((error: unknown) => error)) as Accounts.RequestError

      expect(first.name).toMatchInlineSnapshot(`"AbortError"`)
      expect(second.code).toMatchInlineSnapshot(`"access_denied"`)
      // The bound keeps a margin for the time between the release and the answer.
      expect(polls[1]! - released >= delay - 20).toMatchInlineSnapshot(`true`)
    },
    10_000,
  )

  test('polls one interval after an answer that resets the backoff, for a wait that sleeps on the doubled interval', async () => {
    // The first wait's poll stays in flight while the second wait polls and fails with a server
    // error. Then the first wait aborts, and Tempo ID answers its poll.
    const controller = new AbortController()
    const polls: number[] = []
    let release: (() => void) | undefined
    const instance = Accounts.from({
      clientId: 'cli:acme-example',
      fetch: (input) => {
        if (new URL(String(input)).pathname === '/device/code')
          return Promise.resolve(Response.json({ ...code, interval: 0.5 }))
        polls.push(performance.now())
        if (polls.length === 1)
          return new Promise<Response>((resolve) => {
            release = () =>
              resolve(
                Response.json(
                  { error: 'authorization_pending' },
                  { status: 400 },
                ),
              )
          })
        if (polls.length > 2)
          return Promise.resolve(
            Response.json({ error: 'access_denied' }, { status: 400 }),
          )
        setTimeout(() => {
          controller.abort()
          release!()
        }, 50)
        return Promise.resolve(
          Response.json({ error: 'server_error' }, { status: 503 }),
        )
      },
      url: 'https://id.tempo.xyz',
    })
    const device = await DeviceActions.authorize(instance, {
      accessKey: undefined,
    })
    const first = device
      .wait({ signal: controller.signal })
      .catch((error: unknown) => error)
    await expect.poll(() => polls.length).toBe(1)

    const second = (await device
      .wait()
      .catch((error: unknown) => error)) as Accounts.RequestError

    expect(((await first) as Error).name).toMatchInlineSnapshot(`"AbortError"`)
    expect(second.code).toMatchInlineSnapshot(`"access_denied"`)
    // The answer resets the backoff 50 milliseconds after the failure, so the poll follows the
    // failure by one interval and 50 milliseconds, not by the doubled interval of 1 second.
    expect(polls[2]! - polls[1]! < 900).toMatchInlineSnapshot(`true`)
  })

  test('reads the due time again after its sleep, for a wait whose sleep overlaps the failed poll of another wait', async () => {
    // Tempo ID holds the first poll open until the second wait sleeps, then answers it with a server
    // error, which doubles the interval.
    const polls: number[] = []
    let release: (() => void) | undefined
    const instance = Accounts.from({
      clientId: 'cli:acme-example',
      fetch: (input) => {
        if (new URL(String(input)).pathname === '/device/code')
          return Promise.resolve(Response.json(code))
        polls.push(performance.now())
        if (polls.length === 1)
          return new Promise<Response>((resolve) => {
            release = () =>
              resolve(Response.json({ error: 'server_error' }, { status: 503 }))
          })
        return Promise.resolve(
          Response.json({ error: 'access_denied' }, { status: 400 }),
        )
      },
      url: 'https://id.tempo.xyz',
    })
    const device = await DeviceActions.authorize(instance, {
      accessKey: undefined,
    })
    const first = device.wait().catch((error: unknown) => error)
    await expect.poll(() => polls.length).toBe(1)

    const second = device.wait().catch((error: unknown) => error)
    const released = performance.now()
    release!()

    expect(((await first) as Accounts.RequestError).code).toMatchInlineSnapshot(
      `"access_denied"`,
    )
    expect(
      ((await second) as Accounts.RequestError).code,
    ).toMatchInlineSnapshot(`"access_denied"`)
    // The bound keeps a margin for the time between the release and the answer.
    expect(polls[1]! - released >= 380).toMatchInlineSnapshot(`true`)
  })

  test('names no transaction in `expired_token` after a handover that Tempo ID recovered without one', async () => {
    const claim = {
      accessKey: { address: owner.address, expiry: 4102444800 },
      account: account.address,
      chain: 4217,
      config: {
        owners: [{ owner: owner.address, weight: 1 }],
        salt: '0x0000000000000000000000000000000000000000000000000000000000000001',
        threshold: 1,
      },
    } as const satisfies Claim.Claim
    // The recorded `authorizeKey`, with the claim's expiry in place of its own.
    const pending = transaction(claim, {
      authorization: authorizeKey.replace(
        (1767225600).toString(16),
        (4102444800).toString(16),
      ) as Hex.Hex,
    })
    // Tempo ID answers the first poll with the pending claim, accepts its signature with
    // `transaction_hash: null`, such as for a sponsored claim, and answers the next poll once the
    // code expired.
    const polls = [
      {
        claim: { ...pending, expires_at: 4102444800, id: 'claim_1' },
        error: 'invalid_request',
        reason: 'claim_pending',
      },
      { error: 'expired_token' },
    ]
    const responses: Record<string, () => Response> = {
      '/device/code': () =>
        Response.json({
          device_code: 'device_1',
          expires_in: 60,
          // An interval of 0 falls back to 5 seconds, as RFC 8628 sets the default.
          interval: 0.01,
          user_code: 'ABCD-EFGH',
          verification_uri: 'https://id.tempo.xyz/device',
          verification_uri_complete:
            'https://id.tempo.xyz/device?code=ABCD-EFGH',
        }),
      '/oauth2/token': () => Response.json(polls.shift(), { status: 400 }),
      '/v1/account/claim': () =>
        Response.json({
          access_key: null,
          account: account.address,
          chain_id: 4217,
          transaction_hash: null,
        }),
    }
    const instance = Accounts.from({
      clientId: 'cli:acme-example',
      fetch: (input) =>
        Promise.resolve(responses[new URL(String(input)).pathname]!()),
      url: 'https://id.tempo.xyz',
    })

    const device = await DeviceActions.authorize(instance, {
      accessKey: { expiry: 4102444800 } as never,
      claim: account,
    })
    const error = (await device
      .wait()
      .catch((error: unknown) => error)) as Accounts.RequestError

    expect({ message: error.message, meta: error.meta }).toMatchInlineSnapshot(`
      {
        "message": "Device code expired after the claim handed the account 0x5B281df0DB7d8b032038C9946c150dAa3dEC2BC8 to the user's passkey. The grant issued no tokens. Request a new code.",
        "meta": {
          "account": "0x5B281df0DB7d8b032038C9946c150dAa3dEC2BC8",
        },
      }
    `)
  })
})

describe('Claim.fromResponse', () => {
  test('returns the pending claim, with its expiry in Unix seconds', () => {
    expect(
      Claim.fromResponse({
        digest: `0x${'ab'.repeat(32)}`,
        expires_at: '2026-01-01T00:00:00Z',
        id: 'claim_1',
        transaction: '0x76',
      }),
    ).toMatchInlineSnapshot(`
      {
        "digest": "0xabababababababababababababababababababababababababababababababab",
        "expiresAt": 1767225600,
        "id": "claim_1",
        "transaction": "0x76",
      }
    `)
  })

  test('drops a claim without an ID, a digest, a transaction, or an expiry, also in a refusal', () => {
    const valid = {
      digest: `0x${'ab'.repeat(32)}`,
      expires_at: 1767225600,
      id: 'claim_1',
      transaction: '0x76',
    }

    expect(
      [
        { ...valid, id: '' },
        { ...valid, id: undefined },
        { ...valid, digest: '0xab' },
        { ...valid, transaction: '0x' },
        { ...valid, expires_at: 'never' },
        null,
      ].map(Claim.fromResponse),
    ).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ])
    expect(
      Api.error(
        {
          claim: { ...valid, id: '' } as Claim.PendingResponse,
          error: 'invalid_request',
          reason: 'claim_pending',
        },
        { status: 400 },
      ).claim,
    ).toBeUndefined()
  })
})

describe('Claim.verify', () => {
  const claim = {
    accessKey: { address: owner.address, expiry: 1767225600 },
    account: account.address,
    chain: 42431,
    config: {
      owners: [{ owner: owner.address, weight: 1 }],
      salt: '0x0000000000000000000000000000000000000000000000000000000000000001',
      threshold: 1,
    },
  } as const satisfies Claim.Claim

  test('returns the digest of the claim transaction', async () => {
    const pending = transaction(claim)

    expect(await Claim.verify(pending, claim)).toBe(pending.digest)
  })

  test('returns the digest of a sponsored claim transaction, whose fee the account does not pay', async () => {
    const pending = transaction(claim, {
      envelope: { feePayerSignature: null, maxFeePerGas: 10n ** 18n },
    })

    expect(await Claim.verify(pending, claim)).toBe(pending.digest)
  })

  test('refuses a transaction that authorizes another key, moves value, makes another call, sends another digest, or is for another chain', async () => {
    expect(
      await refusals(
        [
          transaction(claim, {
            authorization: authorizeKey.replace(
              owner.address.slice(2).toLowerCase(),
              passkey.slice(2),
            ) as Hex.Hex,
          }),
          transaction(claim, {
            calls: (calls) => calls.map((call) => ({ ...call, value: 1n })),
          }),
          transaction(claim, {
            calls: (calls) => [
              ...calls,
              { data: '0x', to: '0x4444444444444444444444444444444444444444' },
            ],
          }),
          transaction(claim, { digest: `0x${'ab'.repeat(32)}` }),
          transaction({ ...claim, chain: 1 }),
        ],
        claim,
      ),
    ).toMatchInlineSnapshot(`
      [
        {
          "message": "Invalid claim: Tempo ID sent a claim transaction that authorizes another key than the owner key. Nothing was signed, and the owner key keeps the account. Start a new grant.",
          "reason": "invalid_claim",
        },
        {
          "message": "Invalid claim: Tempo ID sent a claim transaction that moves value. Nothing was signed, and the owner key keeps the account. Start a new grant.",
          "reason": "invalid_claim",
        },
        {
          "message": "Invalid claim: Tempo ID sent a claim transaction that makes other calls than the authorization of the access key and the update of the owners. Nothing was signed, and the owner key keeps the account. Start a new grant.",
          "reason": "invalid_claim",
        },
        {
          "message": "Invalid claim: Tempo ID sent a claim transaction that derives another digest than the one it sent. Nothing was signed, and the owner key keeps the account. Start a new grant.",
          "reason": "invalid_claim",
        },
        {
          "message": "Invalid claim: Tempo ID sent a claim transaction that is for chain 1, not 42431. Nothing was signed, and the owner key keeps the account. Start a new grant.",
          "reason": "invalid_claim",
        },
      ]
    `)
  })

  test('refuses a transaction that outlives the claim, or can cost the account more than a claim', async () => {
    const now = Math.floor(Date.now() / 1000)

    expect(
      await refusals(
        [
          transaction(claim, { envelope: { validBefore: undefined } }),
          transaction(claim, { envelope: { validBefore: now + 3600 } }),
          transaction(claim, {
            envelope: { validAfter: now + 120, validBefore: now + 270 },
          }),
          transaction(claim, {
            envelope: { gas: 10_000_000n, maxFeePerGas: 10n ** 12n },
          }),
          transaction(claim, {
            envelope: {
              feeToken: '0x4444444444444444444444444444444444444444',
            },
          }),
        ],
        claim,
      ),
    ).toMatchInlineSnapshot(`
      [
        {
          "message": "Invalid claim: Tempo ID sent a claim transaction that stays valid without an end. Nothing was signed, and the owner key keeps the account. Start a new grant.",
          "reason": "invalid_claim",
        },
        {
          "message": "Invalid claim: Tempo ID sent a claim transaction that stays valid for more than 360 seconds. Nothing was signed, and the owner key keeps the account. Start a new grant.",
          "reason": "invalid_claim",
        },
        {
          "message": "Invalid claim: Tempo ID sent a claim transaction that becomes valid only later. Nothing was signed, and the owner key keeps the account. Start a new grant.",
          "reason": "invalid_claim",
        },
        {
          "message": "Invalid claim: Tempo ID sent a claim transaction that can cost the account more than 1 USD in fees. Nothing was signed, and the owner key keeps the account. Start a new grant.",
          "reason": "invalid_claim",
        },
        {
          "message": "Invalid claim: Tempo ID sent a claim transaction that pays its fee in no TIP-20 token. Nothing was signed, and the owner key keeps the account. Start a new grant.",
          "reason": "invalid_claim",
        },
      ]
    `)
  })
})

describe('machines.claim', () => {
  /** The receipt of a handover that Tempo ID accepted. */
  const receipt = {
    accessKey: undefined,
    account: account.address,
    chainId: 42431,
    transactionHash:
      '0x1111111111111111111111111111111111111111111111111111111111111111',
  } as const

  /** Returns the events that the runner sends from `snapshot`, keyed by every event type. */
  function events(snapshot: machines.claim.Snapshot) {
    const all: Record<
      machines.claim.Event['type'],
      machines.claim.Event | undefined
    > = {
      // Only a submission's response carries the receipt.
      'claim.accept': snapshot.matches('idle')
        ? undefined
        : { receipt, type: 'claim.accept' },
      'claim.submit': { type: 'claim.submit' },
    }
    return Object.values(all).filter((event) => event !== undefined)
  }

  test('accepts an approval only after a submission, and holds the receipt of the handover', () => {
    const actor = createActor(machines.claim).start()
    const before = machines.submitted(actor.getSnapshot())

    actor.send({ receipt, type: 'claim.accept' })
    const early = actor.getSnapshot().value
    actor.send({ type: 'claim.submit' })
    const submitted = actor.getSnapshot()
    actor.send({ receipt, type: 'claim.accept' })
    actor.send({ type: 'claim.submit' })
    const handedOver = actor.getSnapshot()

    expect({
      before,
      early,
      handedOver: [
        handedOver.value,
        machines.submitted(handedOver),
        machines.handover(handedOver),
      ],
      submitted: [
        submitted.value,
        machines.submitted(submitted),
        machines.handover(submitted),
      ],
    }).toMatchInlineSnapshot(`
      {
        "before": false,
        "early": "idle",
        "handedOver": [
          "handedOver",
          true,
          {
            "accessKey": undefined,
            "account": "0x5B281df0DB7d8b032038C9946c150dAa3dEC2BC8",
            "chainId": 42431,
            "transactionHash": "0x1111111111111111111111111111111111111111111111111111111111111111",
          },
        ],
        "submitted": [
          "submitted",
          true,
          undefined,
        ],
      }
    `)
  })

  test('reaches each state on its shortest path, with a receipt only in handedOver', () => {
    const initial = createActor(machines.claim).getSnapshot()
    const types = new Set<machines.claim.Event['type']>()

    const ends = getShortestPaths(machines.claim, {
      events: (snapshot) => {
        const offered = events(snapshot)
        for (const event of offered)
          if (snapshot.can(event)) types.add(event.type)
        return offered
      },
      serializeState: (snapshot) => JSON.stringify(snapshot.value),
    }).map((path) => path.state)

    expect({
      ends: ends.map((state) => [
        state.value,
        state.context.handover !== undefined,
      ]),
      handled: [...types].sort(),
      initial: initial.value,
    }).toMatchInlineSnapshot(`
      {
        "ends": [
          [
            "idle",
            false,
          ],
          [
            "submitted",
            false,
          ],
          [
            "handedOver",
            true,
          ],
        ],
        "handled": [
          "claim.accept",
          "claim.submit",
        ],
        "initial": "idle",
      }
    `)
  })
})
