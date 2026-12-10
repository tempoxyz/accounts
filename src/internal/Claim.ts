/**
 * Claimable accounts: a Tempo Account that a program configured for a user before the user signed
 * in, which the user takes over with a passkey sign-in or a device grant.
 * @module
 */
import { Base64 } from 'ox'

/**
 * An account to hand over, as the program that configured it describes it. Tempo ID checks it
 * against the chain, so the user signs only a reconfiguration of the account that the chain holds.
 */
export type Claim = {
  /** The access key to keep after the claim, such as the program's own. Absent, the claim keeps none. */
  accessKey?:
    | {
        /** The access key's address, the owner that the claim replaces. */
        address: `0x${string}`
        /** When the access key expires, in Unix seconds. */
        expiry: number
        /** The spending limits of the access key, in base units as decimal strings. */
        limits?:
          | readonly {
              /** The most that the access key spends of `token` in a period. */
              limit: string
              /** The period in seconds. Absent, the limit holds for the access key's lifetime. */
              period?: number | undefined
              /** The token's address. */
              token: `0x${string}`
            }[]
          | undefined
        /** The calls that the access key may make. Absent, it may make any call. */
        scopes?:
          | readonly {
              /** The contract's address. */
              address: `0x${string}`
              /** The recipients that a transfer may name. */
              recipients?: readonly `0x${string}`[] | undefined
              /** The function's selector. */
              selector?: `0x${string}` | undefined
            }[]
          | undefined
      }
    | undefined
  /** The configured account's address. */
  account: `0x${string}`
  /** The chain's ID or name, such as `4217` or `tempo`. */
  chain: number | string
  /** The account's configuration on the chain, which the claim replaces. */
  config: {
    /** The account's owners, as the chain holds them. */
    owners: readonly {
      /** The owner's address. */
      owner: `0x${string}`
      /** The owner's weight. */
      weight: number
    }[]
    /** The salt of the account's address. */
    salt: `0x${string}`
    /** The weight that a signature needs. */
    threshold: number
  }
}

/**
 * A claim that waits for the signature of its program's owner key. Tempo ID returns it from a
 * passkey sign-in and from `claim_pending`, and `Actions.account.claim` submits the signature.
 */
export type Pending = {
  /** The hash that the owner key signs. */
  digest: `0x${string}`
  /** When the claim expires, in Unix seconds. A later submission fails with `claim_expired`. */
  expiresAt: number
  /** The claim's ID, which `Actions.account.claim` sends. */
  id: string
  /** The serialized transaction that the signature completes. */
  transaction: `0x${string}`
}

/** A pending claim as Tempo ID's API returns it. */
export type PendingResponse = {
  /** The hash that the owner key signs. */
  digest: `0x${string}`
  /** When the claim expires, in Unix seconds. */
  expires_at: number
  /** The claim's ID. */
  id: string
  /** The serialized transaction that the signature completes. */
  transaction: `0x${string}`
}

/** Returns `claim` as base64url JSON, for the `claim` parameter of a device code or authorization. */
export function encode(claim: Claim): string {
  return Base64.fromString(JSON.stringify(toJson(claim)), {
    pad: false,
    url: true,
  })
}

/** Returns a pending claim from Tempo ID's response. */
export function fromResponse(response: PendingResponse): Pending {
  return {
    digest: response.digest,
    expiresAt: response.expires_at,
    id: response.id,
    transaction: response.transaction,
  }
}

/** Returns `claim` in the shape of Tempo ID's API, with snake_case members. */
export function toJson(claim: Claim) {
  const { accessKey, account, chain, config } = claim
  return {
    ...(accessKey
      ? {
          access_key: {
            address: accessKey.address,
            expiry: accessKey.expiry,
            ...(accessKey.limits ? { limits: accessKey.limits } : {}),
            ...(accessKey.scopes ? { scopes: accessKey.scopes } : {}),
          },
        }
      : {}),
    account,
    chain,
    config,
  }
}
