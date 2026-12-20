/**
 * Tests of which Tempo Account address an app reuses without a read.
 * @module
 */
import { Account } from 'viem/tempo'
import { describe, expect, test } from 'vite-plus/test'
import * as LinkedWallet from './LinkedWallet.js'
import * as TempoAccount from './TempoAccount.js'

const owner = '0x1111111111111111111111111111111111111111'

/** The passkey of the user, which holds the owner key. */
const credential = {
  id: 'credential-1',
  publicKey: '0x04',
  rpId: 'tempo.xyz',
} as const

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
  test("reuses an account with the user's passkey, and no account that only linked wallets own", () => {
    const rows = {
      none: undefined,
      otherApp: account({
        address: owner,
        app: { clientId: 'other-app' },
        type: 'linked',
      }),
      coOwned: account(
        { address: owner, app: { clientId: 'tempo-cash' }, type: 'linked' },
        { address: owner, credential, type: 'webAuthn' },
      ),
      coOwnedWithoutCredential: account(
        { address: owner, app: { clientId: 'tempo-cash' }, type: 'linked' },
        { address: owner, type: 'webAuthn' },
      ),
      passkey: account({ address: owner, credential, type: 'webAuthn' }),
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
        "coOwnedWithoutCredential": undefined,
        "none": undefined,
        "otherApp": undefined,
        "passkey": "0xCbB727E2489C904A905420E794e8275B6150bfE1",
        "sameApp": undefined,
        "unnamedApp": undefined,
      }
    `)
  })
})

describe('LinkedWallet.held', () => {
  test("reuses a passkey account, or an access key's account, and reads a linked-only account or one after an unlink at its address", () => {
    const wallet = '0x2222222222222222222222222222222222222222'
    const passkey = account({ address: owner, credential, type: 'webAuthn' })
    const linked = account({
      address: owner,
      app: { clientId: 'tempo-cash' },
      type: 'linked',
    })
    const keyed = {
      accessKey: { account: wallet, chainId: 4217 },
      accessToken: 'access-token',
      user: { id: 'user_1' },
    }
    const rows = {
      accessKey: keyed,
      accessKeyOnAnotherChain: {
        ...keyed,
        accessKey: { ...keyed.accessKey, chainId: 42431 },
      },
      afterUnlink: { ...keyed, unlinks: 1 },
      linkedOnly: { ...keyed, account: linked },
      passkeyAfterUnlink: { ...keyed, account: passkey, unlinks: 1 },
      signedOut: undefined,
    }

    const held = Object.fromEntries(
      Object.entries(rows).map(([name, session]) => [
        name,
        LinkedWallet.held(session as never, { chainId: 4217, selected: 4217 }),
      ]),
    )

    expect(held).toMatchInlineSnapshot(`
      {
        "accessKey": {
          "address": "0x2222222222222222222222222222222222222222",
          "reused": true,
        },
        "accessKeyOnAnotherChain": undefined,
        "afterUnlink": {
          "address": "0x2222222222222222222222222222222222222222",
          "reused": false,
        },
        "linkedOnly": {
          "address": "0xCbB727E2489C904A905420E794e8275B6150bfE1",
          "reused": false,
        },
        "passkeyAfterUnlink": {
          "address": "0xCbB727E2489C904A905420E794e8275B6150bfE1",
          "reused": true,
        },
        "signedOut": undefined,
      }
    `)
  })
})
