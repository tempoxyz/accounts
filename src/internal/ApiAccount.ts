/**
 * Builds access-key authorizations and Viem Tempo Accounts from Tempo ID's API responses, kept
 * separate from `Api.ts` so HTTP and token helpers do not pull `viem/tempo` into startup.
 * @module
 */
import { Address, PublicKey } from 'ox'
import { KeyAuthorization } from 'ox/tempo'
import type { Account } from 'viem/tempo'
import { RequestError } from '../Accounts.js'
import * as AccessKey from './AccessKey.js'
import * as Api from './Api.js'
import type { Authorization } from './Authorization.js'
import * as TempoAccount from './TempoAccount.js'

/** Viem's message for a key authorization that authorizes another access key. */
const mismatchMessage = 'Key authorization does not authorize this access key.'

/**
 * Builds an authorization from Tempo ID's response and the sign-in's access key: generated material, or
 * the app's `accessKey`. Throws `server_error` with status 200 for a response without the key
 * authorization, with one that does not parse, whose key ID is no address, or that authorizes another
 * access key, with an account that is no address, or with an ID token that `Api.user` refuses.
 */
export function authorization<chainId extends number = number>(
  body: Omit<Api.Headless, 'type'>,
  options: {
    /** Whether the request sent a challenge, whose signature the response then carries. */
    challenged?: boolean | undefined
    /** The app that the ID token names in `aud`, as for `Api.user`. Absent, any `aud` passes. */
    clientId?: string | undefined
    /** The public issuer expected in the ID token, as for `Api.user`. */
    issuer?: string | undefined
    material: AccessKey.Material
    /** When the request that issued the tokens started, in milliseconds, as for `Api.tokens`. */
    sentAt?: number | undefined
    signer?: Account.Account | undefined
  },
): Authorization<chainId> {
  const { clientId, material, sentAt, signer } = options
  // A response to a request with an access key always carries one, so its absence is a fault.
  if (!body.account || !body.key_authorization)
    throw new RequestError({
      code: 'server_error',
      message:
        'Missing key authorization in the response to a request with an access key. Sign in again.',
      status: 200,
    })
  // The access key's account binds `account`, whose parser's error quotes it. The refusal has no
  // `cause`, and keeps the status of the response that arrived.
  if (!Address.validate(body.account, { strict: false }))
    throw new RequestError({
      code: 'server_error',
      message:
        'Invalid account: the response to a request with an access key holds an account that is no address. Sign in again.',
      status: 200,
    })
  // A key authorization that does not parse, such as one of a newer signature type, is a fault of
  // the response. The parser's error quotes the key authorization, so the refusal has no `cause`.
  const accessKey = (() => {
    try {
      return AccessKey.from<chainId>({
        ...material,
        account: body.account,
        keyAuthorization: body.key_authorization,
      })
    } catch {
      throw new RequestError({
        code: 'server_error',
        message:
          'Invalid key authorization: the response holds a key authorization that does not parse, such as of a newer signature type. Update the package, then sign in again.',
        status: 200,
      })
    }
  })()
  // A key ID that is no address is a fault of the response. The parser's error quotes the key ID,
  // so the refusal has no `cause`.
  const authorized = KeyAuthorization.fromRpc(accessKey.keyAuthorization)
  if (
    'address' in authorized &&
    !Address.validate(authorized.address, { strict: false })
  )
    throw new RequestError({
      code: 'server_error',
      message:
        'Invalid key authorization: the response holds a key authorization whose key ID is no address. Sign in again.',
      status: 200,
    })
  // Viem refuses a key authorization of another access key with a plain `Error`, which only its
  // message identifies. Such an approval names an access key that no instance holds, such as a
  // device poll with another grant's access key, so it is a fault of the response. Every other
  // error is local, and keeps its class.
  const account = (() => {
    try {
      return AccessKey.toAccount(accessKey, { signer })
    } catch (error) {
      if (!(error instanceof Error) || error.message !== mismatchMessage)
        throw error
      throw new RequestError({
        cause: error,
        code: 'server_error',
        message:
          'Invalid key authorization: the response authorizes another access key than the request names. Sign in again.',
        status: 200,
      })
    }
  })()
  const tokens_ = Api.headlessTokens(body.tokens, { sentAt })
  return {
    ...tokens_,
    signer: account,
    ...Api.challengeSignature(body, { challenged: options.challenged }),
    accessKey,
    user: Api.user(tokens_, { clientId, issuer: options.issuer }),
  }
}

/**
 * Builds the Viem account of a Tempo Account from Tempo ID's response, with its keys, the type of
 * the owner that signs its access keys, and its realm. On a chain with configurable accounts, a passkey of
 * the user's signs as an owner, through `getFn`. Elsewhere, the account holds its address alone.
 * Throws `server_error` for a configuration that does not derive the account's address.
 */
export function tempoAccount(
  account: Api.TempoAccountResponse,
  options: tempoAccount.Options = {},
): TempoAccount.TempoAccount {
  // A configuration sorts its owners by address, so the first owner alone does not name the signer.
  // The user's passkey, which carries its credential, signs the account's access keys, else its
  // linked wallet. An earlier kind, such
  // as `privy`, never signs.
  const owner =
    account.config.owners.find(
      (entry) =>
        entry.type === 'webAuthn' &&
        !!entry.credential &&
        matches(entry.credential, entry.owner),
    ) ??
    account.config.owners.find((entry) => entry.type === 'linked') ??
    account.config.owners[0]
  const keys = account.config.owners.map((entry) => ({
    address: entry.owner,
    ...(entry.app ? { app: { clientId: entry.app.clientId } } : {}),
    // A credential whose key derives another address signs for no owner.
    ...(entry.credential && matches(entry.credential, entry.owner)
      ? { credential: entry.credential }
      : {}),
    type: entry.type,
  }))
  const { chainId, owners, salt, threshold, version } = account.config
  try {
    return TempoAccount.deserialize(
      {
        address: account.address,
        // The configuration applies only on a chain with configurable accounts.
        ...(chainId !== undefined
          ? {
              config: {
                owners: owners.map((entry) => ({
                  owner: entry.owner,
                  weight: entry.weight,
                })),
                salt,
                threshold,
                version,
              },
            }
          : {}),
        keys,
        owner: owner.type,
        realm: { id: account.realm.id, name: account.realm.name },
      },
      { getFn: options.getFn },
    )
  } catch (error) {
    if (!(error instanceof TempoAccount.AddressMismatchError)) throw error
    throw new RequestError({
      code: 'server_error',
      message: `Invalid account configuration: it derives ${error.derived}, not ${account.address}. Retry the request.`,
      status: 0,
    })
  }
}

export declare namespace tempoAccount {
  type Options = {
    /** Runs the ceremony of a passkey owner in place of `navigator.credentials.get`. */
    getFn?: Account.fromWebAuthnP256.Options['getFn'] | undefined
  }
}

/** Returns whether the public key of `credential` derives `owner`. */
function matches(
  credential: TempoAccount.TempoAccount.Key.Credential,
  owner: `0x${string}`,
) {
  return Address.isEqual(
    Address.fromPublicKey(PublicKey.fromHex(credential.publicKey)),
    owner,
  )
}
