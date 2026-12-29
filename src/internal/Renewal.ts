/**
 * Decides whether Tempo ID can renew an expired access key with no screen, for the restore of a
 * session and for the retry of the `viem` plugin.
 * @module
 */
import { Address } from 'ox'
import { SignatureEnvelope } from 'ox/tempo'
import type * as Session from '../Session.js'
import type { TempoAccount } from './TempoAccount.js'

/**
 * Returns whether to request the renewal of an expired access key with no screen, before a sign-in.
 * Tempo ID refuses the request for an account that only passkeys own. For a session without the access
 * key's account, such as after a dialog's sign-in, the signature of the expired access key's
 * authorization names the owners that signed it.
 *
 * @example
 * ```ts
 * const requests = Renewal.headless({
 *   accessKey: { account: '0x…', chainId: 4217 },
 *   session: {
 *     accessKey: { account: '0x…', chainId: 4217 },
 *     account: { address: '0x…', owner: 'webAuthn' },
 *   },
 * })
 * // false
 * ```
 */
export function headless(options: headless.Options): boolean {
  const { accessKey, session } = options
  const { account } = session
  // The session's account is the one on the chain of its own access key, also while a switch moves
  // the session to another chain. Its owners can differ on another chain, and so can its address, so
  // it tells nothing of another account. The signers of the expired access key then stand in for the
  // owners.
  if (
    !account ||
    !session.accessKey ||
    session.accessKey.chainId !== accessKey.chainId ||
    !Address.isEqual(account.address, accessKey.account)
  )
    return (
      !accessKey.keyAuthorization || !passkeySigned(accessKey.keyAuthorization)
    )
  return account.owner !== 'webAuthn'
}

export declare namespace headless {
  type Options = {
    /** The expired access key, with the signature of its authorization. */
    accessKey: AccessKey & {
      keyAuthorization?: Signed | undefined
    }
    /** The session that holds it, with its own access key and the account on that access key's chain. */
    session: {
      accessKey?: AccessKey | undefined
      account?: Pick<TempoAccount, 'address' | 'owner'> | undefined
    }
  }

  type AccessKey = Pick<
    NonNullable<Session.Any['accessKey']>,
    'account' | 'chainId'
  >

  /** The signature of a key authorization, in the node's RPC format. */
  type Signed = { signature: SignatureEnvelope.SignatureEnvelopeRpc }
}

/**
 * Returns whether every owner signed with a passkey. A quorum alone reveals nothing about the other owners.
 */
function passkeySigned(authorization: headless.Signed) {
  const signature = SignatureEnvelope.fromRpc(authorization.signature)
  if (signature.type !== 'configurable') return signature.type === 'webAuthn'
  return (
    signature.signatures.length === signature.config.owners.length &&
    signature.signatures.every((entry) => entry.type === 'webAuthn')
  )
}
