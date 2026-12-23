/**
 * The check of a token exchange's `wallet_upgrade` step, which runs before the linked wallet signs.
 * Tempo ID prepares the upgrade, so the client signs only the transaction that it can verify.
 * @module
 */
import { Address, Hex } from 'ox'
import { TxEnvelopeTempo } from 'ox/tempo'
import { Actions } from 'viem/tempo'

/**
 * The latest `validBefore` in seconds after the device's clock that the wallet signs: the chain's
 * 300-second limit of an expiring nonce, plus 300 seconds for a device clock behind Tempo ID's.
 */
const maxLifetime = 600

/**
 * Returns the digest that `options.wallet` signs for `step`, or `undefined` if the step's
 * transaction does anything else than upgrade the wallet's own account in place, with the wallet
 * as its only owner, on `options.chainId`. The transaction registers no access key and authorizes no
 * delegation, a fee payer sponsors it, it expires within 600 seconds of the device's clock, and its
 * signing digest is the step's `challenge`.
 *
 * @example
 * ```ts
 * const digest = WalletUpgrade.digest(step, { chainId, wallet: wallet.address })
 * if (digest) await wallet.sign({ hash: digest })
 * ```
 */
export function digest(
  step: digest.Step,
  options: digest.Options,
): Hex.Hex | undefined {
  const { wallet } = options
  if (!Address.validate(step.account, { strict: false })) return undefined
  if (!Address.isEqual(step.account, wallet)) return undefined
  const envelope = (() => {
    try {
      return TxEnvelopeTempo.deserialize(
        step.transaction as TxEnvelopeTempo.Serialized,
      )
    } catch {
      return undefined
    }
  })()
  if (!envelope) return undefined

  // The only call is the upgrade that the wallet would send itself.
  const expected = Actions.accounts.upgrade.call({
    owners: [{ owner: wallet, weight: 1 }],
    threshold: 1,
  })
  const [call, ...rest] = envelope.calls
  if (!call || rest.length > 0) return undefined
  if (!call.to || !Address.isEqual(call.to, expected.to)) return undefined
  if (!Hex.isEqual(call.data ?? '0x', expected.data)) return undefined
  if ((call.value ?? 0n) !== 0n) return undefined
  if (envelope.keyAuthorization) return undefined
  if ((envelope.authorizationList?.length ?? 0) > 0) return undefined
  // A fee payer pays the upgrade's fees, so the wallet signs no gas, fee, or fee token of Tempo
  // ID's choice. The signature commits to the fee payer's marker, so no relay can drop it.
  if (envelope.feePayerSignature !== null) return undefined
  // The upgrade expires soon, so no one holds the wallet's signature to send it much later. A device
  // clock can differ from Tempo ID's, so the check allows for it, and an expired upgrade only fails
  // on the chain.
  if (envelope.validBefore === undefined) return undefined
  if (envelope.validBefore > Math.floor(Date.now() / 1000) + maxLifetime)
    return undefined
  // The instance names the chain, so no value of the response decides it.
  if (BigInt(envelope.chainId) !== BigInt(options.chainId)) return undefined
  if (!Hex.validate(step.chainId)) return undefined
  if (Hex.toBigInt(step.chainId) !== BigInt(options.chainId)) return undefined

  const payload = TxEnvelopeTempo.getSignPayload(envelope)
  if (!Hex.validate(step.challenge) || !Hex.isEqual(payload, step.challenge))
    return undefined
  return payload
}

export declare namespace digest {
  type Options = {
    /** The chain that the sign-in requested: its access key's, else the instance's. */
    chainId: number
    /** The linked wallet's address, which the identity token names. */
    wallet: Address.Address
  }

  /** The `wallet_upgrade` step of a token exchange's response. */
  type Step = {
    /** The wallet's own account, which the step upgrades. */
    account: string
    /** The upgrade transaction's signing digest, as hex. */
    challenge: string
    /** The upgrade's chain ID, as hex. */
    chainId: string
    /** The unsigned upgrade transaction, serialized as hex. */
    transaction: string
  }
}
