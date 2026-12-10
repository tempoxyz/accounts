/**
 * Tests of which Tempo Account address an app reuses without a read.
 * @module
 */
import { Account } from 'viem/tempo'
import { describe, expect, test } from 'vite-plus/test'
import * as LinkedWallet from './LinkedWallet.js'
import * as TempoAccount from './TempoAccount.js'

const owner = '0x1111111111111111111111111111111111111111'

/** Returns a Tempo Account whose owner keys are `keys`. */
function account(...keys: readonly TempoAccount.TempoAccount.Key[]) {
  return TempoAccount.from({
    ...Account.fromConfig({ owners: [owner] }),
    keys,
    owner: keys[0]!.type,
    realm: { id: 'default', name: 'Tempo' },
  })
}

describe('LinkedWallet.reusable', () => {
  test('reuses an account with a passkey, and no account that only linked wallets own', () => {
    const rows = {
      none: undefined,
      otherApp: account({
        address: owner,
        app: { clientId: 'other-app' },
        type: 'linked',
      }),
      coOwned: account(
        { address: owner, app: { clientId: 'tempo-cash' }, type: 'linked' },
        { address: owner, type: 'webAuthn' },
      ),
      passkey: account({ address: owner, type: 'webAuthn' }),
      sameApp: account({
        address: owner,
        app: { clientId: 'tempo-cash' },
        type: 'linked',
      }),
      unnamedApp: account({ address: owner, type: 'linked' }),
    }

    const reused = Object.fromEntries(
      Object.entries(rows).map(([name, entry]) => [
        name,
        LinkedWallet.reusable(entry),
      ]),
    )

    expect(reused).toMatchInlineSnapshot(`
      {
        "coOwned": "0xCbB727E2489C904A905420E794e8275B6150bfE1",
        "none": undefined,
        "otherApp": undefined,
        "passkey": "0xCbB727E2489C904A905420E794e8275B6150bfE1",
        "sameApp": undefined,
        "unnamedApp": undefined,
      }
    `)
  })
})
