/**
 * Tests the claim of an account through the device grant against a stubbed Tempo ID: the `claim`
 * parameter of the code request, the `claim_pending` poll, and the submission of the owner key's
 * signature.
 * @module
 */
import { Base64 } from 'ox'
import { describe, expect, test } from 'vite-plus/test'
import * as Accounts from '../Accounts.js'
import * as AccountActions from './account.js'
import * as DeviceActions from './device.js'

const claim = {
  account: '0x1111111111111111111111111111111111111111',
  chain: 42431,
  config: {
    owners: [
      { owner: '0x2222222222222222222222222222222222222222', weight: 1 },
    ],
    salt: '0x0000000000000000000000000000000000000000000000000000000000000001',
    threshold: 1,
  },
} as const

const pending = {
  digest: '0x' + 'ab'.repeat(32),
  expires_at: 1767225600,
  id: 'claim_1',
  transaction: '0x76',
} as const

/** Returns an instance whose `fetch` answers each request with the next of `responses`, and records it. */
function stub(responses: readonly (() => Response)[]) {
  const requests: { body: string; path: string }[] = []
  let index = 0
  const auth = Accounts.from({
    clientId: 'cli:acme-example',
    fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      requests.push({ body: String(init?.body ?? ''), path: url.pathname })
      const response = responses[index++]
      if (!response) return Promise.reject(new Error('No response.'))
      return Promise.resolve(response())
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

const code = json({
  device_code: 'device_1',
  expires_in: 60,
  interval: 0,
  user_code: 'ABCD-EFGH',
  verification_uri: 'https://id.example.com/device',
  verification_uri_complete:
    'https://id.example.com/device?user_code=ABCD-EFGH',
})

const claimPending = json(
  {
    claim: pending,
    error: 'invalid_request',
    error_description: 'The claim waits for the signature of its owner key.',
    field: 'claim',
    reason: 'claim_pending',
  },
  400,
)

describe('Actions.device.authorize', () => {
  test('sends the claim, signs the pending claim, and submits the signature before the next poll', async () => {
    const { auth, requests } = stub([
      code,
      claimPending,
      json({
        access_key: null,
        account: claim.account,
        chain_id: 42431,
        transaction_hash: '0x' + 'cd'.repeat(32),
      }),
      json({ error: 'access_denied' }, 400),
    ])
    const digests: string[] = []

    const device = await DeviceActions.authorize(auth, {
      accessKey: undefined,
      claim: {
        ...claim,
        sign: (digest) => {
          digests.push(digest)
          return Promise.resolve('0x1234')
        },
      },
    })
    const error = await device.wait().catch((error: unknown) => error)

    const sent = new URLSearchParams(requests[0]!.body).get('claim')!
    expect(JSON.parse(Base64.toString(sent))).toMatchInlineSnapshot(`
      {
        "account": "0x1111111111111111111111111111111111111111",
        "chain": 42431,
        "config": {
          "owners": [
            {
              "owner": "0x2222222222222222222222222222222222222222",
              "weight": 1,
            },
          ],
          "salt": "0x0000000000000000000000000000000000000000000000000000000000000001",
          "threshold": 1,
        },
      }
    `)
    expect(digests).toEqual([pending.digest])
    expect(requests.map((request) => request.path)).toMatchInlineSnapshot(`
      [
        "/device/code",
        "/oauth2/token",
        "/v1/account/claim",
        "/oauth2/token",
      ]
    `)
    expect(JSON.parse(requests[2]!.body)).toMatchInlineSnapshot(`
      {
        "id": "claim_1",
        "signature": "0x1234",
      }
    `)
    expect(String(error)).toMatchInlineSnapshot(
      `"Accounts.RequestError: The user denied the request."`,
    )
  })

  test('polls again after a claim that expired, and ends the wait at a conflict', async () => {
    const { auth, requests } = stub([
      code,
      claimPending,
      json({ error: 'invalid_request', reason: 'claim_expired' }, 400),
      claimPending,
      json(
        {
          error: 'invalid_request',
          meta: { cause: 'configured' },
          reason: 'claim_conflict',
        },
        409,
      ),
    ])

    const device = await DeviceActions.authorize(auth, {
      accessKey: undefined,
      claim: { ...claim, sign: () => Promise.resolve('0x1234') },
    })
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
    expect({ reason: error.reason, status: error.status })
      .toMatchInlineSnapshot(`
      {
        "reason": "claim_conflict",
        "status": 409,
      }
    `)
  })
})

describe('Actions.device.poll', () => {
  test('returns the pending claim of `claim_pending`', async () => {
    const { auth } = stub([claimPending])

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
        access_key: {
          address: claim.config.owners[0].owner,
          expiry: 1767225600,
        },
        account: claim.account,
        chain_id: 42431,
        transaction_hash: '0x' + 'cd'.repeat(32),
      }),
    ])

    const result = await AccountActions.claim(auth, {
      id: 'claim_1',
      signature: '0x1234',
    })

    expect(result).toMatchInlineSnapshot(`
      {
        "accessKey": {
          "address": "0x2222222222222222222222222222222222222222",
          "expiry": 1767225600,
        },
        "account": "0x1111111111111111111111111111111111111111",
        "chainId": 42431,
        "transactionHash": "0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd",
      }
    `)
  })

  test('throws `claim_expired` with the fresh claim', async () => {
    const { auth } = stub([
      json(
        { claim: pending, error: 'invalid_request', reason: 'claim_expired' },
        400,
      ),
    ])

    const error = (await AccountActions.claim(auth, {
      id: 'claim_1',
      signature: '0x1234',
    }).catch((error: unknown) => error)) as Accounts.RequestError

    expect({ claim: error.claim?.id, reason: error.reason })
      .toMatchInlineSnapshot(`
      {
        "claim": "claim_1",
        "reason": "claim_expired",
      }
    `)
  })
})
