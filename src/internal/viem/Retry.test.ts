/**
 * Tests the decisions of the limit retry: the amount that a refusal names, the limits that count
 * toward it, and whether a new access key with the same limits can send it. Tests also the retry of a send after a fix, once for each
 * kind of failure.
 * @module
 */
import { SignatureEnvelope } from 'ox/tempo'
import { custom, http, RpcRequestError, type Transport } from 'viem'
import { Actions } from 'viem/tempo'
import { describe, expect, test } from 'vite-plus/test'
import { AccessKeyRequiredError, RequestError } from '../../Accounts.js'
import { AccessKeyExpiredError } from '../../plugins/viem.js'
import * as Retry from './Retry.js'

const accessKey = '0x0000000000000000000000000000000000000001'

const pathUsd = '0x20c0000000000000000000000000000000000000'

const otherToken = '0x20c0000000000000000000000000000000000001'

/** Returns Viem's error of a spent limit, with `fields`. */
function limitError(fields: {
  amount?: bigint | undefined
  fee: boolean
  token?: `0x${string}` | undefined
}) {
  return new Actions.accessKey.AccessKeySpendingLimitExceededError({
    ...fields,
    accessKey,
    account: accessKey,
    cause: new Error('Execution reverted.'),
    hints: [],
    error: {
      errorName: 'SpendingLimitExceeded',
      message: 'Spending limit exceeded.',
    },
  } as never)
}

describe('attempt', () => {
  /** Returns a send that rejects with each of `failures` in order, then resolves with `'paid'`. */
  function sender(failures: readonly Retry.Failure[]) {
    const sends = { count: 0 }
    return {
      send: () => {
        const failure = failures[sends.count++]
        if (failure)
          return Promise.reject(
            Object.assign(new Error(failure.kind), { failure }),
          )
        return Promise.resolve('paid')
      },
      sends,
    }
  }

  /** Returns the failure that {@link sender} attached to `error`. */
  function classify(error: unknown) {
    return (error as { failure?: Retry.Failure | undefined }).failure
  }

  test('sends again once the fix of a failure resolves', async () => {
    const { send, sends } = sender([{ amount: '0.01', kind: 'balance' }])
    const fixes: Retry.Failure[] = []

    const result = await Retry.attempt(send, {
      classify,
      enabled: () => true,
      fix: (failure) => {
        fixes.push(failure)
        return Promise.resolve()
      },
      signal: undefined,
    })

    expect(result).toMatchInlineSnapshot(`"paid"`)
    expect(sends.count).toMatchInlineSnapshot(`2`)
    expect(fixes).toMatchInlineSnapshot(`
      [
        {
          "amount": "0.01",
          "kind": "balance",
        },
      ]
    `)
  })

  test('rejects with the second failure of one kind, after one fix', async () => {
    const { send, sends } = sender([{ kind: 'balance' }, { kind: 'balance' }])
    const fixes: Retry.Kind[] = []

    const error = await Retry.attempt(send, {
      classify,
      enabled: () => true,
      fix: (failure) => {
        fixes.push(failure.kind)
        return Promise.resolve()
      },
      signal: undefined,
    }).catch((error: Error) => error.message)

    expect(error).toMatchInlineSnapshot(`"balance"`)
    expect(sends.count).toMatchInlineSnapshot(`2`)
    expect(fixes).toMatchInlineSnapshot(`
      [
        "balance",
      ]
    `)
  })

  test('fixes a failure of another kind after the first fix', async () => {
    const { send, sends } = sender([{ kind: 'limit' }, { kind: 'balance' }])
    const fixes: Retry.Kind[] = []

    const result = await Retry.attempt(send, {
      classify,
      enabled: () => true,
      fix: (failure) => {
        fixes.push(failure.kind)
        return Promise.resolve()
      },
      signal: undefined,
    })

    expect(result).toMatchInlineSnapshot(`"paid"`)
    expect(sends.count).toMatchInlineSnapshot(`3`)
    expect(fixes).toMatchInlineSnapshot(`
      [
        "limit",
        "balance",
      ]
    `)
  })

  test('rejects a failure of a disabled kind as it is, without a fix', async () => {
    const { send, sends } = sender([{ kind: 'limit' }])
    const fixes: Retry.Kind[] = []

    const error = await Retry.attempt(send, {
      classify,
      enabled: (kind) => kind === 'balance',
      fix: (failure) => {
        fixes.push(failure.kind)
        return Promise.resolve()
      },
      signal: undefined,
    }).catch((error: Error) => error.message)

    expect(error).toMatchInlineSnapshot(`"limit"`)
    expect(sends.count).toMatchInlineSnapshot(`1`)
    expect(fixes).toMatchInlineSnapshot(`[]`)
  })

  test('rejects with the reason of a signal that aborts during the fix, and sends nothing more', async () => {
    const { send, sends } = sender([{ kind: 'balance' }])
    const controller = new AbortController()

    const error = await Retry.attempt(send, {
      classify,
      enabled: () => true,
      fix: () => {
        controller.abort(new Error('The page left.'))
        return Promise.resolve()
      },
      signal: controller.signal,
    }).catch((error: Error) => error.message)

    expect(error).toMatchInlineSnapshot(`"The page left."`)
    expect(sends.count).toMatchInlineSnapshot(`1`)
  })

  test('ends the hold of the fix once the send after it settles', async () => {
    const events: string[] = []
    let sends = 0

    const result = await Retry.attempt(
      () => {
        sends++
        if (sends === 1)
          return Promise.reject(
            Object.assign(new Error('limit'), { failure: { kind: 'limit' } }),
          )
        return Promise.resolve().then(() => {
          events.push('sent')
          return 'paid'
        })
      },
      {
        classify,
        enabled: () => true,
        fix: () => Promise.resolve(() => void events.push('ended')),
        signal: undefined,
      },
    )

    expect({ events, result }).toMatchInlineSnapshot(`
      {
        "events": [
          "sent",
          "ended",
        ],
        "result": "paid",
      }
    `)
  })

  test('ends the hold of the fix once the send after it rejects, before the fix of its failure', async () => {
    const { send, sends } = sender([{ kind: 'limit' }, { kind: 'balance' }])
    const events: string[] = []

    const result = await Retry.attempt(send, {
      classify,
      enabled: () => true,
      fix: (failure) => {
        events.push(`fix ${failure.kind}`)
        return Promise.resolve(() => void events.push(`end ${failure.kind}`))
      },
      signal: undefined,
    })

    expect({ events, result, sends: sends.count }).toMatchInlineSnapshot(`
      {
        "events": [
          "fix limit",
          "end limit",
          "fix balance",
          "end balance",
        ],
        "result": "paid",
        "sends": 3,
      }
    `)
  })

  test('ends the hold of a fix that resolves after the signal aborted, and sends nothing more', async () => {
    const { send, sends } = sender([{ kind: 'limit' }])
    const controller = new AbortController()
    const events: string[] = []
    let approve: () => void = () => undefined
    const approved = new Promise<void>((resolve) => {
      approve = resolve
    })

    const error = await Retry.attempt(send, {
      classify,
      enabled: () => true,
      fix: async () => {
        controller.abort(new Error('The call left.'))
        await approved
        return () => void events.push('ended')
      },
      signal: controller.signal,
    }).catch((error: Error) => error.message)
    approve()

    expect(error).toMatchInlineSnapshot(`"The call left."`)
    expect(sends.count).toMatchInlineSnapshot(`1`)
    await expect.poll(() => events).toEqual(['ended'])
  })
})

describe('create', () => {
  test('names no error of a failure that its transport did not mark, since the node may have taken the transaction', () => {
    const retry = Retry.create()

    expect(
      retry.errorName(limitError({ amount: 1n, fee: false, token: pathUsd })),
    ).toBe(undefined)
  })
  test("reads the page's refusal of an expired access key in the causes as an access key failure, which the node did not answer", () => {
    const retry = Retry.create()

    expect(
      retry.classify(
        new Error('Fill failed.', { cause: new AccessKeyExpiredError() }),
      ),
    ).toMatchInlineSnapshot(`
      {
        "kind": "accessKey",
      }
    `)
  })

  test("reads the node's refusal of an access key whose authorization expired by the chain's clock as an access key failure", async () => {
    const retry = Retry.create()
    // A node whose clock is ahead of the device's refuses the first transaction of an access key
    // that the device still reads as live.
    const transport = retry.transport(
      custom(
        {
          request() {
            return Promise.reject(
              Object.assign(
                new Error(
                  'keychain precompile error: Account keychain error: ExpiryInPast(ExpiryInPast)',
                ),
                { code: -32003 },
              ),
            )
          },
        },
        { retryCount: 0 },
      ),
    )

    const error = await transport({})
      .request({ method: 'eth_fillTransaction', params: [{}] })
      .catch((error: unknown) => error)

    expect(retry.errorName(error)).toMatchInlineSnapshot(`"ExpiryInPast"`)
    expect(retry.classify(error)).toMatchInlineSnapshot(`
      {
        "kind": "accessKey",
      }
    `)
  })

  test("reads the node's refusal of a raw transaction that names only the error, such as a fee above the limit of the fee token, as a spent limit", async () => {
    const retry = Retry.create()
    // The node's transaction pool refuses the send with the bare error name and no revert data.
    const transport = retry.transport(
      custom(
        {
          request() {
            return Promise.reject(
              Object.assign(new Error('SpendingLimitExceeded'), {
                code: -32000,
              }),
            )
          },
        },
        { retryCount: 0 },
      ),
    )

    const error = await transport({})
      .request({ method: 'eth_sendRawTransactionSync', params: ['0x76'] })
      .catch((error: unknown) => error)

    expect(retry.errorName(error)).toMatchInlineSnapshot(
      `"SpendingLimitExceeded"`,
    )
    expect(retry.classify(error)).toMatchInlineSnapshot(`
      {
        "kind": "limit",
      }
    `)
  })
})

describe('refused', () => {
  test('returns the amount and token of the limit error', () => {
    expect(
      Retry.refused(limitError({ amount: 5n, fee: false, token: pathUsd })),
    ).toMatchInlineSnapshot(`
      {
        "amount": 5n,
        "token": "0x20c0000000000000000000000000000000000000",
      }
    `)
  })

  test('returns the amount and token of the limit error in the causes', () => {
    const error = new Error('Execution reverted.', {
      cause: limitError({ amount: 5n, fee: false, token: pathUsd }),
    })

    expect(Retry.refused(error)).toMatchInlineSnapshot(`
      {
        "amount": 5n,
        "token": "0x20c0000000000000000000000000000000000000",
      }
    `)
  })

  test('returns null for a refusal of the fee payment', () => {
    expect(
      Retry.refused(limitError({ amount: 5n, fee: true, token: pathUsd })),
    ).toMatchInlineSnapshot(`null`)
  })

  test('returns null for a limit error without an amount', () => {
    expect(
      Retry.refused(limitError({ fee: false, token: pathUsd })),
    ).toMatchInlineSnapshot(`null`)
  })

  test('returns undefined without a limit error', () => {
    expect(
      Retry.refused(new Error('Execution reverted.')),
    ).toMatchInlineSnapshot(`undefined`)
  })

  // A tree-shakable action, such as `transferSync` of `wagmi/tempo`, sends the call's `to` and
  // `data` through the client's `sendTransactionSync`, whose refusal holds no limit error.
  test("returns the TIP-20 transfer of a transaction request without Viem's error", () => {
    const { data, to } = Actions.token.transfer.call({
      amount: 150_000_000n,
      to: accessKey,
      token: pathUsd,
    })

    expect(
      Retry.refused(new Error('Execution reverted.'), {
        parameters: { data, to },
      }),
    ).toMatchInlineSnapshot(`
      {
        "amount": 150000000n,
        "token": "0x20c0000000000000000000000000000000000000",
      }
    `)
  })

  test('returns the TIP-20 transfer with a memo of the one call of a transaction request', () => {
    const call = Actions.token.transfer.call({
      amount: 150_000_000n,
      memo: '0x01',
      to: accessKey,
      token: pathUsd,
    })

    expect(
      Retry.refused(new Error('Execution reverted.'), {
        parameters: { calls: [{ data: call.data, to: call.to }] },
      }),
    ).toMatchInlineSnapshot(`
      {
        "amount": 150000000n,
        "token": "0x20c0000000000000000000000000000000000000",
      }
    `)
  })

  test('returns the sum of the TIP-20 transfers of a batch of one token', () => {
    const calls = [70_000_000n, 80_000_000n].map((amount) => {
      const { data, to } = Actions.token.transfer.call({
        amount,
        to: accessKey,
        token: pathUsd,
      })
      return { data, to }
    })

    expect(
      Retry.refused(new Error('Execution reverted.'), {
        parameters: { calls },
      }),
    ).toMatchInlineSnapshot(`
      {
        "amount": 150000000n,
        "token": "0x20c0000000000000000000000000000000000000",
      }
    `)
  })

  test('returns undefined for a batch of transfers of two tokens, of a transfer and another call, or of no call', () => {
    const transfer = Actions.token.transfer.call({
      amount: 70_000_000n,
      to: accessKey,
      token: pathUsd,
    })
    const other = Actions.token.transfer.call({
      amount: 80_000_000n,
      to: accessKey,
      token: '0x20c0000000000000000000000000000000000001',
    })
    const approve = Actions.token.approve.call({
      amount: 80_000_000n,
      spender: accessKey,
      token: pathUsd,
    })

    expect(
      [[transfer, other], [transfer, approve], []].map((calls) =>
        Retry.refused(new Error('Execution reverted.'), {
          parameters: { calls },
        }),
      ),
    ).toMatchInlineSnapshot(`
      [
        undefined,
        undefined,
        undefined,
      ]
    `)
  })

  test("returns undefined for a transfer from another account, which spends none of the access key's limit", () => {
    const { data, to } = Actions.token.transfer.call({
      amount: 150_000_000n,
      from: accessKey,
      to: accessKey,
      token: pathUsd,
    })

    expect(
      Retry.refused(new Error('Execution reverted.'), {
        parameters: { data, to },
      }),
    ).toMatchInlineSnapshot(`undefined`)
  })

  test("returns the TIP-20 transfer of a call in its ABI form, as wagmi's writeContractSync passes it", () => {
    const { abi, address, args, functionName } = Actions.token.transfer.call({
      amount: 150_000_000n,
      to: accessKey,
      token: pathUsd,
    })

    expect(
      Retry.refused(new Error('Execution reverted.'), {
        parameters: { abi, address, args, functionName },
      }),
    ).toMatchInlineSnapshot(`
      {
        "amount": 150000000n,
        "token": "0x20c0000000000000000000000000000000000000",
      }
    `)
  })

  test('returns undefined for a call in its ABI form of another function', () => {
    expect(
      Retry.refused(new Error('Execution reverted.'), {
        parameters: {
          address: pathUsd,
          args: [accessKey, 150_000_000n],
          functionName: 'approve',
        },
      }),
    ).toMatchInlineSnapshot(`undefined`)
  })

  test("returns null for a refusal of the fee payment, whatever the transaction request's transfer", () => {
    const { data, to } = Actions.token.transfer.call({
      amount: 150_000_000n,
      to: accessKey,
      token: pathUsd,
    })

    expect(
      Retry.refused(limitError({ fee: true, token: pathUsd }), {
        parameters: { data, to },
      }),
    ).toMatchInlineSnapshot(`null`)
  })
})

describe('refusesAccessKey', () => {
  test.each([
    [
      'KeyExpired',
      'keychain validation failed: AccountKeychainError(KeyExpired(KeyExpired))',
      true,
    ],
    ['the bare KeyExpired of the transaction pool', 'KeyExpired', true],
    ['the bare revocation', 'KeyAlreadyRevoked', true],
    ['the display form of a revocation', 'KeyAlreadyRevoked()', true],
    ['an unrelated message', 'not KeyAlreadyRevoked', false],
    ['the bare SpendingLimitExceeded', 'SpendingLimitExceeded', false],
    ['another failure', 'nonce too low', false],
  ])('reads %s', (_, message, expected) => {
    const error = new RpcRequestError({
      body: {},
      error: { code: -32003, message },
      url: 'http://127.0.0.1:9',
    })

    expect(Retry.refusesAccessKey(error) === expected).toMatchInlineSnapshot(
      `true`,
    )
  })
})

describe('charges', () => {
  test('returns true for a fee token that is the token, without a read', async () => {
    const reads: string[] = []

    const charged = await Retry.charges(pathUsd, {
      feeToken: pathUsd,
      pays: () => {
        reads.push(pathUsd)
        return Promise.resolve(true)
      },
    })

    expect({ charged, reads }).toMatchInlineSnapshot(`
      {
        "charged": true,
        "reads": [],
      }
    `)
  })

  test('returns false for a fee token of another token, without a read, so a USD spend leaves its fee to that token', async () => {
    const reads: string[] = []

    const charged = await Retry.charges(pathUsd, {
      feeToken: otherToken,
      pays: () => {
        reads.push(pathUsd)
        return Promise.resolve(true)
      },
    })

    expect({ charged, reads }).toMatchInlineSnapshot(`
      {
        "charged": false,
        "reads": [],
      }
    `)
  })

  test('reads whether the token pays fees for a call without a fee token', async () => {
    const reads: string[] = []

    const charged = await Retry.charges(pathUsd, {
      feeToken: undefined,
      pays: () => {
        reads.push(pathUsd)
        return Promise.resolve(true)
      },
    })

    expect({ charged, reads }).toMatchInlineSnapshot(`
      {
        "charged": true,
        "reads": [
          "0x20c0000000000000000000000000000000000000",
        ],
      }
    `)
  })
})

describe('counted', () => {
  // An app's own limit of a stablecoin that no scope calls pays only network fees.
  const authorization = {
    allowedCalls: [{ target: otherToken }],
    limits: [
      { limit: '0x1e8480', token: otherToken },
      { limit: '0xf4240', token: pathUsd },
    ],
  } as const

  test('leaves out a limit that pays only network fees for a refusal that names a spend', () => {
    expect(
      Retry.counted(authorization, {
        refused: { amount: 5n, token: otherToken },
      }),
    ).toMatchInlineSnapshot(`
      [
        {
          "limit": "0x1e8480",
          "token": "0x20c0000000000000000000000000000000000001",
        },
      ]
    `)
  })

  test('returns each limit for a refusal of the fee payment', () => {
    expect(Retry.counted(authorization, { refused: null }))
      .toMatchInlineSnapshot(`
      [
        {
          "limit": "0x1e8480",
          "token": "0x20c0000000000000000000000000000000000001",
        },
        {
          "limit": "0xf4240",
          "token": "0x20c0000000000000000000000000000000000000",
        },
      ]
    `)
  })

  test("returns each limit for a refusal without Viem's error, which can be one of the fee payment", () => {
    expect(
      Retry.counted(authorization, {
        refused: Retry.refused(new Error('Execution reverted.')),
      }),
    ).toMatchInlineSnapshot(`
      [
        {
          "limit": "0x1e8480",
          "token": "0x20c0000000000000000000000000000000000001",
        },
        {
          "limit": "0xf4240",
          "token": "0x20c0000000000000000000000000000000000000",
        },
      ]
    `)
  })

  test('returns no limit for an access key without limits', () => {
    expect(
      Retry.counted(
        { allowedCalls: [{ target: otherToken }] },
        { refused: null },
      ),
    ).toMatchInlineSnapshot(`[]`)
  })
})

describe('within', () => {
  const limits = [{ limit: 100_000_000n, token: pathUsd }] as const

  test('returns true for an amount below the whole limit', () => {
    expect(
      Retry.within(limits, { parameters: { amount: 1n, token: pathUsd } }),
    ).toMatchInlineSnapshot(`true`)
  })

  test('returns true for an amount equal to the whole limit', () => {
    expect(
      Retry.within(limits, {
        parameters: { amount: 100_000_000n, token: pathUsd },
      }),
    ).toMatchInlineSnapshot(`true`)
  })

  test('returns false for an amount above the whole limit', () => {
    expect(
      Retry.within(limits, {
        parameters: { amount: 101_000_000n, token: pathUsd },
      }),
    ).toMatchInlineSnapshot(`false`)
  })

  test('checks a transfer against the whole limit by token ID', () => {
    const results = [100_000_000n, 101_000_000n].map((amount) =>
      Retry.within(limits, { parameters: { amount, token: 0n } }),
    )

    expect(results).toMatchInlineSnapshot(`
      [
        true,
        false,
      ]
    `)
  })

  test('returns undefined for a token ID outside the range of TIP-20 addresses', () => {
    expect(
      Retry.within(limits, { parameters: { amount: 1n, token: -1n } }),
    ).toMatchInlineSnapshot(`undefined`)
  })

  test('returns false for an amount whose fees take it above the whole limit', () => {
    expect(
      Retry.within(limits, {
        fees: 100_000n,
        parameters: { amount: 99_900_001n, token: pathUsd },
      }),
    ).toMatchInlineSnapshot(`false`)
  })

  test('returns true for an amount whose fees fill the whole limit', () => {
    expect(
      Retry.within(limits, {
        fees: 100_000n,
        parameters: { amount: 99_900_000n, token: pathUsd },
      }),
    ).toMatchInlineSnapshot(`true`)
  })

  test('reads a hex limit of an authorization in its RPC form', () => {
    expect(
      Retry.within([{ limit: '0x5f5e100', token: pathUsd }], {
        parameters: { amount: 101_000_000n, token: pathUsd },
      }),
    ).toMatchInlineSnapshot(`false`)
  })

  test('returns undefined for a token that the access key does not limit', () => {
    expect(
      Retry.within(limits, { parameters: { amount: 1n, token: otherToken } }),
    ).toMatchInlineSnapshot(`undefined`)
  })

  test('returns undefined for a call without an amount', () => {
    expect(
      Retry.within(limits, { parameters: { token: pathUsd } }),
    ).toMatchInlineSnapshot(`undefined`)
  })

  test('returns undefined for a refusal that names no amount', () => {
    expect(Retry.within(limits, { parameters: null })).toMatchInlineSnapshot(
      `undefined`,
    )
  })
})

describe('raise', () => {
  const spend = { amount: 2_000_000n, token: pathUsd } as const

  test('raises the limit by a spend above the whole limit', () => {
    expect(Retry.raise(spend, { band: false, within: false }))
      .toMatchInlineSnapshot(`
      {
        "amount": 2000000n,
        "token": "0x20c0000000000000000000000000000000000000",
      }
    `)
  })

  test('raises the limit by a spend above a whole limit below the fee allowance and the allowance that the whole limit lacks, whose token pays the fee', () => {
    expect(
      Retry.raise(spend, {
        band: true,
        limits: [{ limit: 40_000n, token: pathUsd }],
        within: false,
      }),
    ).toMatchInlineSnapshot(`
      {
        "amount": 2060000n,
        "token": "0x20c0000000000000000000000000000000000000",
      }
    `)
  })

  test('raises the limit by a spend above a whole limit that holds the fee allowance', () => {
    expect(
      Retry.raise(spend, {
        band: true,
        limits: [{ limit: 1_000_000n, token: pathUsd }],
        within: false,
      }),
    ).toMatchInlineSnapshot(`
      {
        "amount": 2000000n,
        "token": "0x20c0000000000000000000000000000000000000",
      }
    `)
  })

  test('raises the limit by the fee allowance for a spend whose fee takes it above the whole limit', () => {
    expect(Retry.raise(spend, { band: true, within: true }))
      .toMatchInlineSnapshot(`
      {
        "amount": 100000n,
        "token": "0x20c0000000000000000000000000000000000000",
      }
    `)
  })

  test("raises nothing for a spend that the whole limit holds with its fee, such as one above the rest of another call's new access key", () => {
    expect(
      Retry.raise(spend, { band: false, within: true }),
    ).toMatchInlineSnapshot(`undefined`)
  })

  test('raises nothing for a spend of a token that the access key does not limit', () => {
    expect(
      Retry.raise(spend, { band: true, within: undefined }),
    ).toMatchInlineSnapshot(`undefined`)
  })
})

describe('rest', () => {
  const limits = [
    { limit: '0x2dc6c0', token: pathUsd },
    { limit: '0x186a0', token: otherToken },
  ] as const

  test('returns the remaining limit that the chain holds after an earlier spend', () => {
    const rest = Retry.rest(limits, { remaining: 1_000_000n, token: pathUsd })

    expect({
      rest,
      within: Retry.within(rest, {
        parameters: { amount: 2_000_000n, token: pathUsd },
      }),
    }).toMatchInlineSnapshot(`
      {
        "rest": [
          {
            "limit": 1000000n,
            "token": "0x20c0000000000000000000000000000000000000",
          },
          {
            "limit": "0x186a0",
            "token": "0x20c0000000000000000000000000000000000001",
          },
        ],
        "within": false,
      }
    `)
  })

  test('returns the whole limit that the chain holds again after the reset of a periodic limit', () => {
    const rest = Retry.rest(limits, { remaining: 3_000_000n, token: pathUsd })

    expect(
      Retry.within(rest, {
        parameters: { amount: 2_000_000n, token: pathUsd },
      }),
    ).toMatchInlineSnapshot(`true`)
  })

  test('returns the remaining limit above the signed limit after an update of the limit', () => {
    const rest = Retry.rest(limits, { remaining: 5_000_000n, token: pathUsd })

    expect(
      Retry.within(rest, {
        parameters: { amount: 4_000_000n, token: pathUsd },
      }),
    ).toMatchInlineSnapshot(`true`)
  })

  test('returns the signed limits for an access key that the chain does not hold yet', () => {
    expect(Retry.rest(limits, { remaining: undefined, token: pathUsd }))
      .toMatchInlineSnapshot(`
      [
        {
          "limit": "0x2dc6c0",
          "token": "0x20c0000000000000000000000000000000000000",
        },
        {
          "limit": "0x186a0",
          "token": "0x20c0000000000000000000000000000000000001",
        },
      ]
    `)
  })
})

describe('accepts', () => {
  const account = '0x14791697260E4c9A71f18484C9f997B308e59325'
  const original = { organization: 'org_A', user: 'user_1' } as const
  const replacement = { ...original, account } as const

  test.each([
    [
      'the same holder on the expected account',
      account,
      { ...replacement },
      true,
    ],
    [
      'the same holder on any account',
      undefined,
      {
        ...replacement,
        account: '0x0000000000000000000000000000000000000001' as const,
      },
      true,
    ],
    [
      'another account than the expected one',
      account,
      {
        ...replacement,
        account: '0x0000000000000000000000000000000000000001' as const,
      },
      false,
    ],
    ['another user', account, { ...replacement, user: 'user_2' }, false],
    [
      'another organization',
      account,
      { ...replacement, organization: 'org_B' },
      false,
    ],
    [
      'no organization',
      account,
      { ...replacement, organization: undefined },
      false,
    ],
    ['no access key', undefined, { ...replacement, account: undefined }, false],
  ] as const)('%s returns %o', (_, expected, entry, accepted) => {
    expect(
      Retry.accepts({ expected, original, replacement: entry }) === accepted,
    ).toMatchInlineSnapshot(`true`)
  })
})

describe('denied', () => {
  const denial = {
    code: 'access_denied',
    message: 'User denied access',
    status: 0,
  } as const

  test.each([
    ["the user's denial", true, new RequestError(denial), undefined],
    [
      'a denial of a sign-in that names an organization, which a non-member refusal resembles',
      false,
      new RequestError(denial),
      'org_A',
    ],
    [
      'a refusal after the sign-in verified, which ends the session',
      false,
      new RequestError({ ...denial, signedIn: true }),
      undefined,
    ],
    [
      'a refusal with a reason',
      false,
      new RequestError({
        ...denial,
        reason: 'organization_membership_required',
      }),
      undefined,
    ],
    [
      'another code',
      false,
      new RequestError({ ...denial, code: 'invalid_request' }),
      undefined,
    ],
    [
      'an error of another class',
      false,
      new Error('User denied access'),
      undefined,
    ],
  ] as const)('%s returns %s', (_, closes, error, organization) => {
    expect(
      Retry.denied(error, { organization }) === closes,
    ).toMatchInlineSnapshot(`true`)
  })
})

describe('keeps', () => {
  const account = '0x14791697260E4c9A71f18484C9f997B308e59325'
  const expired = { account, organization: 'org_A', user: 'user_1' } as const

  test.each([
    ['the same holder', { ...expired }, true],
    [
      'the same account in lowercase',
      { ...expired, account: account.toLowerCase() as typeof account },
      true,
    ],
    ['another user', { ...expired, user: 'user_2' }, false],
    ['another organization', { ...expired, organization: 'org_B' }, false],
    ['no organization', { ...expired, organization: undefined }, false],
    [
      'another account',
      {
        ...expired,
        account: '0x0000000000000000000000000000000000000001' as const,
      },
      false,
    ],
    ['no access key', { ...expired, account: undefined }, false],
    ['no renewal', undefined, false],
  ] as const)('%s returns %o', (_, renewed, kept) => {
    expect(Retry.keeps({ expired, renewed }) === kept).toMatchInlineSnapshot(
      `true`,
    )
  })

  test('keeps no renewal of an expired access key without an account on chain', () => {
    expect(
      Retry.keeps({
        expired: { ...expired, account: undefined },
        renewed: expired,
      }),
    ).toMatchInlineSnapshot(`false`)
  })

  test('keeps a renewal of no organization for an expired access key of no organization', () => {
    expect(
      Retry.keeps({
        expired: { ...expired, organization: undefined },
        renewed: { ...expired, organization: undefined },
      }),
    ).toMatchInlineSnapshot(`true`)
  })
})

describe('exhausts', () => {
  const to = '0x0000000000000000000000000000000000000002'

  /** Returns a call that sends `amount` of `token`. */
  function transfer(amount: bigint, token: `0x${string}` = pathUsd) {
    const { data, to: contract } = Actions.token.transfer.call({
      amount,
      to,
      token,
    })
    return { data, to: contract }
  }

  const limit = { limit: 1_000_000n, token: pathUsd } as const
  const other = { limit: 1_000_000n, token: otherToken } as const
  const filled = { gas: 21_000n, maxFeePerGas: 1n } as const

  const account = { accessKeyAddress: accessKey, source: 'accessKey' } as const

  const rows: readonly {
    name: string
    /** The token that a read reports as the payer of the fee. */
    payer?: `0x${string}` | undefined
    request: object
    reverts: boolean
    transaction: object | undefined
  }[] = [
    {
      name: 'a transfer of the whole limit',
      request: {
        calls: [transfer(1_000_000n)],
        keyAuthorization: { address: accessKey, limits: [limit] },
      },
      reverts: true,
      transaction: filled,
    },
    {
      name: 'a batch that sums to the whole limit',
      request: {
        calls: [transfer(400_000n), transfer(600_000n)],
        keyAuthorization: { address: accessKey, limits: [limit] },
      },
      reverts: true,
      transaction: filled,
    },
    {
      name: 'a transfer below the limit',
      request: {
        calls: [transfer(999_999n)],
        keyAuthorization: { address: accessKey, limits: [limit] },
      },
      reverts: false,
      transaction: filled,
    },
    {
      name: 'an access key that the chain holds, whose request carries no authorization',
      request: { calls: [transfer(1_000_000n)] },
      reverts: false,
      transaction: filled,
    },
    {
      name: 'an access key without limits',
      request: {
        calls: [transfer(1_000_000n)],
        keyAuthorization: { address: accessKey },
      },
      reverts: false,
      transaction: filled,
    },
    {
      name: 'a fee payer that signs later',
      request: {
        calls: [transfer(1_000_000n)],
        feePayer: true,
        keyAuthorization: { address: accessKey, limits: [limit] },
      },
      reverts: false,
      transaction: filled,
    },
    {
      name: 'a request that already carries a fee payer signature',
      request: {
        calls: [transfer(1_000_000n)],
        feePayerSignature: { r: '0x1', s: '0x1' },
        keyAuthorization: { address: accessKey, limits: [limit] },
      },
      reverts: false,
      transaction: filled,
    },
    {
      name: 'a fill that a fee payer signed',
      request: {
        calls: [transfer(1_000_000n)],
        keyAuthorization: { address: accessKey, limits: [limit] },
      },
      reverts: false,
      transaction: { ...filled, feePayerSignature: { r: '0x1', s: '0x1' } },
    },
    {
      name: 'a fee that another token pays',
      request: {
        calls: [transfer(1_000_000n)],
        keyAuthorization: { address: accessKey, limits: [limit, other] },
      },
      reverts: false,
      transaction: { ...filled, feeToken: otherToken },
    },
    {
      name: 'several limits and the transferred token as the fee token',
      request: {
        calls: [transfer(1_000_000n)],
        feeToken: pathUsd,
        keyAuthorization: { address: accessKey, limits: [limit, other] },
      },
      reverts: true,
      transaction: filled,
    },
    {
      name: 'several limits and no fee token, where the transferred token pays',
      payer: pathUsd,
      request: {
        calls: [transfer(1_000_000n)],
        keyAuthorization: { address: accessKey, limits: [limit, other] },
      },
      reverts: true,
      transaction: filled,
    },
    {
      name: 'several limits and no fee token, where another limit pays',
      payer: otherToken,
      request: {
        calls: [transfer(1_000_000n)],
        keyAuthorization: { address: accessKey, limits: [limit, other] },
      },
      reverts: false,
      transaction: filled,
    },
    {
      name: 'several limits and no known payer',

      request: {
        calls: [transfer(1_000_000n)],
        keyAuthorization: { address: accessKey, limits: [limit, other] },
      },
      reverts: false,
      transaction: filled,
    },
    {
      name: 'a batch that also transfers another token',
      payer: pathUsd,
      request: {
        calls: [transfer(1_000_000n), transfer(1n, otherToken)],
        keyAuthorization: { address: accessKey, limits: [limit, other] },
      },
      reverts: true,
      transaction: filled,
    },
    {
      name: 'a batch whose exhausted limit is not that of the payer',
      payer: pathUsd,
      request: {
        calls: [transfer(1n), transfer(1_000_000n, otherToken)],
        keyAuthorization: { address: accessKey, limits: [limit, other] },
      },
      reverts: false,
      transaction: filled,
    },
    {
      name: 'a batch with a call that is no transfer',

      request: {
        calls: [transfer(1_000_000n), { data: '0x', to: pathUsd }],
        keyAuthorization: { address: accessKey, limits: [limit] },
      },
      reverts: true,
      transaction: filled,
    },
    {
      name: 'an access key that the account of another signer registers',

      request: {
        calls: [transfer(1_000_000n)],
        keyAuthorization: { address: accessKey, limits: [limit] },
        account: { source: 'root' },
      },
      reverts: false,
      transaction: filled,
    },
    {
      name: 'an access key that another access key registers',

      request: {
        calls: [transfer(1_000_000n)],
        keyAuthorization: { address: accessKey, limits: [limit] },
        account: { accessKeyAddress: otherToken, source: 'accessKey' },
      },
      reverts: false,
      transaction: filled,
    },
    {
      name: 'a chain that charges no fee',
      request: {
        calls: [transfer(1_000_000n)],
        keyAuthorization: { address: accessKey, limits: [limit] },
      },
      reverts: false,
      transaction: { ...filled, maxFeePerGas: 0n },
    },
    {
      name: 'a call that is no transfer',
      request: {
        calls: [{ data: '0x', to: pathUsd }],
        keyAuthorization: { address: accessKey, limits: [limit] },
      },
      reverts: false,
      transaction: filled,
    },
    {
      name: 'a response without a transaction',
      request: {
        calls: [transfer(1_000_000n)],
        keyAuthorization: { address: accessKey, limits: [limit] },
      },
      reverts: false,
      transaction: undefined,
    },
  ]

  test.each(rows)('returns $reverts for $name', async (row) => {
    const { payer, request, reverts, transaction } = row

    const retry = Retry.create()
    const error = await retry.limit(
      { account, ...transaction, ...request },
      { payer: () => Promise.resolve(payer) },
    )
    expect(Boolean(error) === reverts).toMatchInlineSnapshot(`true`)
  })

  test('keeps the fee-paying transfer on a local refusal when the relay did not sign', async () => {
    const retry = Retry.create()
    const error = await retry.limit(
      {
        account,
        ...filled,
        calls: [transfer(1_000_000n)],
        keyAuthorization: { address: accessKey, limits: [limit] },
      },
      { payer: () => Promise.resolve(undefined) },
    )
    expect(retry.classify(new Error('transfer', { cause: error })))
      .toMatchInlineSnapshot(`
      {
        "kind": "limit",
        "preflight": {
          "amount": 1000000n,
          "token": "0x20c0000000000000000000000000000000000000",
        },
      }
    `)
  })
})

describe('headless', () => {
  const holder = '0x14791697260E4c9A71f18484C9f997B308e59325'
  const accessKey = { account: holder, chainId: 4217 } as const
  const passkey = { address: holder, owner: 'webAuthn' } as const

  test.each([
    [
      'an account of another owner than a passkey',
      { accessKey, account: { address: holder, owner: 'server' } },
      true,
    ],
    ['a session without an account', { accessKey }, true],
    ['an account of passkeys alone', { accessKey, account: passkey }, false],
    [
      'an account of passkeys alone in lowercase',
      {
        accessKey,
        account: {
          ...passkey,
          address: holder.toLowerCase() as typeof holder,
        },
      },
      false,
    ],
    [
      'an account of passkeys alone, for an access key of another account',
      {
        accessKey,
        account: {
          ...passkey,
          address: '0x0000000000000000000000000000000000000001',
        },
      },
      true,
    ],
    [
      'an account of passkeys alone, for an access key on another chain than the session, as during a switch',
      { accessKey: { ...accessKey, chainId: 42431 }, account: passkey },
      true,
    ],
    [
      'an account of passkeys alone, for an access key beside a session without one',
      { account: passkey },
      true,
    ],
  ] as const)('%s returns %o', (_, session, requests) => {
    expect(
      Retry.headless({ accessKey, session }) === requests,
    ).toMatchInlineSnapshot(`true`)
  })

  const secp256k1 = {
    signature: { r: 1n, s: 1n, yParity: 0 },
    type: 'secp256k1',
  } as const
  const webAuthn = {
    metadata: {
      // The relying party's hash, the flags, and the counter.
      authenticatorData: `0x${'00'.repeat(32)}0500000000`,
      clientDataJSON: '{"type":"webauthn.get"}',
    },
    publicKey: { prefix: 4, x: 1n, y: 1n },
    signature: { r: 1n, s: 1n },
    type: 'webAuthn',
  } as const
  /** The fields of a configurable account's signature with two owners. */
  const configurable = {
    account: holder,
    config: {
      owners: [
        { owner: '0x0000000000000000000000000000000000000001', weight: 1 },
        { owner: '0x0000000000000000000000000000000000000002', weight: 1 },
      ],
      salt: `0x${'00'.repeat(32)}`,
      threshold: 2,
      version: 0n,
    },
    type: 'configurable',
  } as const

  test.each([
    ['a passkey', webAuthn, false],
    [
      'two passkeys',
      { ...configurable, signatures: [webAuthn, webAuthn] },
      false,
    ],
    ['another owner', secp256k1, true],
    [
      'one of two owners with a passkey',
      {
        ...configurable,
        config: { ...configurable.config, threshold: 1 },
        signatures: [webAuthn],
      },
      true,
    ],
    [
      'a passkey and another owner',
      { ...configurable, signatures: [secp256k1, webAuthn] },
      true,
    ],
  ] as const)(
    'an access key that %s signed, for a session without an account',
    (_, signature, requests) => {
      const signed = {
        ...accessKey,
        keyAuthorization: { signature: SignatureEnvelope.toRpc(signature) },
      }

      expect(
        Retry.headless({ accessKey: signed, session: { accessKey } }) ===
          requests,
      ).toMatchInlineSnapshot(`true`)
    },
  )

  test('requests the renewal of an access key that a passkey signed for an account of another owner', () => {
    const signed = {
      ...accessKey,
      keyAuthorization: { signature: SignatureEnvelope.toRpc(webAuthn) },
    }

    expect(
      Retry.headless({
        accessKey: signed,
        session: { accessKey, account: { address: holder, owner: 'server' } },
      }),
    ).toMatchInlineSnapshot(`true`)
  })
})

describe('renewal', () => {
  test('commits a kept renewal', () => {
    expect(
      Retry.renewal({
        aborted: false,
        issued: true,
        kept: true,
        overtaken: false,
        replaced: false,
      }),
    ).toMatchInlineSnapshot(`
      {
        "action": "commit",
        "revoke": false,
      }
    `)
  })

  test("commits a kept renewal that another chain's retry overtook, since the chain's access key stays", () => {
    expect(
      Retry.renewal({
        aborted: false,
        issued: true,
        kept: true,
        overtaken: true,
        replaced: false,
      }),
    ).toMatchInlineSnapshot(`
      {
        "action": "commit",
        "revoke": false,
      }
    `)
  })

  test('rejects a kept renewal after the signal aborted, and revokes it', () => {
    expect(
      Retry.renewal({
        aborted: true,
        issued: true,
        kept: true,
        overtaken: false,
        replaced: false,
      }),
    ).toMatchInlineSnapshot(`
      {
        "action": "abort",
        "revoke": true,
      }
    `)
  })

  test("supersedes a renewal after a change that replaced the chain's access key, which its change ends", () => {
    expect(
      Retry.renewal({
        aborted: true,
        issued: true,
        kept: true,
        overtaken: true,
        replaced: true,
      }),
    ).toMatchInlineSnapshot(`
      {
        "action": "supersede",
        "revoke": false,
      }
    `)
  })

  test('falls back to the sign-in for a renewal of another user, and revokes it', () => {
    expect(
      Retry.renewal({
        aborted: false,
        issued: true,
        kept: false,
        overtaken: false,
        replaced: false,
      }),
    ).toMatchInlineSnapshot(`
      {
        "action": "fallback",
        "revoke": true,
      }
    `)
  })

  test('falls back to the sign-in without a renewal, and revokes nothing', () => {
    expect(
      Retry.renewal({
        aborted: true,
        issued: false,
        kept: false,
        overtaken: false,
        replaced: false,
      }),
    ).toMatchInlineSnapshot(`
      {
        "action": "fallback",
        "revoke": false,
      }
    `)
  })
})

describe('resends', () => {
  test('settled resolves with true without a hold of the access key', async () => {
    const resends = Retry.resends()
    resends.hold(otherToken)

    const settled = await resends.settled(accessKey, { timeout: 60_000 })

    expect(settled).toMatchInlineSnapshot(`true`)
  })

  test('settled resolves with true once each hold ended, also one that started during the wait', async () => {
    const resends = Retry.resends()
    const events: string[] = []
    const first = resends.hold(accessKey)

    const waited = resends
      .settled(accessKey, { timeout: 60_000 })
      .then((settled) => events.push(`settled ${settled}`))
    const second = resends.hold(accessKey)
    first()
    const early = await resends.settled(accessKey, { timeout: 1 })
    events.push('second')
    second()
    await waited

    expect({ early, events }).toMatchInlineSnapshot(`
      {
        "early": false,
        "events": [
          "second",
          "settled true",
        ],
      }
    `)
  })

  test('settled resolves with false once its signal aborts while a hold has not ended', async () => {
    const resends = Retry.resends()
    const controller = new AbortController()
    resends.hold(accessKey)

    const settled = resends.settled(accessKey, {
      signal: controller.signal,
      timeout: 60_000,
    })
    controller.abort()

    expect(await settled).toMatchInlineSnapshot(`false`)
  })

  test('a second end of one hold leaves the other holds of the access key', async () => {
    const resends = Retry.resends()
    const first = resends.hold(accessKey)
    const second = resends.hold(accessKey.toUpperCase().replace('0X', '0x'))

    first()
    first()
    const held = await resends.settled(accessKey, { timeout: 1 })
    second()
    const ended = await resends.settled(accessKey, { timeout: 1 })

    expect({ ended, held }).toMatchInlineSnapshot(`
      {
        "ended": true,
        "held": false,
      }
    `)
  })

  test('check runs the checks of one access key one at a time', async () => {
    const resends = Retry.resends()
    const events: string[] = []
    let open: () => void = () => undefined
    const opened = new Promise<void>((resolve) => {
      open = resolve
    })

    const first = resends.check(accessKey, async () => {
      events.push('first start')
      await opened
      events.push('first end')
    })
    const second = resends.check(accessKey, () => {
      events.push('second')
      return Promise.resolve()
    })
    open()
    await Promise.all([first, second])

    expect(events).toMatchInlineSnapshot(`
      [
        "first start",
        "first end",
        "second",
      ]
    `)
  })

  test('check runs a check of another access key beside a check that waits', async () => {
    const resends = Retry.resends()
    let open: () => void = () => undefined
    const opened = new Promise<void>((resolve) => {
      open = resolve
    })
    const first = resends.check(accessKey, () => opened)

    const other = await resends.check(otherToken, () =>
      Promise.resolve('checked'),
    )
    open()
    await first

    expect(other).toMatchInlineSnapshot(`"checked"`)
  })

  test('check runs after the rejection of an earlier check, which rejects as it is', async () => {
    const resends = Retry.resends()

    const first = resends
      .check(accessKey, () => Promise.reject(new Error('The read failed.')))
      .catch((error: Error) => error.message)
    const second = resends.check(accessKey, () => Promise.resolve('checked'))

    expect(await Promise.all([first, second])).toMatchInlineSnapshot(`
      [
        "The read failed.",
        "checked",
      ]
    `)
  })

  test('a check that waits for settled reads after the send that an earlier check held', async () => {
    const resends = Retry.resends()
    const events: string[] = []
    let land: () => void = () => undefined
    const landed = new Promise<void>((resolve) => {
      land = resolve
    })

    const release = await resends.check(accessKey, () =>
      Promise.resolve(resends.hold(accessKey)),
    )
    void landed.then(() => {
      events.push('sent')
      release()
    })
    const second = resends.check(accessKey, async () => {
      await resends.settled(accessKey, { timeout: 60_000 })
      events.push('read')
    })
    land()
    await second

    expect(events).toMatchInlineSnapshot(`
      [
        "sent",
        "read",
      ]
    `)
  })

  test('check leaves the queue immediately when its signal aborts behind a pending check', async () => {
    const resends = Retry.resends()
    let releaseFirst: () => void = () => undefined
    const firstDone = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const controller = new AbortController()
    const first = resends.check(accessKey, () => firstDone)
    const second = resends.check(
      accessKey,
      () => Promise.resolve('should-not-run'),
      { signal: controller.signal },
    )
    controller.abort(new Error('caller left'))
    const reason = await second.catch((error: Error) => error.message)
    releaseFirst()
    await first

    expect(reason).toMatchInlineSnapshot(`"caller left"`)
  })

  test('check frees the queue for later callers when a pending check times out', async () => {
    const resends = Retry.resends()
    const stuck = resends
      .check(accessKey, () => new Promise<string>(() => undefined), {
        timeout: 20,
      })
      .catch((error: Error) => error.message)
    const next = resends.check(accessKey, () => Promise.resolve('ran'))

    expect(await Promise.all([stuck, next])).toMatchInlineSnapshot(`
      [
        "The check timed out.",
        "ran",
      ]
    `)
  })

  test('records unconfirmed async hashes on hold release and prunes them on confirm', () => {
    const resends = Retry.resends()
    const txHash = `0x${'ab'.repeat(32)}` as const
    const release = resends.hold(accessKey, {
      spend: { amount: 2_000_000n, token: pathUsd },
    })
    release([txHash])
    const before = resends
      .pending(accessKey)
      .map(({ amount, hash, token }) => ({
        amount,
        hash,
        token,
      }))
    resends.confirm(accessKey, [txHash])
    const after = resends.pending(accessKey)

    expect({ after, before }).toMatchInlineSnapshot(`
      {
        "after": [],
        "before": [
          {
            "amount": 2000000n,
            "hash": "0xabababababababababababababababababababababababababababababababab",
            "token": "0x20c0000000000000000000000000000000000000",
          },
        ],
      }
    `)
  })
})

describe('wrap', () => {
  /**
   * Returns the options of a wrap whose target sends through `transport`, and whose fix resolves,
   * and adds its failure's kind to `fixes`.
   */
  function fixing(fixes: Retry.Kind[], transport: Transport | undefined) {
    return {
      enabled: () => true,
      fix: (failure: Retry.Failure) => {
        fixes.push(failure.kind)
        return Promise.resolve()
      },
      signal: undefined,
      skip: new Set<string>(),
      snapshot: () => undefined,
      transport,
    }
  }

  /** Returns the send of a raw transaction through `transport`, a transport of a retry. */
  function sending(transport: Transport) {
    const { request } = transport({})
    return (raw: `0x${string}`) =>
      request({ method: 'eth_sendRawTransaction', params: [raw] })
  }

  test('rejects a failure after the node took a transaction of the call, and sends none again', async () => {
    const retry = Retry.create()
    const sent: unknown[] = []
    const transport = retry.transport(
      // An RPC that records each request that reaches it, and answers it.
      custom(
        {
          request(args) {
            sent.push(args.params)
            return Promise.resolve('0x')
          },
        },
        { retryCount: 0 },
      ),
    )
    const send = sending(transport)
    const fixes: Retry.Kind[] = []
    const client = retry.wrap(
      {
        account: undefined,
        // An action of two transactions, whose account signs no second one without an access key.
        configure: async () => {
          await send('0x01')
          throw new AccessKeyRequiredError()
        },
      },
      fixing(fixes, transport),
    )

    const error = await client.configure().catch((error: Error) => error.name)

    expect(error).toMatchInlineSnapshot(`"Accounts.AccessKeyRequiredError"`)
    expect(sent).toMatchInlineSnapshot(`
      [
        [
          "0x01",
        ],
      ]
    `)
    expect(fixes).toMatchInlineSnapshot(`[]`)
  })

  test('rejects a failure after a transaction of the call got no answer, without a fix', async () => {
    const retry = Retry.create()
    // A closed port: a transaction that the call sends gets no answer.
    const transport = retry.transport(
      http('http://127.0.0.1:9', { retryCount: 0 }),
    )
    const send = sending(transport)
    const fixes: Retry.Kind[] = []
    const client = retry.wrap(
      {
        account: undefined,
        // An action that continues after a failure of its first transaction.
        configure: async () => {
          await send('0x01').catch(() => undefined)
          throw new AccessKeyRequiredError()
        },
      },
      fixing(fixes, transport),
    )

    const error = await client.configure().catch((error: Error) => error.name)

    expect(error).toMatchInlineSnapshot(`"Accounts.AccessKeyRequiredError"`)
    expect(fixes).toMatchInlineSnapshot(`[]`)
  })

  test('rejects a failure while a transaction of the call waits for its answer, and sends none again', async () => {
    const retry = Retry.create()
    const gate = Promise.withResolvers<string>()
    const sent: unknown[] = []
    const transport = retry.transport(
      // An RPC that records each request that reaches it, and answers it once the gate opens.
      custom(
        {
          request(args) {
            sent.push(args.params)
            return gate.promise
          },
        },
        { retryCount: 0 },
      ),
    )
    const send = sending(transport)
    const fixes: Retry.Kind[] = []
    const client = retry.wrap(
      {
        account: undefined,
        // An action of two transactions at once, whose account signs no second one without an
        // access key.
        configure: () =>
          Promise.all([
            send('0x01'),
            Promise.reject(new AccessKeyRequiredError()),
          ]),
      },
      fixing(fixes, transport),
    )

    const result = client.configure().catch((error: Error) => error.name)
    await expect.poll(() => sent.length).toBe(1)
    gate.resolve('0x')
    const error = await result

    expect(error).toMatchInlineSnapshot(`"Accounts.AccessKeyRequiredError"`)
    expect(sent).toMatchInlineSnapshot(`
      [
        [
          "0x01",
        ],
      ]
    `)
    expect(fixes).toMatchInlineSnapshot(`[]`)
  })

  test('rejects a failure after the node took a transaction of the call and ended its wait for the receipt, and sends none again', async () => {
    const retry = Retry.create()
    const sent: unknown[] = []
    const transport = retry.transport(
      // An RPC that records each request that reaches it, and answers it with the timeout of
      // `eth_sendRawTransactionSync`: the node took the transaction, and holds no receipt yet.
      custom(
        {
          request(args) {
            sent.push(args.params)
            return Promise.reject(
              Object.assign(new Error('The receipt timed out.'), { code: 4 }),
            )
          },
        },
        { retryCount: 0 },
      ),
    )
    const { request } = transport({})
    const fixes: Retry.Kind[] = []
    const client = retry.wrap(
      {
        account: undefined,
        // An action that continues after the timeout of its first transaction, as Viem does.
        configure: async () => {
          await request({
            method: 'eth_sendRawTransactionSync',
            params: ['0x01'],
          }).catch(() => undefined)
          throw new AccessKeyRequiredError()
        },
      },
      fixing(fixes, transport),
    )

    const error = await client.configure().catch((error: Error) => error.name)

    expect(error).toMatchInlineSnapshot(`"Accounts.AccessKeyRequiredError"`)
    expect(sent).toMatchInlineSnapshot(`
      [
        [
          "0x01",
        ],
      ]
    `)
    expect(fixes).toMatchInlineSnapshot(`[]`)
  })

  test('fixes a failure after the node refused a transaction of the call, and sends it again', async () => {
    const retry = Retry.create()
    const sent: unknown[] = []
    const transport = retry.transport(
      // An RPC that records each request that reaches it, and refuses it with a JSON-RPC error.
      custom(
        {
          request(args) {
            sent.push(args.params)
            return Promise.reject(
              Object.assign(new Error('Transaction rejected.'), {
                code: -32003,
              }),
            )
          },
        },
        { retryCount: 0 },
      ),
    )
    const send = sending(transport)
    const fixes: Retry.Kind[] = []
    const client = retry.wrap(
      {
        account: undefined,
        // An action that continues after a failure of its first transaction.
        configure: async () => {
          await send('0x01').catch(() => undefined)
          throw new AccessKeyRequiredError()
        },
      },
      fixing(fixes, transport),
    )

    const error = await client.configure().catch((error: Error) => error.name)

    expect(error).toMatchInlineSnapshot(`"Accounts.AccessKeyRequiredError"`)
    expect(sent).toMatchInlineSnapshot(`
      [
        [
          "0x01",
        ],
        [
          "0x01",
        ],
      ]
    `)
    expect(fixes).toMatchInlineSnapshot(`
      [
        "accessKey",
      ]
    `)
  })

  test('fixes a failure during the transactions of another transport of the retry, and sends again', async () => {
    const retry = Retry.create()
    const failure = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<string>()
    const sent: unknown[] = []
    const transport = retry.transport(
      // An RPC that records each request that reaches it, and answers it.
      custom(
        {
          request(args) {
            sent.push(args.params)
            return Promise.resolve('0x')
          },
        },
        { retryCount: 0 },
      ),
    )
    const send = sending(transport)
    // The transport of another client, such as one of another chain.
    const other = sending(
      retry.transport(
        // An RPC that answers `0x02`, and each other request once the gate opens.
        custom(
          {
            request(args) {
              const [raw] = args.params as readonly string[]
              return raw === '0x02' ? Promise.resolve('0x') : gate.promise
            },
          },
          { retryCount: 0 },
        ),
      ),
    )
    const fixes: Retry.Kind[] = []
    const client = retry.wrap(
      {
        account: undefined,
        // An action of one transaction, whose account signs none before the fix.
        transfer: async () => {
          if (fixes.length > 0) return await send('0x01')
          await failure.promise
          throw new AccessKeyRequiredError()
        },
      },
      fixing(fixes, transport),
    )

    const result = client.transfer()
    // The node takes one transaction of the other transport during the call, and holds the answer
    // of a second one past the call's failure.
    await other('0x02')
    const pending = other('0x03')
    failure.resolve()
    await expect.poll(() => fixes.length).toBe(1)
    const hash = await result
    gate.resolve('0x')
    await pending

    expect(hash).toMatchInlineSnapshot(`"0x"`)
    expect(sent).toMatchInlineSnapshot(`
      [
        [
          "0x01",
        ],
      ]
    `)
    expect(fixes).toMatchInlineSnapshot(`
      [
        "accessKey",
      ]
    `)
  })

  test('ends the hold of the fix with only the async hashes that the call returned, not those of other calls of the transport', async () => {
    const retry = Retry.create()
    const hashes = {
      '0x01': `0x${'aa'.repeat(32)}`,
      '0x02': `0x${'bb'.repeat(32)}`,
    } as const
    const transport = retry.transport(
      // An RPC that answers each raw transaction with its hash.
      custom(
        {
          request(args) {
            const [raw] = args.params as readonly (keyof typeof hashes)[]
            return Promise.resolve(hashes[raw!])
          },
        },
        { retryCount: 0 },
      ),
    )
    const send = sending(transport)
    const released: (readonly string[] | undefined)[] = []
    let fixed = false
    const client = retry.wrap(
      {
        account: undefined,
        // An action of one transaction, beside which another call sends through the transport.
        transfer: async () => {
          if (!fixed) throw new AccessKeyRequiredError()
          await send('0x02')
          return await send('0x01')
        },
      },
      {
        ...fixing([], transport),
        fix: () => {
          fixed = true
          return Promise.resolve(
            (pending?: readonly string[]) => void released.push(pending),
          )
        },
      },
    )

    const hash = await client.transfer()

    expect({ hash, released }).toMatchInlineSnapshot(`
      {
        "hash": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "released": [
          [
            "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          ],
        ],
      }
    `)
  })

  test('rejects a failure of a target without the transport that it sends through, without a fix', async () => {
    const retry = Retry.create()
    const fixes: Retry.Kind[] = []
    const client = retry.wrap(
      {
        account: undefined,
        sendTransaction: () => Promise.reject(new AccessKeyRequiredError()),
      },
      fixing(fixes, undefined),
    )

    const error = await client
      .sendTransaction()
      .catch((error: Error) => error.name)

    expect(error).toMatchInlineSnapshot(`"Accounts.AccessKeyRequiredError"`)
    expect(fixes).toMatchInlineSnapshot(`[]`)
  })

  test('requests an access key for a send without one, and rejects a message signature as it is', async () => {
    const retry = Retry.create()
    const fixes: string[] = []
    const client = retry.wrap(
      {
        account: undefined,
        sendTransaction: () => Promise.reject(new AccessKeyRequiredError()),
        signMessage: () => Promise.reject(new AccessKeyRequiredError()),
      },
      {
        enabled: () => true,
        fix: (failure) => {
          fixes.push(failure.kind)
          return Promise.reject(new Error('The dialog closed.'))
        },
        signal: undefined,
        skip: new Set(),
        snapshot: () => undefined,
        transport: retry.transport(http('http://127.0.0.1:9')),
      },
    )

    const signed = await client
      .signMessage()
      .catch((error: Error) => error.name)
    const sent = await client
      .sendTransaction()
      .catch((error: Error) => error.message)

    expect(signed).toMatchInlineSnapshot(`"Accounts.AccessKeyRequiredError"`)
    expect(sent).toMatchInlineSnapshot(`"The dialog closed."`)
    expect(fixes).toMatchInlineSnapshot(`
      [
        "accessKey",
      ]
    `)
  })

  test('requests an access key for a send that names an account of `follows`, and rejects a send of another account as it is', async () => {
    const retry = Retry.create()
    const fixes: string[] = []
    // The account that the preparation of a transaction bound, and the account's root key.
    const bound = { address: '0x0000000000000000000000000000000000000001' }
    const root = { address: '0x0000000000000000000000000000000000000002' }
    const client = retry.wrap(
      {
        account: { address: bound.address },
        // The send's parameters name the account that signs it.
        sendTransaction: (parameters: { account: unknown }) =>
          Promise.reject(
            Object.assign(new AccessKeyRequiredError(), {
              account: parameters.account,
            }),
          ),
      },
      {
        enabled: () => true,
        fix: (failure) => {
          fixes.push(failure.kind)
          return Promise.reject(new Error('The dialog closed.'))
        },
        follows: (account) => account === bound,
        signal: undefined,
        skip: new Set(),
        snapshot: () => undefined,
        transport: retry.transport(http('http://127.0.0.1:9')),
      },
    )

    const other = await client
      .sendTransaction({ account: root })
      .catch((error: Error) => error.name)
    const sent = await client
      .sendTransaction({ account: bound })
      .catch((error: Error) => error.message)

    expect({ fixes, other, sent }).toMatchInlineSnapshot(`
      {
        "fixes": [
          "accessKey",
        ],
        "other": "Accounts.AccessKeyRequiredError",
        "sent": "The dialog closed.",
      }
    `)
  })
})

describe('feeToken', () => {
  const alpha = '0x20c0000000000000000000000000000000000001' as const
  const beta = '0x20c0000000000000000000000000000000000002' as const
  const path = '0x20c0000000000000000000000000000000000000' as const

  test('prefers call feeToken, then transaction chain feeToken, then client fallback', () => {
    expect({
      callOverridesChainAndFallback: Retry.feeToken(
        { chain: { feeToken: beta }, feeToken: alpha },
        { fallback: path },
      ),
      callPathAddressOverridesChain: Retry.feeToken(
        { chain: { feeToken: beta }, feeToken: path },
        { fallback: alpha },
      ),
      callZeroIdFallsBackToChain: Retry.feeToken(
        { chain: { feeToken: beta }, feeToken: 0n },
        { fallback: alpha },
      ),
      callZeroIdFallsBackToClientFallback: Retry.feeToken(
        { feeToken: 0n },
        { fallback: beta },
      ),
      callZeroIdWithoutChainTokenResolvesPath: Retry.feeToken(
        { chain: {}, feeToken: 0n },
        { fallback: beta },
      ),
      chainBigIntOverridesFallback: Retry.feeToken(
        { chain: { feeToken: 1n } },
        { fallback: path },
      ),
      chainOverridesFallback: Retry.feeToken(
        { chain: { feeToken: beta } },
        { fallback: path },
      ),
      chainWithoutFeeTokenClearsFallback: Retry.feeToken(
        { chain: {} },
        { fallback: path },
      ),
      chainZeroIdIgnored: Retry.feeToken(
        { chain: { feeToken: 0n } },
        { fallback: alpha },
      ),
      fallbackWhenNoOverride: Retry.feeToken({}, { fallback: path }),
      fallbackZeroIdIgnored: Retry.feeToken({}, { fallback: 0n }),
      nullChainClearsFallback: Retry.feeToken(
        { chain: null },
        { fallback: path },
      ),
    }).toMatchInlineSnapshot(`
      {
        "callOverridesChainAndFallback": "0x20c0000000000000000000000000000000000001",
        "callPathAddressOverridesChain": "0x20c0000000000000000000000000000000000000",
        "callZeroIdFallsBackToChain": "0x20c0000000000000000000000000000000000002",
        "callZeroIdFallsBackToClientFallback": "0x20c0000000000000000000000000000000000002",
        "callZeroIdWithoutChainTokenResolvesPath": "0x20c0000000000000000000000000000000000000",
        "chainBigIntOverridesFallback": "0x20c0000000000000000000000000000000000001",
        "chainOverridesFallback": "0x20c0000000000000000000000000000000000002",
        "chainWithoutFeeTokenClearsFallback": undefined,
        "chainZeroIdIgnored": undefined,
        "fallbackWhenNoOverride": "0x20c0000000000000000000000000000000000000",
        "fallbackZeroIdIgnored": undefined,
        "nullChainClearsFallback": undefined,
      }
    `)
  })
})

describe('sponsored', () => {
  const sender = '0x0000000000000000000000000000000000000001' as const
  const sponsor = '0x0000000000000000000000000000000000000002' as const

  test('detects relay, boolean feePayer, distinct feePayer account, and feePayerSignature without treating self as sponsored', () => {
    expect({
      distinctAccount: Retry.sponsored(
        { feePayer: { address: sponsor } },
        { account: sender, relayed: false },
      ),
      distinctAddress: Retry.sponsored(
        { feePayer: sponsor },
        { account: sender, relayed: false },
      ),
      feePayerFalse: Retry.sponsored(
        { feePayer: false },
        { account: sender, relayed: false },
      ),
      feePayerSignature: Retry.sponsored(
        { feePayerSignature: null },
        { account: sender, relayed: false },
      ),
      feePayerTrue: Retry.sponsored(
        { feePayer: true },
        { account: sender, relayed: false },
      ),
      plain: Retry.sponsored({}, { account: sender, relayed: false }),
      relayed: Retry.sponsored({}, { account: sender, relayed: true }),
      selfAccount: Retry.sponsored(
        { feePayer: { address: sender } },
        { account: sender, relayed: false },
      ),
      selfAddress: Retry.sponsored(
        { feePayer: sender },
        { account: sender, relayed: false },
      ),
    }).toMatchInlineSnapshot(`
      {
        "distinctAccount": true,
        "distinctAddress": true,
        "feePayerFalse": false,
        "feePayerSignature": true,
        "feePayerTrue": true,
        "plain": false,
        "relayed": true,
        "selfAccount": false,
        "selfAddress": false,
      }
    `)
  })
})
