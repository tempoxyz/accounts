/**
 * Tests which transaction requests name the deposit of a channel.
 * @module
 */
import { http } from 'viem'
import { Actions } from 'viem/tempo'
import { describe, expect, test } from 'vite-plus/test'
import * as Deposit from './Deposit.js'

const account = '0x70c5d1c2a2d8a1d1cbbd8c4f3f1e2b0a9d8c7b6a'

const hash = `0x${'11'.repeat(32)}` as const

const pathUsd = '0x20c0000000000000000000000000000000000000'

const open = Actions.channel.open.call({
  authorizedSigner: account,
  deposit: 50_000n,
  payee: account,
  token: pathUsd,
})

const topUp = Actions.channel.topUp.call({
  additionalDeposit: 20_000n,
  channel: {
    authorizedSigner: account,
    expiringNonceHash: hash,
    operator: account,
    payee: account,
    payer: account,
    salt: hash,
    token: pathUsd,
  },
})

describe('create', () => {
  test('drops the earlier deposit when a fill behind a swap reuses the refusal', async () => {
    const deposits = Deposit.create()
    const transport = deposits.transport(http('https://rpc.example.com'))({})
    // An aborted signal makes Viem reject both requests with the same error.
    const signal = AbortSignal.abort(new Error('The request ended.'))
    const fill = (calls: readonly unknown[]) =>
      transport.request(
        { method: 'eth_fillTransaction', params: [{ calls }] },
        { signal },
      )

    await expect(fill([open])).rejects.toThrow('The request ended.')
    expect(deposits.of(signal.reason)?.amount).toMatchInlineSnapshot(`50000n`)

    await expect(fill([{ data: '0x', to: pathUsd }, open])).rejects.toThrow(
      'The request ended.',
    )
    expect(deposits.of(signal.reason)).toMatchInlineSnapshot(`undefined`)
  })
})

describe('from', () => {
  test('returns the deposit of a call that opens or tops up a channel', () => {
    expect([open, topUp].map((call) => Deposit.from({ calls: [call] })))
      .toMatchInlineSnapshot(`
        [
          {
            "amount": 50000n,
            "token": "0x20C0000000000000000000000000000000000000",
          },
          {
            "amount": 20000n,
            "token": "0x20C0000000000000000000000000000000000000",
          },
        ]
      `)
  })

  test('returns the deposit into a custom escrow, also with a malformed address', () => {
    expect(
      [account, '0x1234'].map((to) =>
        Deposit.from({ calls: [{ ...open, to }] }),
      ),
    ).toMatchInlineSnapshot(`
      [
        {
          "amount": 50000n,
          "token": "0x20C0000000000000000000000000000000000000",
        },
        {
          "amount": 50000n,
          "token": "0x20C0000000000000000000000000000000000000",
        },
      ]
    `)
  })

  test('returns undefined for a deposit behind a swap, malformed data, and a request without calls', () => {
    expect(
      [
        { calls: [{ data: '0x', to: pathUsd }, open] },
        { calls: [{ ...open, data: '0x12345678' }] },
        {},
        undefined,
      ].map(Deposit.from),
    ).toMatchInlineSnapshot(`
      [
        undefined,
        undefined,
        undefined,
        undefined,
      ]
    `)
  })
})
