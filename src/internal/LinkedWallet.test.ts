/**
 * Tests of which Tempo Account address an app reuses without a read.
 * @module
 */
import { Account } from 'viem/tempo'
import { describe, expect, test } from 'vite-plus/test'
import * as LinkedWallet from './LinkedWallet.js'
import * as TempoAccount from './TempoAccount.js'

const owner = '0x1111111111111111111111111111111111111111'

/** Returns a Tempo Account whose one owner key is `key`. */
function account(key: TempoAccount.TempoAccount.Key) {
  return TempoAccount.from({
    ...Account.fromConfig({ owners: [owner] }),
    keys: [key],
    owner: key.type,
    realm: { id: 'default', name: 'Tempo' },
  })
}

describe('LinkedWallet.reusable', () => {
  test('reuses a passkey account and a wallet that the app linked, and no other linked wallet', () => {
    const rows = {
      none: undefined,
      otherApp: account({
        address: owner,
        app: { clientId: 'other-app' },
        type: 'linked',
      }),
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
        LinkedWallet.reusable(entry, { clientId: 'tempo-cash' }),
      ]),
    )

    expect(reused).toMatchInlineSnapshot(`
      {
        "none": undefined,
        "otherApp": undefined,
        "passkey": "0xCbB727E2489C904A905420E794e8275B6150bfE1",
        "sameApp": "0xCbB727E2489C904A905420E794e8275B6150bfE1",
        "unnamedApp": undefined,
      }
    `)
  })
})
