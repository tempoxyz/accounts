/**
 * Tests the claim of an account through the device grant against a stubbed Tempo ID: the `claim`
 * parameter of the code request, the check of the `claim_pending` transaction, the owner key's
 * signature, and the access key that the authorization keeps.
 * @module
 */
import { Base64, type Hex } from 'ox'
import { AccountConfig, TxEnvelopeTempo } from 'ox/tempo'
import { encodeFunctionData } from 'viem'
import { Abis, Account, Actions, Addresses } from 'viem/tempo'
import { describe, expect, test } from 'vite-plus/test'
import * as Accounts from '../Accounts.js'
import type * as Claim from '../internal/Claim.js'
import { verify } from '../internal/Claim.js'
import * as AccountActions from './account.js'
import * as DeviceActions from './device.js'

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

/** Returns an instance whose `fetch` answers each request with the next of `responses`, and records it. */
function stub(responses: readonly ((sent: () => Claim.Claim) => Response)[]) {
  const requests: { body: string; path: string }[] = []
  let index = 0
  // The claim that the code request sent, which the stubbed transaction carries out.
  const sent = () => {
    const encoded = new URLSearchParams(requests[0]!.body).get('claim')!
    const { access_key, ...rest } = JSON.parse(Base64.toString(encoded))
    return { ...rest, accessKey: access_key } as Claim.Claim
  }
  const auth = Accounts.from({
    clientId: 'cli:acme-example',
    fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      requests.push({ body: String(init?.body ?? ''), path: url.pathname })
      const response = responses[index++]
      if (!response) return Promise.reject(new Error('No response.'))
      return Promise.resolve(response(sent))
    }) as typeof fetch,
    url: 'https://id.example.com',
  })
  return { auth, requests }
}

function json(body: unknown, status = 200) {
  return () =>
    new Response(JSON.stringify(body), {
      headers: { 'content-type': 'application/json' },
      status,
    })
}

/** Returns the transaction of `claim`, as Tempo ID builds it, and the digest that the owner key signs. */
function transaction(
  claim: Claim.Claim,
  options: {
    calls?: ((calls: readonly Call[]) => readonly Call[]) | undefined
    digest?: Hex.Hex | undefined
  } = {},
) {
  const { accessKey } = claim
  const config = AccountConfig.from(claim.config)
  const calls: Call[] = [
    {
      data: encodeFunctionData({
        abi: Abis.accountKeychain,
        functionName: 'authorizeKey',
        args: [
          accessKey.address,
          0,
          {
            allowAnyCalls: !accessKey.scopes,
            allowedCalls: allowedCalls(accessKey.scopes ?? []),
            enforceLimits: !!accessKey.limits,
            expiry: BigInt(accessKey.expiry),
            limits: (accessKey.limits ?? []).map((limit) => ({
              amount: BigInt(limit.limit),
              period: BigInt(limit.period ?? 0),
              token: limit.token,
            })),
          },
        ],
      }),
      to: Addresses.accountKeychain,
    },
    Actions.accounts.updateConfig.call({
      currentConfig: config,
      nextConfig: { owners: [{ owner: passkey, weight: 1 }], threshold: 1 },
    }),
  ]
  const envelope = TxEnvelopeTempo.from({
    calls: [...(options.calls ? options.calls(calls) : calls)],
    chainId: claim.chain,
    gas: 1_000_000n,
    maxFeePerGas: 1n,
    nonce: 0n,
  })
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

/** Returns the calls that `scopes` allow, grouped by target, as the keychain takes them. */
function allowedCalls(scopes: NonNullable<Claim.AccessKey['scopes']>) {
  const targets = [...new Set(scopes.map((scope) => scope.address))]
  return targets.map((target) => ({
    selectorRules: scopes
      .filter((scope) => scope.address === target)
      .map((scope) => ({
        recipients: [...(scope.recipients ?? [])],
        selector: scope.selector as Hex.Hex,
      })),
    target,
  }))
}

type Call = { data: Hex.Hex; to: Hex.Hex; value?: bigint | undefined }

const code = json({
  device_code: 'device_1',
  expires_in: 60,
  interval: 0,
  user_code: 'ABCD-EFGH',
  verification_uri: 'https://id.example.com/device',
  verification_uri_complete:
    'https://id.example.com/device?user_code=ABCD-EFGH',
})

/** The `claim_pending` refusal, with the transaction of the claim that the code request sent. */
function claimPending(options: Parameters<typeof transaction>[1] = {}) {
  return (sent: () => Claim.Claim) =>
    json(
      {
        claim: {
          ...transaction(sent(), options),
          expires_at: '2026-01-01T00:00:00Z',
          id: 'claim_1',
        },
        error: 'invalid_request',
        error_description:
          'The claim waits for the signature of its owner key.',
        field: 'claim',
        reason: 'claim_pending',
      },
      400,
    )()
}

const claimed = json({
  access_key: null,
  account: account.address,
  chain_id: 4217,
  transaction_hash: `0x${'cd'.repeat(32)}`,
})

const tokens = json({
  access_token: 'access-token',
  account: account.address,
  expires_in: 3600,
  id_token: `e30.${Base64.fromString(
    JSON.stringify({ email: 'user@example.com', sub: 'user_1' }),
    { pad: false, url: true },
  )}.signature`,
  token_type: 'Bearer',
})

describe('Actions.device.authorize', () => {
  test('sends the claim with the default access key, checks and signs the pending claim, and resolves with the owner key as the access key', async () => {
    const { auth, requests } = stub([code, claimPending(), claimed, tokens])

    const device = await DeviceActions.authorize(auth, { claim: account })
    const authorization = await device.wait()

    const parameters = new URLSearchParams(requests[0]!.body)
    const sent = JSON.parse(Base64.toString(parameters.get('claim')!))
    expect(sent).toEqual({
      access_key: {
        address: owner.address,
        expiry: expect.any(Number),
        limits: expect.any(Array),
        scopes: expect.any(Array),
      },
      account: account.address,
      chain: auth.chainId,
      config: {
        owners: [{ owner: owner.address, weight: 1 }],
        salt: '0x0000000000000000000000000000000000000000000000000000000000000001',
        threshold: 1,
      },
    })
    expect(parameters.has('key_authorization')).toBe(false)
    expect(requests.map((request) => request.path)).toMatchInlineSnapshot(`
      [
        "/device/code",
        "/oauth2/token",
        "/v1/account/claim",
        "/oauth2/token",
      ]
    `)
    const submitted = JSON.parse(requests[2]!.body)
    const { digest } = transaction(device.claim!)
    expect(submitted).toEqual({
      id: 'claim_1',
      signature: await owner.sign({ hash: digest }),
    })
    expect({
      account: authorization.accessKey.account,
      keyId: authorization.accessKey.keyAuthorization.keyId,
      signer: authorization.signer.address,
    }).toEqual({
      account: account.address,
      keyId: owner.address,
      signer: account.address,
    })
  })

  test('sends the claim with the permissions of `accessKey`', async () => {
    const { auth } = stub([code])

    const device = await DeviceActions.authorize(auth, {
      accessKey: {
        expiry: 4102444800,
        limits: [
          { limit: '1', token: '0x20c0000000000000000000000000000000000000' },
        ],
      },
      claim: account,
    })

    expect(device.claim?.accessKey).toMatchInlineSnapshot(`
      {
        "address": "0xd73A9A3AACee8Df5151F80a5F1D2bf5500191d8E",
        "expiry": 4102444800,
        "limits": [
          {
            "limit": "0xf4240",
            "token": "0x20C0000000000000000000000000000000000000",
          },
        ],
        "scopes": [
          {
            "address": "0x20C0000000000000000000000000000000000000",
            "selector": "0xa9059cbb",
          },
          {
            "address": "0x20C0000000000000000000000000000000000000",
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
      }
    `)
  })

  test('throws `invalid_claim` before any request for an account of two owners', async () => {
    const { auth, requests } = stub([code])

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
    }).toMatchInlineSnapshot(`
      {
        "message": "Invalid \`claim\`: the account must hold exactly one owner, as a local account. Pass \`Account.fromConfig({ owners: [{ owner: Account.fromSecp256k1(privateKey), weight: 1 }], salt, threshold: 1 })\`.",
        "reason": "invalid_claim",
      }
    `)
    expect(requests).toEqual([])
  })

  test('signs nothing for a claim transaction with another call, and ends the wait with `invalid_claim`', async () => {
    const { auth, requests } = stub([
      code,
      claimPending({
        calls: (calls) => [
          ...calls,
          { data: '0x', to: '0x4444444444444444444444444444444444444444' },
        ],
      }),
    ])

    const device = await DeviceActions.authorize(auth, { claim: account })
    const error = (await device
      .wait()
      .catch((error: unknown) => error)) as Accounts.RequestError

    expect({
      message: error.message,
      reason: error.reason,
    }).toMatchInlineSnapshot(`
      {
        "message": "Invalid claim: Tempo ID sent a claim transaction that makes other calls than the authorization of the access key and the update of the owners. Nothing was signed, and the owner key keeps the account. Start a new grant.",
        "reason": "invalid_claim",
      }
    `)
    expect(requests.map((request) => request.path)).toMatchInlineSnapshot(`
      [
        "/device/code",
        "/oauth2/token",
      ]
    `)
  })

  test('polls again after a claim that expired, and ends the wait at a conflict', async () => {
    const { auth, requests } = stub([
      code,
      claimPending(),
      json({ error: 'invalid_request', reason: 'claim_expired' }, 400),
      claimPending(),
      json(
        {
          error: 'invalid_request',
          meta: { cause: 'configured' },
          reason: 'claim_conflict',
        },
        409,
      ),
    ])

    const device = await DeviceActions.authorize(auth, { claim: account })
    const error = (await device
      .wait()
      .catch((error: unknown) => error)) as Accounts.RequestError

    expect(requests.map((request) => request.path)).toMatchInlineSnapshot(`
      [
        "/device/code",
        "/oauth2/token",
        "/v1/account/claim",
        "/oauth2/token",
        "/v1/account/claim",
      ]
    `)
    expect({
      reason: error.reason,
      status: error.status,
    }).toMatchInlineSnapshot(`
      {
        "reason": "claim_conflict",
        "status": 409,
      }
    `)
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

    expect(await verify(pending, claim)).toBe(pending.digest)
  })

  test('refuses a transaction that authorizes another key, moves value, sends another digest, or is for another chain', async () => {
    const pendings = [
      transaction({
        ...claim,
        accessKey: { ...claim.accessKey, address: passkey },
      }),
      transaction(claim, {
        calls: (calls) => calls.map((call) => ({ ...call, value: 1n })),
      }),
      transaction(claim, { digest: `0x${'ab'.repeat(32)}` }),
      transaction({ ...claim, chain: 1 }),
    ]

    const errors = await Promise.all(
      pendings.map(
        (pending) =>
          verify(pending, claim).catch(
            (error: unknown) => error,
          ) as Promise<Accounts.RequestError>,
      ),
    )

    expect(
      errors.map((error) => ({ message: error.message, reason: error.reason })),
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
})

describe('Actions.device.poll', () => {
  test('returns the pending claim of `claim_pending`, with its expiry in Unix seconds', async () => {
    const { auth } = stub([
      json(
        {
          claim: {
            digest: `0x${'ab'.repeat(32)}`,
            expires_at: '2026-01-01T00:00:00Z',
            id: 'claim_1',
            transaction: '0x76',
          },
          error: 'invalid_request',
          field: 'claim',
          reason: 'claim_pending',
        },
        400,
      ),
    ])

    const result = await DeviceActions.poll(auth, {
      accessKey: false,
      deviceCode: 'device_1',
    })

    expect(result).toMatchInlineSnapshot(`
      {
        "claim": {
          "digest": "0xabababababababababababababababababababababababababababababababab",
          "expiresAt": 1767225600,
          "id": "claim_1",
          "transaction": "0x76",
        },
        "status": "claim_pending",
      }
    `)
  })
})

describe('Actions.account.claim', () => {
  test('returns the claimed account, and sends no credential', async () => {
    const { auth } = stub([
      json({
        access_key: { address: owner.address, expiry: 1767225600 },
        account: account.address,
        chain_id: 42431,
        transaction_hash: `0x${'cd'.repeat(32)}`,
      }),
    ])

    const result = await AccountActions.claim(auth, {
      id: 'claim_1',
      signature: '0x1234',
    })

    expect(result).toEqual({
      accessKey: { address: owner.address, expiry: 1767225600 },
      account: account.address,
      chainId: 42431,
      transactionHash: `0x${'cd'.repeat(32)}`,
    })
  })

  test('throws `claim_expired` with the fresh claim', async () => {
    const { auth } = stub([
      json(
        {
          claim: {
            digest: `0x${'ab'.repeat(32)}`,
            expires_at: 1767225600,
            id: 'claim_1',
            transaction: '0x76',
          },
          error: 'invalid_request',
          reason: 'claim_expired',
        },
        400,
      ),
    ])

    const error = (await AccountActions.claim(auth, {
      id: 'claim_1',
      signature: '0x1234',
    }).catch((error: unknown) => error)) as Accounts.RequestError

    expect({
      claim: error.claim?.id,
      reason: error.reason,
    }).toMatchInlineSnapshot(`
      {
        "claim": "claim_1",
        "reason": "claim_expired",
      }
    `)
  })
})
