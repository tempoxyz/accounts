/**
 * Verifies a message, typed data, hash, or Sign-In with Ethereum message for a Tempo Account as the
 * Viem plugin's clients do. The account's owner signs as the account, and an access key's signature
 * counts only for the app whose access token names the access key. The zero address signs nothing.
 * @module
 */
import { Address, Hex } from 'ox'
import { SignatureErc6492 } from 'ox/erc6492'
import { SignatureErc8010 } from 'ox/erc8010'
import { SignatureEnvelope, SignaturePreAuthorized } from 'ox/tempo'
import {
  type BlockTag,
  type Chain,
  type Client,
  type GetCodeParameters,
  hashMessage,
  hashTypedData,
  isAddressEqual,
  keccak256,
  type Transport,
  type VerifyHashParameters,
  type VerifyMessageParameters,
  type VerifyTypedDataParameters,
  zeroAddress,
} from 'viem'
import { getCode, verifyHash } from 'viem/actions'
import {
  parseSiweMessage,
  validateSiweMessage,
  verifySiweMessage,
  type VerifySiweMessageParameters,
} from 'viem/siwe'
import type * as AccessToken from '../../AccessToken.js'

/**
 * Returns whether `signature` signs `hash` for `address` on the client's chain. With `accessToken`, an
 * access key's signature counts only when the verified token's `access_keys` names the access key
 * for the account and the chain, so another app's access key on the same account does not. A `mode`
 * of the call skips the token, and Viem verifies the signature with it alone. A signature that is no
 * access key's, or does not parse, verifies in Viem's default mode. Without a `mode`, the call
 * returns `false` before any request and without a read of the token for:
 *
 * - The zero address, which signs nothing, also with a `mode`.
 * - A string that is no hex of whole bytes, such as one with an odd number of digits.
 * - A signature in an ERC-6492 or ERC-8010 wrapper that does not parse, or in more than two wrappers.
 * - An access key's keychain envelope without `accessToken`, or in a wrapper.
 * - A pre-authorized signature (TIP-1165), whose access key the token does not bind.
 *
 * On a Tempo chain, a signature of a keychain type that does not parse counts only for a contract,
 * whose code decides its own signatures. The call returns `false` for an account without code or
 * with Tempo's default delegation, after the code that an ERC-6492 or ERC-8010 wrapper gives it.
 *
 * @throws {AccessToken.InvalidError} For a token that does not verify.
 */
export async function hash(
  client: Client<Transport, Chain>,
  options: hash.Options,
): Promise<boolean> {
  const { accessToken, dpop, verifier, ...parameters } = options
  // The chain's `ecrecover` returns the zero address for a signature that recovers no key, so the
  // zero address signs nothing.
  if (isAddressEqual(parameters.address, zeroAddress)) return false
  if (options.mode !== undefined) return await verifyHash(client, parameters)

  // A keychain envelope arrives as hex or as bytes. A signature object holds no envelope.
  const signature = (() => {
    if (typeof parameters.signature === 'string') return parameters.signature
    if (parameters.signature instanceof Uint8Array)
      return Hex.fromBytes(parameters.signature)
    return undefined
  })()
  // An access key signs for an app, not as the account. Viem sends a wrapped signature, and any
  // signature in its default mode, to the account's code, so the refusal is local.
  const inspected =
    signature === undefined
      ? undefined
      : inspect(signature, { chain: client.chain })
  if (inspected === null) return false
  if (
    inspected?.unparsed &&
    !(await contract(client, { ...parameters, ...inspected }))
  )
    return false
  const envelope = inspected?.envelope
  if (
    envelope?.type === 'keychain' &&
    (inspected?.wrapped || accessToken === undefined)
  )
    return false
  if (accessToken === undefined) return await verifyHash(client, parameters)

  const token = verifier().then((entry) => entry.verify({ accessToken, dpop }))
  // Any signature that is not an access key's verifies in Viem's default mode, which refuses an
  // access key's, so a signature that does not parse fails closed.
  if (envelope?.type !== 'keychain') {
    const [, valid] = await Promise.all([token, verifyHash(client, parameters)])
    return valid
  }

  const [verified, valid] = await Promise.all([
    token,
    verifyHash(client, { ...parameters, mode: 'allowAccessKey' }),
  ])
  if (!valid) return false

  // The access key of a version 2 envelope signs keccak256(0x04 || hash || account), and of a
  // version 1 envelope the hash itself.
  const accessKey = SignatureEnvelope.extractAddress({
    payload:
      envelope.version === 'v2'
        ? keccak256(Hex.concat('0x04', parameters.hash, parameters.address))
        : parameters.hash,
    signature: envelope.inner,
  })
  return verified.accessKeys.some(
    (entry) =>
      Address.isEqual(entry.address, accessKey) &&
      Address.isEqual(entry.account, parameters.address) &&
      entry.chainId === client.chain.id,
  )
}

export declare namespace hash {
  type Options = VerifyHashParameters & Bound
}

/** The first bytes of an access key's keychain envelope: version 1 and version 2. */
const keychainTypes: readonly string[] = ['0x03', '0x04']

/** The most wrappers of a signature: one of ERC-6492 and one of ERC-8010. */
const wrapperLimit = 2

/**
 * Returns the signature envelope inside the ERC-6492 and ERC-8010 wrappers of `signature`, whether a
 * wrapper holds it, and whether it is, on a Tempo chain, of a keychain type that does not parse. The
 * chain parses some keychain envelopes that ox does not, such as one whose WebAuthn client data ends
 * with JSON whitespace, so such a signature counts only for a contract (see {@link contract}). The
 * envelope is absent for a signature that is none. Returns `null` for a signature that no call
 * verifies, before any request:
 *
 * - A string that is no hex of whole bytes. Viem pads an odd number of digits, which these checks do
 *   not read.
 * - A wrapper that does not parse, or more wrappers than `wrapperLimit`.
 * - A pre-authorized signature (TIP-1165), whose access key no token binds.
 */
function inspect(signature: `0x${string}`, options: inspect.Options) {
  const { chain } = options
  if (!Hex.validate(signature, { even: true, strict: true })) return null
  const inner = unwrap(signature)
  if (inner === null || preAuthorized(inner.signature)) return null
  const { delegates, deploys, signature: unwrapped } = inner
  const envelope = (() => {
    try {
      return SignatureEnvelope.deserialize(unwrapped)
    } catch {
      return undefined
    }
  })()
  // Another chain sends the signature to the account's code, whatever its first byte.
  const unparsed =
    chain.verifyHash !== undefined &&
    !envelope &&
    keychainTypes.includes(Hex.slice(unwrapped, 0, 1))
  return {
    delegates,
    deploys,
    envelope,
    unparsed,
    wrapped: unwrapped !== signature,
  }
}

declare namespace inspect {
  type Options = {
    /** The client's chain. A Tempo chain has its own `verifyHash`. */
    chain: Chain
  }
}

/** The delegate of Tempo's default delegation, which the chain verifies natively. */
const defaultDelegate = '0x7702c00000000000000000000000000000000000'

/** The code of a Tempo account with the default delegation. */
const defaultDelegation = `0xef0100${defaultDelegate.slice(2)}`

/**
 * Returns whether a contract's code verifies the signature, as the Tempo chain decides before it
 * sends a signature to the account's `isValidSignature`: code other than Tempo's default
 * delegation. The code is the one that the signature's wrappers give the account during
 * verification:
 *
 * - With an ERC-8010 wrapper, the delegate of its authorization, which replaces the account's code.
 * - Otherwise the account's code at the block. An account without code counts as a contract with an
 *   ERC-6492 wrapper or a `factory`, which deploys it.
 */
async function contract(
  client: Client<Transport, Chain>,
  options: contract.Options,
) {
  const {
    address,
    blockHash,
    blockNumber,
    blockTag,
    delegates,
    deploys,
    factory,
    requireCanonical,
  } = options
  if (delegates.length > 0)
    return !delegates.some((delegate) =>
      Address.isEqual(delegate, defaultDelegate),
    )
  const code = await getCode(client, {
    address,
    blockHash,
    blockNumber,
    blockTag,
    requireCanonical,
  } as GetCodeParameters)
  if (code === undefined || code === '0x')
    return deploys || factory !== undefined
  return code.toLowerCase() !== defaultDelegation
}

declare namespace contract {
  type Options = Pick<GetCodeParameters, 'address'> &
    Pick<unwrap.ReturnType, 'delegates' | 'deploys'> & {
      /** The hash of the block of the verification. */
      blockHash?: `0x${string}` | undefined
      /** The number of the block of the verification. */
      blockNumber?: bigint | undefined
      /** The tag of the block of the verification. */
      blockTag?: BlockTag | undefined
      /** The factory that deploys the account, as ERC-6492 names it. */
      factory?: `0x${string}` | undefined
      /** Whether the block of `blockHash` must be canonical. */
      requireCanonical?: boolean | undefined
    }
}

/**
 * Returns whether `signature` ends with the suffix of a pre-authorized signature (TIP-1165): an
 * access key's keychain envelope with the key authorization of the access key.
 */
function preAuthorized(signature: `0x${string}`) {
  return signature
    .toLowerCase()
    .endsWith(SignaturePreAuthorized.magicBytes.slice(2))
}

/**
 * Returns the signature inside the ERC-6492 and ERC-8010 wrappers of `signature`, or the signature
 * itself without one, with the delegates of its ERC-8010 authorizations and whether an ERC-6492
 * wrapper deploys the account. Returns `null` for a wrapper that does not parse, and for more
 * wrappers than `wrapperLimit`, since each wrapper costs a decode of the whole signature.
 */
function unwrap(
  signature: `0x${string}`,
  options: { depth?: number | undefined } = {},
): unwrap.ReturnType | null {
  const { depth = 0 } = options
  if (SignatureErc6492.validate(signature)) {
    if (depth === wrapperLimit) return null
    try {
      const inner = unwrap(SignatureErc6492.unwrap(signature).signature, {
        depth: depth + 1,
      })
      return inner && { ...inner, deploys: true }
    } catch {
      return null
    }
  }
  if (SignatureErc8010.validate(signature)) {
    if (depth === wrapperLimit) return null
    try {
      const { authorization, signature: next } =
        SignatureErc8010.unwrap(signature)
      const inner = unwrap(next, { depth: depth + 1 })
      return (
        inner && {
          ...inner,
          delegates: [...inner.delegates, authorization.address],
        }
      )
    } catch {
      return null
    }
  }
  return { delegates: [], deploys: false, signature }
}

declare namespace unwrap {
  type ReturnType = {
    /** The delegates of the ERC-8010 authorizations around the signature. */
    delegates: readonly `0x${string}`[]
    /** Whether an ERC-6492 wrapper deploys the account before verification. */
    deploys: boolean
    /** The signature inside the wrappers. */
    signature: `0x${string}`
  }
}

/** Returns whether `signature` signs `message` for `address`, as {@link hash} decides. */
export async function message(
  client: Client<Transport, Chain>,
  options: message.Options,
) {
  const { message: value, ...rest } = options
  return await hash(client, { ...rest, hash: hashMessage(value) })
}

export declare namespace message {
  type Options = Omit<VerifyMessageParameters, 'factory' | 'factoryData'> &
    Bound
}

/**
 * Returns whether `signature` signs the Sign-In with Ethereum message `message` for the address that
 * the message names, and the message is valid, as Viem's `verifySiweMessage` decides. Viem's action
 * verifies the hash itself, without {@link hash}, and takes no access token. So the call returns
 * `false` before any request for:
 *
 * - A message that names the zero address, which signs nothing.
 * - An access key's keychain envelope, also in a wrapper, since no token binds it.
 * - Each other signature that {@link hash} refuses before any request, such as one in more than two
 *   wrappers.
 *
 * On a Tempo chain, a signature of a keychain type that does not parse counts only for a contract,
 * as for {@link hash}. The call reads the code of the address that the message names, and returns
 * `false` for a message that names none.
 *
 * The call checks the message itself first, as Viem's action does: the address it names, and the
 * `address`, `domain`, `nonce`, `scheme` and `time` of `options`. So it reads no signature of a
 * message that fails them.
 */
export async function siweMessage(
  client: Client<Transport, Chain>,
  options: siweMessage.Options,
) {
  const parsed = parseSiweMessage(options.message)
  const { address } = parsed
  if (!address || isAddressEqual(address, zeroAddress)) return false
  const { domain, nonce, scheme, time = new Date() } = options
  if (
    !validateSiweMessage({
      address: options.address,
      domain,
      message: parsed,
      nonce,
      scheme,
      time,
    })
  )
    return false
  // An access key signs for an app, not as the account. Viem sends a wrapped signature to the
  // account's code, so the refusal is local.
  const inspected = inspect(options.signature, { chain: client.chain })
  if (inspected === null || inspected.envelope?.type === 'keychain')
    return false
  if (
    inspected.unparsed &&
    (!address ||
      !(await contract(client, {
        ...options,
        ...inspected,
        address,
      })))
  )
    return false

  return await verifySiweMessage(client, options)
}

export declare namespace siweMessage {
  type Options = VerifySiweMessageParameters
}

/** Returns whether `signature` signs the typed data for `address`, as {@link hash} decides. */
export async function typedData(
  client: Client<Transport, Chain>,
  options: typedData.Options,
) {
  const { domain, message: value, primaryType, types, ...rest } = options
  return await hash(client, {
    ...rest,
    hash: hashTypedData({
      domain,
      message: value,
      primaryType,
      types,
    } as never),
  })
}

export declare namespace typedData {
  type Options = Omit<VerifyTypedDataParameters, 'factory' | 'factoryData'> &
    Bound
}

/** The options that bind an access key's signature to the app's access token. */
type Bound = {
  /**
   * The app's access token of the user. An access key's signature counts only when the token's
   * [`access_keys`](https://github.com/tempoxyz/id/blob/main/docs/access-tokens.md#access-keys)
   * names the access key. Without it, an access key's signature does not count.
   */
  accessToken?: string | undefined
  /**
   * The DPoP proof of the request that sent `accessToken`: the request's method, absolute URL,
   * `DPoP` header, and `Authorization` scheme. A DPoP token, whose `cnf` names a key, throws
   * `AccessToken.InvalidError` without it. The call returns no proof ID and refuses no repeated
   * proof. So the API refuses a repeated `proof.id` of `AccessToken.create`'s `verify` once per
   * request.
   */
  dpop?: AccessToken.create.Proof | undefined
  /**
   * Viem's verification mode, such as `allowAccessKey`. With it, Viem verifies the signature alone,
   * without the token. Defaults to Viem's own default, which refuses an access key's signature
   * without `accessToken`.
   */
  mode?: 'allowAccessKey' | 'auto' | 'eoa' | (string & {}) | undefined
  /** Returns the verifier of the app's access tokens, which loads on demand. */
  verifier: () => Promise<AccessToken.create.ReturnType>
}
