/**
 * Tests the account of a session on one chain, for a session that holds access keys on several
 * chains.
 * @module
 */
import { Address, Hex, P256, PublicKey } from 'ox'
import { KeyAuthorization, SignatureEnvelope } from 'ox/tempo'
import { Account } from 'viem/tempo'
import { describe, expect, test } from 'vite-plus/test'
import * as Accounts from '../Accounts.js'
import * as AccessKey from './AccessKey.js'
import * as Signer from './Signer.js'
import * as TempoAccount from './TempoAccount.js'

const owner = Account.fromSecp256k1(
  '0x0123456789012345678901234567890123456789012345678901234567890123',
)

const config = Accounts.from({
  chain: 4217,
  clientId: 'https://app.example.com',
  url: 'http://127.0.0.1:9',
})

describe('fromSession', () => {
  test('signs with the live access key of another chain on that chain', async () => {
    const session = {
      accessKey: await createAccessKey({ chainId: 4217, expired: true }),
      accessKeys: [await createAccessKey({ chainId: 42431 })],
    }

    const account = Signer.fromSession(config, session, {
      chainId: 42431,
      signer: 'accessKey',
    })

    expect(account?.source).toMatchInlineSnapshot(`"accessKey"`)
  })

  test('rejects a transaction with AccessKeyRequiredError for an expired access key on the chain, beside a live one on another chain, and names its account', async () => {
    const session = {
      accessKey: await createAccessKey({ chainId: 4217, expired: true }),
      accessKeys: [await createAccessKey({ chainId: 42431 })],
    }

    const account = Signer.fromSession(config, session, {
      chainId: 4217,
      signer: 'accessKey',
    })
    const error = await account
      ?.signTransaction({ chainId: 4217 } as never)
      .catch((error: unknown) => error)

    expect(account?.address).toMatchInlineSnapshot(
      `"0x14791697260E4c9A71f18484C9f997B308e59325"`,
    )
    expect(error).toBeInstanceOf(Accounts.AccessKeyRequiredError)
  })

  test('signs a message with the access key in a keychain envelope with `fallback`, without a read of the chain', async () => {
    const session = { accessKey: await createAccessKey({ chainId: 4217 }) }

    const signature = await Signer.fromSession(config, session, {
      chainId: 4217,
      signer: 'fallback',
    })?.signMessage({ message: 'hello' })

    expect(
      SignatureEnvelope.deserialize(signature!).type,
    ).toMatchInlineSnapshot(`"keychain"`)
  })

  test("reads the account of an expired parked access key's chain for its owner, not the session's account of the instance's chain", async () => {
    const config = Accounts.from({
      chain: 42431,
      clientId: 'https://app.example.com',
      url: 'http://127.0.0.1:9',
    })
    // The session switched to 42431, without an access key there, and holds 42431's account. Its
    // access key on 4217 is parked and expired, so the owner signs there.
    const session = {
      accessKeys: [await createAccessKey({ chainId: 4217, expired: true })],
      account: TempoAccount.deserialize({
        address: owner.address,
        keys: [],
        owner: 'webAuthn',
        realm: { id: 'default', name: 'Tempo' },
      }),
    }

    // Nothing listens at Tempo ID's URL, so the read of the account rejects with a network error.
    const errors = await Promise.all(
      [4217, 31318].map(async (chainId) =>
        Signer.fromSession(config, session, {
          chainId,
          signer: 'fallback',
        })
          ?.signMessage({ message: 'hello' })
          .catch((error: unknown) => error),
      ),
    )

    expect(errors).toMatchInlineSnapshot(`
      [
        [Accounts.RequestError: The account read received no response. Check the connection, and read the account again.],
        [Accounts.RequestError: The account read received no response. Check the connection, and read the account again.],
      ]
    `)
  })
  test("keeps a linked wallet's account, whose signatures require an access key", async () => {
    // A linked wallet signs only in the app that linked it, so without an access key the session's
    // account signs nothing here, and stays signed in.
    const session = {
      account: TempoAccount.deserialize({
        address: owner.address,
        keys: [{ address: owner.address, type: 'linked' }],
        owner: 'linked',
        realm: { id: 'default', name: 'Tempo' },
      }),
    }

    const account = Signer.fromSession(config, session, {
      chainId: 4217,
      signer: 'fallback',
    })
    const error = await account
      ?.signMessage({ message: 'hello' })
      .catch((error: unknown) => error)

    expect(account?.address).toMatchInlineSnapshot(
      `"0x14791697260E4c9A71f18484C9f997B308e59325"`,
    )
    expect(error).toMatchInlineSnapshot(
      `[Accounts.AccessKeyRequiredError: The call needs an access key, but the client's account holds no live access key on the chain. Sign in with an access key on the chain.]`,
    )
  })

  test('signs no message with passkeys for a threshold that only nine passkey approvals reach', async () => {
    const accounts = [1, 2].map((weight) =>
      createPasskeyAccount({ weights: [weight, 1, 1, 1, 1, 1, 1, 1, 1] }),
    )

    // Nine passkeys of weight 1 reach the threshold of 9 only with nine approvals, more than one
    // signature holds, so the message requires an access key. With one of weight 2, eight approvals
    // reach it, and the passkeys sign. Node has no WebAuthn, so that ceremony rejects with WebAuthn's
    // `SignFailedError`.
    const errors = await Promise.all(
      accounts.map(async (account) =>
        Signer.fromSession(
          config,
          { account },
          { chainId: 4217, signer: 'fallback' },
        )
          ?.signMessage({ message: 'hello' })
          .catch((error: unknown) => error),
      ),
    )

    expect(errors.map((error) => (error as Error).constructor.name))
      .toMatchInlineSnapshot(`
      [
        "AccessKeyRequiredError",
        "SignFailedError",
      ]
    `)
  })
})

/** Returns an access key of the owner's account on `options.chainId`, with its private key. */
async function createAccessKey(options: {
  chainId: number
  expired?: boolean | undefined
}) {
  const privateKey =
    '0x0123456789012345678901234567890123456789012345678901234567890124'
  const accessKey = Account.fromSecp256k1(privateKey)
  const authorization = await owner.signKeyAuthorization(
    { address: accessKey.address, type: 'secp256k1' },
    {
      chainId: BigInt(options.chainId),
      ...(options.expired ? { expiry: 1 } : {}),
    },
  )
  return AccessKey.from({
    account: owner.address,
    chainId: options.chainId,
    keyAuthorization: KeyAuthorization.toRpc(authorization),
    privateKey,
  })
}

/**
 * Returns an account on chain 4217 with one of the user's passkeys per entry of `options.weights`,
 * and a passkey owner of another device with weight 9, at threshold 9.
 */
function createPasskeyAccount(options: { weights: readonly number[] }) {
  const passkeys = options.weights.map((weight, index) => {
    const publicKey = PublicKey.toHex(
      P256.getPublicKey({
        privateKey: Hex.padLeft(Hex.fromNumber(index + 1), 32),
      }),
    )
    const address = Address.fromPublicKey(PublicKey.fromHex(publicKey))
    return { address, index, publicKey, weight }
  })
  const other = Address.fromPublicKey(
    P256.getPublicKey({ privateKey: Hex.padLeft('0xff', 32) }),
  )
  const owners = [
    ...passkeys.map(({ address, weight }) => ({ owner: address, weight })),
    { owner: other, weight: 9 },
  ]

  return TempoAccount.deserialize({
    ...Account.serialize(Account.fromConfig({ owners, threshold: 9 })),
    keys: [
      ...passkeys.map(({ address, index, publicKey }) => ({
        address,
        credential: {
          id: `credential-${index}`,
          publicKey,
          rpId: 'example.com',
        },
        type: 'webAuthn',
      })),
      { address: other, type: 'webAuthn' },
    ],
    owner: 'webAuthn',
    realm: { id: 'default', name: 'Tempo' },
  })
}
