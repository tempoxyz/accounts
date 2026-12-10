/**
 * Tests the check of a token exchange's `wallet_upgrade` step: the wallet signs only the in-place
 * upgrade of its own account, with itself as the only owner, on the step's chain.
 * @module
 */
import { Hex } from 'ox'
import { TxEnvelopeTempo } from 'ox/tempo'
import { Actions } from 'viem/tempo'
import { describe, expect, test } from 'vite-plus/test'
import * as WalletUpgrade from './WalletUpgrade.js'

const wallet = '0x00000000000000000000000000000000000000cc'
const other = '0x00000000000000000000000000000000000000dd'
const chainId = 31318

/** Returns a step whose transaction holds `calls`, with `fields` beside them. */
function step(
  options: {
    calls?: readonly TxEnvelopeTempo.Call[] | undefined
    challenge?: Hex.Hex | undefined
    chainId?: number | undefined
    fields?: Partial<TxEnvelopeTempo.TxEnvelopeTempo> | undefined
  } = {},
) {
  const envelope = TxEnvelopeTempo.from({
    calls: options.calls ?? [upgrade(wallet)],
    chainId,
    // A fee payer sponsors the upgrade, so the wallet pays no fee.
    feePayerSignature: null,
    validBefore: Math.floor(Date.now() / 1000) + 120,
    gas: 100_000n,
    maxFeePerGas: 1n,
    maxPriorityFeePerGas: 1n,
    nonce: 0n,
    ...options.fields,
  })
  return {
    account: wallet,
    challenge: options.challenge ?? TxEnvelopeTempo.getSignPayload(envelope),
    chainId: Hex.fromNumber(options.chainId ?? chainId),
    transaction: TxEnvelopeTempo.serialize(envelope),
  }
}

/** Returns the upgrade call whose only owner is `owner`. */
function upgrade(owner: `0x${string}`) {
  return Actions.accounts.upgrade.call({
    owners: [{ owner, weight: 1 }],
    threshold: 1,
  })
}

describe('digest', () => {
  test('returns the signing digest of the upgrade of the wallet own account', () => {
    const valid = step()

    expect(
      WalletUpgrade.digest(valid, { chainId, wallet }) === valid.challenge,
    ).toMatchInlineSnapshot(`true`)
  })

  const refused = [
    ['a step for another account', { ...step(), account: other }],
    [
      'an upgrade whose owner is another address',
      step({ calls: [upgrade(other)] }),
    ],
    [
      'an upgrade beside another call',
      step({
        calls: [
          upgrade(wallet),
          Actions.token.transfer.call({
            amount: 1n,
            to: other,
            token: '0x20c0000000000000000000000000000000000000',
          }),
        ],
      }),
    ],
    [
      'a call that sends value',
      step({ calls: [{ ...upgrade(wallet), value: 1n }] }),
    ],
    [
      'a transaction without an expiry',
      step({ fields: { validBefore: undefined } }),
    ],
    [
      'a transaction that expires after the chain limit',
      step({ fields: { validBefore: Math.floor(Date.now() / 1000) + 3600 } }),
    ],
    [
      'an expired transaction',
      step({ fields: { validBefore: Math.floor(Date.now() / 1000) - 1 } }),
    ],
    [
      "a step that names another chain than the sign-in's",
      step({ chainId: 1 }),
    ],
    // The step names the same chain, but only the instance's chain counts.
    [
      "a transaction on another chain than the sign-in's",
      step({ chainId: 1, fields: { chainId: 1 } }),
    ],
    [
      'a transaction that no fee payer sponsors, whose fees the wallet pays',
      step({
        fields: {
          feePayerSignature: undefined,
          gas: 10_000_000n,
          maxFeePerGas: 10n ** 18n,
          maxPriorityFeePerGas: 10n ** 18n,
        },
      }),
    ],
    [
      'a challenge that is not the transaction digest',
      step({ challenge: `0x${'11'.repeat(32)}` }),
    ],
    ['a malformed transaction', { ...step(), transaction: '0x76deadbeef' }],
  ] as const

  for (const [name, entry] of refused)
    test(`returns undefined for ${name}`, () => {
      expect(
        WalletUpgrade.digest(entry, { chainId, wallet }),
      ).toMatchInlineSnapshot(`undefined`)
    })
})
