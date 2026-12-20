/**
 * Tests the claim of an account with real keys: the claim of each key type and account shape, the
 * check of the claim's transaction, the key's signature of its digest, and its bundle boundaries.
 * @module
 */
import * as Path from 'node:path'
import * as Util from 'node:util'
import { Address, Hex, PublicKey, WebCryptoP256 } from 'ox'
import { AccountConfig, SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import type { LocalAccount } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { Account, Actions, Addresses } from 'viem/tempo'
import { rolldown } from 'vite/rolldown'
import { describe, expect, test } from 'vite-plus/test'
import * as Accounts from '../Accounts.js'
import * as Claim from './Claim.js'

/** The passkey that each claim hands the account to. */
const passkey = '0x3333333333333333333333333333333333333333' as const

/** An instance whose Tempo ID no request reaches. The claims here send no request. */
const auth = Accounts.from({
  chain: 'testnet',
  clientId: 'cli:acme-example',
  url: 'http://127.0.0.1:9',
})

/** The keys of a claim: one of each type that `Claim.from` takes. */
const keys = {
  p256: Account.fromP256(
    '0x7c1a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708',
  ),
  secp256k1: Account.fromSecp256k1(
    '0x5c6c8a8c1e1bf2d6f9c6f0e1d9a7b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4',
  ),
  webCrypto: Account.fromWebCryptoP256(await WebCryptoP256.createKeyPair()),
} as const

/** Returns the configurable account whose initial configuration lists `key` alone. */
function configurable(key: LocalAccount) {
  return Account.fromConfig({
    owners: [{ owner: key, weight: 1 }],
    salt: '0x0000000000000000000000000000000000000000000000000000000000000001',
    threshold: 1,
  })
}

/**
 * The `authorizeKey` call that Tempo ID sends for a claim with an access key, as recorded bytes:
 * the secp256k1 key of `keys.secp256k1`, allowed any call without limits until 1767225600. Viem
 * has no action that builds the call, and precompile calls are never encoded here.
 */
const authorizeKey =
  '0x980a6025000000000000000000000000d73a9a3aacee8df5151f80a5f1d2bf5500191d8e00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000060000000000000000000000000000000000000000000000000000000006955b900000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000a0000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000000c000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000' as const

/**
 * Returns the recorded `authorizeKey` call for `key` with `signatureType`, 0 for secp256k1 and 1
 * for P256, until 4102444800.
 */
function authorizeKeyOf(key: Address.Address, signatureType: number) {
  return authorizeKey
    .replace((1767225600).toString(16), (4102444800).toString(16))
    .replace(
      keys.secp256k1.address.slice(2).toLowerCase(),
      key.slice(2).toLowerCase(),
    )
    .replace(
      `${'0'.repeat(64)}${'0'.repeat(62)}60`,
      `${Hex.fromNumber(signatureType, { size: 32 }).slice(2)}${'0'.repeat(62)}60`,
    ) as Hex.Hex
}

/**
 * Returns the transaction of `claim`, as Tempo ID builds it, and the digest that the key signs: the
 * update of a configurable account's owners, or the upgrade of a root account in place, to the
 * passkey alone, after the authorization of the claim's access key, if any.
 */
function transaction(
  claim: Claim.Claim,
  options: {
    calls?: ((calls: readonly Call[]) => readonly Call[]) | undefined
    envelope?: Partial<TxEnvelopeTempo.TxEnvelopeTempo> | undefined
  } = {},
) {
  const config = claim.config ? AccountConfig.from(claim.config) : undefined
  const nextConfig = {
    owners: [{ owner: passkey, weight: 1 }],
    threshold: 1,
  } as const
  const key = claim.config?.owners[0]?.owner ?? claim.account
  const change = (
    config
      ? Actions.accounts.updateConfig.call({
          currentConfig: config,
          nextConfig,
        })
      : Actions.accounts.upgrade.call(nextConfig)
  ) as Call
  const calls: Call[] = [
    ...(claim.accessKey
      ? [
          {
            data: authorizeKeyOf(key, claim.key.type === 'secp256k1' ? 0 : 1),
            to: Addresses.accountKeychain as Hex.Hex,
          },
        ]
      : []),
    change,
  ]
  // Tempo ID's transaction expires 270 seconds after it builds it, with a fee of 0.02 USD at most.
  const envelope = TxEnvelopeTempo.from({
    calls: [...(options.calls ? options.calls(calls) : calls)],
    chainId: claim.chain,
    gas: 1_000_000n,
    maxFeePerGas: 20_000_000_000n,
    maxPriorityFeePerGas: 0n,
    nonce: 0n,
    validBefore: Math.floor(Date.now() / 1000) + 270,
    ...options.envelope,
  } as TxEnvelopeTempo.TxEnvelopeTempo)
  const payload = TxEnvelopeTempo.getSignPayload(envelope)
  return {
    digest: config
      ? AccountConfig.getSignPayload({
          account: claim.account,
          config,
          payload,
        })
      : payload,
    transaction: TxEnvelopeTempo.serialize(envelope),
  }
}

type Call = { data: Hex.Hex; to: Hex.Hex; value?: bigint | undefined }

/** Returns the message of each refusal of `pendings`. */
async function refusals(
  pendings: readonly ReturnType<typeof transaction>[],
  claim: Claim.Claim,
) {
  const errors = await Promise.all(
    pendings.map(
      (pending) =>
        Claim.verify(pending, claim).catch(
          (error: unknown) => error,
        ) as Promise<Accounts.RequestError>,
    ),
  )
  return errors.map((error) => error.message)
}

describe('from', () => {
  test('returns the claim of a root account of each key type, which names the key', async () => {
    const claims = await Promise.all(
      [
        keys.secp256k1,
        keys.p256,
        privateKeyToAccount(
          '0x5c6c8a8c1e1bf2d6f9c6f0e1d9a7b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4',
        ),
      ].map(async (account) =>
        Claim.toJson((await Claim.from(auth, { account })).claim),
      ),
    )

    expect(claims).toMatchInlineSnapshot(`
      [
        {
          "account": "0xd73A9A3AACee8Df5151F80a5F1D2bf5500191d8E",
          "chain": 42431,
          "key": {
            "type": "secp256k1",
          },
        },
        {
          "account": "0x6D4A786F5852D89f4CBA46877397ADfaA3bF9Ad3",
          "chain": 42431,
          "key": {
            "public_key": "0x042c0414599e19133b6ec037577b6a66df5b6c5d74b8e7e21e44d928db73b41da5de5aefdb52eaf93dc45f3b54f5a593c24afde18da9bf24f2cbfe13b67b4024b7",
            "type": "p256",
          },
        },
        {
          "account": "0xd73A9A3AACee8Df5151F80a5F1D2bf5500191d8E",
          "chain": 42431,
          "key": {
            "type": "secp256k1",
          },
        },
      ]
    `)
  })

  test('names a WebCrypto key, which signs the SHA-256 hash of the digest', async () => {
    const { claim } = await Claim.from(auth, { account: keys.webCrypto })

    expect(claim.key.type).toMatchInlineSnapshot(`"webCrypto"`)
    expect(
      Address.isEqual(
        Address.fromPublicKey(PublicKey.fromHex(claim.key.publicKey!)),
        keys.webCrypto.address,
      ),
    ).toMatchInlineSnapshot(`true`)
  })

  test('returns the claim of a configurable account whose one owner is a P256 key, with its access key', async () => {
    const account = configurable(keys.p256)

    const claimed = await Claim.from(auth, {
      accessKey: {
        expiry: 4102444800,
        limits: [
          {
            limit: 10_000_000n,
            token: '0x20c0000000000000000000000000000000000000',
          },
        ],
      },
      account,
    })

    expect(Claim.toJson(claimed.claim)).toMatchInlineSnapshot(`
      {
        "access_key": {
          "address": "0x6D4A786F5852D89f4CBA46877397ADfaA3bF9Ad3",
          "expiry": 4102444800,
          "limits": [
            {
              "limit": "0x989680",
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
        },
        "account": "0xF34bDed81f6355fc87f3bA6a007d7Ec1eB473310",
        "chain": 42431,
        "config": {
          "owners": [
            {
              "owner": "0x6D4A786F5852D89f4CBA46877397ADfaA3bF9Ad3",
              "weight": 1,
            },
          ],
          "salt": "0x0000000000000000000000000000000000000000000000000000000000000001",
          "threshold": 1,
        },
        "key": {
          "public_key": "0x042c0414599e19133b6ec037577b6a66df5b6c5d74b8e7e21e44d928db73b41da5de5aefdb52eaf93dc45f3b54f5a593c24afde18da9bf24f2cbfe13b67b4024b7",
          "type": "p256",
        },
      }
    `)
    expect({
      keyId: claimed.keyAuthorization.keyId,
      keyType: claimed.keyAuthorization.keyType,
    }).toMatchInlineSnapshot(`
      {
        "keyId": "0x6D4A786F5852D89f4CBA46877397ADfaA3bF9Ad3",
        "keyType": "p256",
      }
    `)
  })

  test('throws `invalid_claim` before any request for a key that is no secp256k1 or P256 key', async () => {
    const accessKey = Account.fromSecp256k1(
      '0x5c6c8a8c1e1bf2d6f9c6f0e1d9a7b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4',
      { access: keys.p256 },
    )
    const webAuthn = Account.fromHeadlessWebAuthn(
      '0x7c1a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708',
      { origin: 'https://example.com', rpId: 'example.com' },
    )

    const errors = await Promise.all(
      [accessKey, webAuthn].map((account) =>
        Claim.from(auth, { account }).catch((error: Accounts.RequestError) => ({
          message: error.message,
          reason: error.reason,
        })),
      ),
    )

    expect(errors).toMatchInlineSnapshot(`
      [
        {
          "message": "Invalid \`claim\`: the key of the account is no secp256k1 or P256 key that signs here. Pass a key that \`Account.fromSecp256k1\`, \`Account.fromP256\`, or \`Account.fromWebCryptoP256\` returns.",
          "reason": "invalid_claim",
        },
        {
          "message": "Invalid \`claim\`: the key of the account is no secp256k1 or P256 key that signs here. Pass a key that \`Account.fromSecp256k1\`, \`Account.fromP256\`, or \`Account.fromWebCryptoP256\` returns.",
          "reason": "invalid_claim",
        },
      ]
    `)
  })

  test('throws `invalid_claim` that quotes none of a private key in place of the public key of a P256 key', async () => {
    const privateKey =
      '0x7c1a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708' as const
    const account = { ...keys.p256, publicKey: privateKey }

    const error = (await Claim.from(auth, { account }).catch(
      (error: unknown) => error,
    )) as Accounts.RequestError

    expect({
      cause: error.cause,
      message: error.message,
      reason: error.reason,
    }).toMatchInlineSnapshot(`
      {
        "cause": undefined,
        "message": "Invalid \`claim\`: the P256 key holds no public key, such as a private key in its place. Pass the account that \`Account.fromP256\` or \`Account.fromWebCryptoP256\` returns.",
        "reason": "invalid_claim",
      }
    `)
  })
})

describe('sign', () => {
  test('throws `invalid_claim` for a key that is not the key of the claim, such as the owner of a configurable account at the address of a root account', async () => {
    const { claim } = await Claim.from(auth, { account: keys.p256 })
    const impostor = {
      ...configurable(keys.secp256k1),
      address: keys.p256.address,
    }

    const error = (await Claim.sign(transaction(claim), {
      claim,
      owner: Claim.key(impostor),
    }).catch((error: unknown) => error)) as Accounts.RequestError

    expect({
      message: error.message,
      reason: error.reason,
    }).toMatchInlineSnapshot(`
      {
        "message": "Invalid \`claim\`: the key of the account is not the key that the claim names. Pass the account that the request named as \`claim\`.",
        "reason": "invalid_claim",
      }
    `)
  })

  test("returns the key's signature of the digest, for each key type of a root account and of a configurable account", async () => {
    const accounts = Object.values(keys).flatMap((key) => [
      key,
      configurable(key),
    ])

    const verified = await Promise.all(
      accounts.map(async (account) => {
        const { claim, owner } = await Claim.from(auth, { account })
        const pending = transaction(claim)
        const signature = await Claim.sign(pending, { claim, owner })
        return {
          key: claim.key.type,
          root: !claim.config,
          valid: SignatureEnvelope.verify(SignatureEnvelope.from(signature), {
            address: owner.address,
            payload: pending.digest,
          }),
        }
      }),
    )

    expect(verified).toMatchInlineSnapshot(`
      [
        {
          "key": "p256",
          "root": true,
          "valid": true,
        },
        {
          "key": "p256",
          "root": false,
          "valid": true,
        },
        {
          "key": "secp256k1",
          "root": true,
          "valid": true,
        },
        {
          "key": "secp256k1",
          "root": false,
          "valid": true,
        },
        {
          "key": "webCrypto",
          "root": true,
          "valid": true,
        },
        {
          "key": "webCrypto",
          "root": false,
          "valid": true,
        },
      ]
    `)
  })

  test('returns the signature of a sponsored upgrade with an access key, whose fee the account does not pay', async () => {
    const { claim, owner } = await Claim.from(auth, {
      accessKey: {
        expiry: 4102444800,
        scopes: 'any',
        limits: undefined,
      } as never,
      account: keys.p256,
    })
    const pending = transaction(claim, {
      envelope: { feePayerSignature: null, maxFeePerGas: 10n ** 18n },
    })

    const signature = await Claim.sign(pending, { claim, owner })

    expect(
      SignatureEnvelope.verify(SignatureEnvelope.from(signature), {
        address: owner.address,
        payload: pending.digest,
      }),
    ).toMatchInlineSnapshot(`true`)
  })
})

describe('verify', () => {
  test('returns the digest of a claim that an earlier release saved without `key`, whose key is secp256k1', async () => {
    const { claim } = await Claim.from(auth, {
      accessKey: {
        expiry: 4102444800,
        scopes: 'any',
        limits: undefined,
      } as never,
      account: configurable(keys.secp256k1),
    })
    const { key: _key, ...saved } = claim
    const pending = transaction(claim)

    const digest = await Claim.verify(pending, saved as Claim.Claim)

    expect(digest === pending.digest).toMatchInlineSnapshot(`true`)
  })

  test('refuses an upgrade of a root account to other owners, an update in its place, another call, or an authorization of the key as secp256k1', async () => {
    const { claim } = await Claim.from(auth, { account: keys.p256 })
    const withAccessKey = {
      ...claim,
      accessKey: { address: keys.p256.address, expiry: 4102444800 },
    }

    const messages = [
      ...(await refusals(
        [
          transaction(claim, {
            calls: () => [
              Actions.accounts.upgrade.call({
                owners: [
                  { owner: passkey, weight: 1 },
                  { owner: keys.p256.address, weight: 1 },
                ],
                threshold: 1,
              }),
            ],
          }),
          transaction(claim, {
            calls: () => [
              Actions.accounts.upgrade.call({
                owners: [{ owner: keys.p256.address, weight: 1 }],
                threshold: 1,
              }),
            ],
          }),
          transaction(claim, {
            calls: () => [
              Actions.accounts.updateConfig.call({
                currentConfig: AccountConfig.from({
                  owners: [{ owner: keys.p256.address, weight: 1 }],
                  threshold: 1,
                }),
                nextConfig: {
                  owners: [{ owner: passkey, weight: 1 }],
                  threshold: 1,
                },
              }),
            ],
          }),
          transaction(claim, {
            calls: (calls) => [
              ...calls,
              { data: '0x', to: '0x4444444444444444444444444444444444444444' },
            ],
          }),
        ],
        claim,
      )),
      ...(await refusals(
        [
          transaction(withAccessKey, {
            calls: ([, upgrade]) => [
              {
                data: authorizeKeyOf(keys.p256.address, 0),
                to: Addresses.accountKeychain,
              },
              upgrade!,
            ],
          }),
        ],
        withAccessKey,
      )),
    ]

    expect(messages).toMatchInlineSnapshot(`
      [
        "Invalid claim: Tempo ID sent a claim transaction that does not hand the account to one owner of weight 1. Nothing was signed, and the owner key keeps the account. Start the claim again.",
        "Invalid claim: Tempo ID sent a claim transaction that keeps the owner key as an owner of the account. Nothing was signed, and the owner key keeps the account. Start the claim again.",
        "Invalid claim: Tempo ID sent a claim transaction that does not upgrade the account. Nothing was signed, and the owner key keeps the account. Start the claim again.",
        "Invalid claim: Tempo ID sent a claim transaction that makes other calls than the upgrade of the account. Nothing was signed, and the owner key keeps the account. Start the claim again.",
        "Invalid claim: Tempo ID sent a claim transaction that authorizes another key than the owner key. Nothing was signed, and the owner key keeps the account. Start the claim again.",
      ]
    `)
  })
})

describe('from (bundle)', () => {
  test('loads no module with a dynamic import that the root entry imports statically, so a bundler logs no warning', async () => {
    const logs: string[] = []
    const build = await rolldown({
      input: 'entry',
      onLog: (_level, log) => {
        if (log.code === 'INEFFECTIVE_DYNAMIC_IMPORT')
          logs.push(
            /src\/\S+\.ts/.exec(Util.stripVTControlCharacters(log.message))![0],
          )
      },
      platform: 'browser',
      plugins: [
        {
          load: (id) =>
            id === 'entry'
              ? `export { Accounts } from ${JSON.stringify(Path.join(import.meta.dirname, '..', 'index.ts'))}`
              : undefined,
          name: 'entry',
          resolveId: (id) => (id === 'entry' ? id : undefined),
        },
      ],
    })
    await build.generate({ format: 'esm' })
    await build.close()

    expect(logs).toMatchInlineSnapshot(`[]`)
  })
})
