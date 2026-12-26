/**
 * Tests which transaction requests name the deposit of a channel.
 * @module
 */
import { encodeFunctionData } from 'viem'
import { Abis, Addresses } from 'viem/tempo'
import { describe, expect, test } from 'vite-plus/test'
import * as Deposit from './Deposit.js'

const account = '0x70c5d1c2a2d8a1d1cbbd8c4f3f1e2b0a9d8c7b6a'

const hash = `0x${'11'.repeat(32)}` as const

const pathUsd = '0x20c0000000000000000000000000000000000000'

const open = {
  data: encodeFunctionData({
    abi: Abis.tip20ChannelReserve,
    args: [account, account, pathUsd, 50_000n, hash, account],
    functionName: 'open',
  }),
  to: Addresses.tip20ChannelReserve,
}

const topUp = {
  data: encodeFunctionData({
    abi: Abis.tip20ChannelReserve,
    args: [
      {
        authorizedSigner: account,
        expiringNonceHash: hash,
        operator: account,
        payee: account,
        payer: account,
        salt: hash,
        token: pathUsd,
      },
      20_000n,
    ],
    functionName: 'topUp',
  }),
  to: Addresses.tip20ChannelReserve,
}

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

  test('returns undefined for a deposit behind a swap, another contract, malformed data, and a request without calls', () => {
    expect(
      [
        { calls: [{ data: '0x', to: pathUsd }, open] },
        { calls: [{ ...open, to: pathUsd }] },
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
        undefined,
      ]
    `)
  })
})
