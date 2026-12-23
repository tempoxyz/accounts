/**
 * Tests the authorization that `authorization` builds from Tempo ID's response, and its refusal of a
 * key authorization of another access key or whose key ID is no address.
 * @module
 */
import { Address, Base64, P256, PublicKey, Secp256k1 } from 'ox'
import { KeyAuthorization } from 'ox/tempo'
import { Account } from 'viem/tempo'
import { describe, expect, test } from 'vite-plus/test'
import * as ApiAccount from './ApiAccount.js'

const owner = Account.fromSecp256k1(
  '0x0123456789012345678901234567890123456789012345678901234567890123',
)

const requested = Account.fromSecp256k1(
  '0x0123456789012345678901234567890123456789012345678901234567890124',
)

const other = Account.fromSecp256k1(
  '0x0123456789012345678901234567890123456789012345678901234567890125',
)

const claims = Base64.fromString(
  JSON.stringify({ email: 'user@example.org', sub: 'user_1' }),
  { pad: false, url: true },
)

/** Returns a response whose key authorization names `accessKey`. */
async function response(accessKey: Account.Account) {
  const keyAuthorization = await owner.signKeyAuthorization(
    { address: accessKey.address, type: 'secp256k1' },
    { chainId: 4217n },
  )
  return {
    account: owner.address,
    key_authorization: KeyAuthorization.toRpc(keyAuthorization),
    tokens: {
      access_token: 'access-token',
      expires_in: 300,
      id_token: `header.${claims}.signature`,
      token_type: 'Bearer',
    },
  }
}

describe('authorization', () => {
  test("throws server_error with status 200 for a response whose key authorization names another access key, such as a device poll that names another grant's access key", async () => {
    const body = await response(other)

    const error = (() => {
      try {
        ApiAccount.authorization(body, { material: {}, signer: requested })
      } catch (error) {
        return error as Error & { code?: string; status?: number }
      }
    })()

    expect({
      code: error?.code,
      message: error?.message,
      name: error?.name,
      status: error?.status,
    }).toMatchInlineSnapshot(`
      {
        "code": "server_error",
        "message": "Invalid key authorization: the response authorizes another access key than the request names. Sign in again.",
        "name": "Accounts.RequestError",
        "status": 200,
      }
    `)
  })

  test('throws server_error with status 200 for a response whose key authorization names another access key than the generated material', async () => {
    const body = await response(other)

    const error = (() => {
      try {
        ApiAccount.authorization(body, {
          material: { privateKey: Secp256k1.randomPrivateKey() },
        })
      } catch (error) {
        return error as Error & { code?: string; status?: number }
      }
    })()

    expect({
      code: error?.code,
      message: error?.message,
      name: error?.name,
      status: error?.status,
    }).toMatchInlineSnapshot(`
      {
        "code": "server_error",
        "message": "Invalid key authorization: the response authorizes another access key than the request names. Sign in again.",
        "name": "Accounts.RequestError",
        "status": 200,
      }
    `)
  })

  test('throws server_error with status 200 for a key authorization whose key ID is no address, and quotes none of it', async () => {
    const body = await response(other)
    body.key_authorization = {
      ...body.key_authorization,
      keyId: 'not-an-address-secret',
    } as unknown as typeof body.key_authorization

    const error = (() => {
      try {
        ApiAccount.authorization(body, { material: {}, signer: requested })
      } catch (error) {
        return error as Error & { code?: string; status?: number }
      }
    })()

    expect({
      cause: error?.cause,
      code: error?.code,
      message: error?.message,
      name: error?.name,
      quoted: String(error?.message).includes('not-an-address-secret'),
      status: error?.status,
    }).toMatchInlineSnapshot(`
      {
        "cause": undefined,
        "code": "server_error",
        "message": "Invalid key authorization: the response holds a key authorization whose key ID is no address. Sign in again.",
        "name": "Accounts.RequestError",
        "quoted": false,
        "status": 200,
      }
    `)
  })

  test('keeps the class of a local error, such as an access key without a signer', async () => {
    const body = await response(other)

    const error = (() => {
      try {
        ApiAccount.authorization(body, { material: {} })
      } catch (error) {
        return error as Error
      }
    })()

    expect(error?.name).toMatchInlineSnapshot(`"AccessKey.SignerRequiredError"`)
  })

  test("builds the authorization for a response whose key authorization names the request's access key", async () => {
    const body = await response(requested)

    const authorization = ApiAccount.authorization(body, {
      material: {},
      signer: requested,
    })

    expect(
      Address.isEqual(authorization.signer.accessKeyAddress, requested.address),
    ).toMatchInlineSnapshot(`true`)
  })
})

describe('tempoAccount', () => {
  test('names the passkey as the owner before a linked wallet or an earlier kind, whatever their order', () => {
    const member = (address: string, type: string) => ({
      owner: `0x${address.repeat(40)}` as const,
      type,
      weight: 1,
    })
    // A passkey whose credential derives `owner`, unless `foreign`.
    const passkey = (options: { foreign?: boolean } = {}) => {
      const publicKey = P256.getPublicKey({
        privateKey: P256.randomPrivateKey(),
      })
      const other = P256.getPublicKey({ privateKey: P256.randomPrivateKey() })
      return {
        owner: Address.fromPublicKey(publicKey),
        type: 'webAuthn',
        weight: 1,
        credential: {
          id: 'credential',
          publicKey: PublicKey.toHex(options.foreign ? other : publicKey),
          rpId: 'tempo.xyz',
        },
      }
    }
    const rows = {
      earlier: [member('1', 'privy'), passkey()],
      // A credential that derives another address signs for no owner.
      foreign: [passkey({ foreign: true }), member('2', 'linked')],
      linked: [member('1', 'linked')],
      linkedFirst: [member('1', 'linked'), passkey()],
      linkedAndEarlier: [member('1', 'secp256k1'), member('2', 'linked')],
      // A passkey without its credential is no passkey of the user's, so it signs nothing.
      unavailable: [member('1', 'webAuthn'), member('2', 'linked')],
    }

    const owners = Object.fromEntries(
      Object.entries(rows).map(([name, owners]) => [
        name,
        ApiAccount.tempoAccount({
          address: owners[0]!.owner,
          config: {
            owners,
            salt: `0x${'0'.repeat(64)}`,
            threshold: 1,
            version: 1,
          },
          realm: { id: 'default', name: 'Tempo' },
        } as never).owner,
      ]),
    )

    expect(owners).toMatchInlineSnapshot(`
      {
        "earlier": "webAuthn",
        "foreign": "linked",
        "linked": "linked",
        "linkedAndEarlier": "linked",
        "linkedFirst": "webAuthn",
        "unavailable": "linked",
      }
    `)
  })
})
