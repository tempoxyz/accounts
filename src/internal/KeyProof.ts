/**
 * The owner's signature check shared by a standalone key authorization and a challenge proof.
 * @module
 */
import { Address, Hex } from 'ox'
import { KeyAuthorization, SignatureEnvelope } from 'ox/tempo'
import type { Chain, Client, Transport } from 'viem'
import { verifyHash } from 'viem/actions'
import { Actions } from 'viem/tempo'

/** Reads the signed fields and hashes them once, even when several accounts may have signed. */
export function read(keyAuthorization: KeyAuthorization.Rpc) {
  // The proof comes from the caller, so a malformed one is a refusal, never a parser's error. The
  // parser checks neither the key ID nor the witness's type, and only the payload encodes each
  // other field, such as the expiry and the limits. So each read of the proof that throws is here.
  //
  // The payload encodes each address and the witness as bytes, and encodes an object with a `length`
  // as that many bytes. So each of them is checked before the payload, which keeps the work of a
  // proof in proportion to its size. `Address.assert` tests a pattern, which converts its input to
  // a string, so `Hex.assert` first refuses a value that is no string, such as an array of one
  // address.
  try {
    const authorization = KeyAuthorization.fromRpc(keyAuthorization)
    const { account, limits = [], scopes = [] } = authorization
    const addresses = [
      authorization.address,
      ...(account === undefined ? [] : [account]),
      ...limits.map((limit) => limit.token),
      ...scopes.flatMap((scope) => [
        scope.address,
        ...(scope.recipients ?? []),
      ]),
    ]
    for (const address of addresses) {
      Hex.assert(address, { strict: true })
      Address.assert(address, { strict: false })
    }
    if (authorization.witness !== undefined)
      Hex.assert(authorization.witness, { strict: true })

    return {
      authorization,
      payload: KeyAuthorization.getSignPayload(authorization),
    }
  } catch {
    return undefined
  }
}

/** Checks the signature against the current owner, not just the key that derived the address. */
export async function verify(
  client: Client<Transport, Chain>,
  options: verify.Options,
): Promise<boolean> {
  const { account, proof } = options
  const { authorization, payload } = proof
  const { signature } = authorization
  if (!signature || authorization.chainId !== BigInt(client.chain.id))
    return false
  if (authorization.account && !Address.isEqual(authorization.account, account))
    return false

  if (signature.type === 'configurable')
    return await verifyHash(client, {
      address: account,
      hash: payload,
      signature: Hex.from(SignatureEnvelope.serialize(signature)),
    })

  const valid = (() => {
    // An envelope that the owner cannot sign with, such as an access key's, fails the check.
    try {
      return SignatureEnvelope.verify(signature, {
        address: account,
        payload,
      })
    } catch {
      return false
    }
  })()
  if (!valid) return false

  // Viem's `verifyHash` refuses a retired root key too, with up to two requests for each
  // candidate account. The local check leaves one account, so one read decides. A chain without
  // configurable accounts answers the zero commitment.
  const commitment = await Actions.accounts.getConfigCommitment(client, {
    account,
  })
  return Hex.toBigInt(commitment) === 0n
}

export declare namespace verify {
  type Options = {
    /** The expected Tempo Account. */
    account: Address.Address
    /** The key authorization and its signing hash. */
    proof: NonNullable<ReturnType<typeof read>>
  }
}
