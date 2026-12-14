/**
 * Claimable accounts: a Tempo Account that a program configured for a user before the user signed
 * in, which the user takes over with a device grant. The account's owner key becomes the grant's
 * access key.
 * @module
 */
import type { Address, Hex } from 'ox'
import { Base64 } from 'ox'
import type { KeyAuthorization } from 'ox/tempo'
import type { LocalAccount } from 'viem'
import type { Account } from 'viem/tempo'
import { type Config, RequestError } from '../Accounts.js'
import type { Permissions } from '../Permissions.js'
import * as AccessKeyMeta from './AccessKeyMeta.js'

/**
 * The access key of a claim: the account's owner key, which the claim keeps with the access key's
 * permissions, as the key authorization request sends them.
 */
export type AccessKey = {
  /** The owner key's address. */
  address: Address.Address
  /** When the access key expires, in Unix seconds. */
  expiry: number
  /** How much of each token the access key may spend, in base units as hex, with the fee allowance. */
  limits?:
    | readonly {
        /** The most that the access key spends of `token`. */
        limit: Hex.Hex
        /** The period in seconds. Absent, the limit holds for the access key's lifetime. */
        period?: number | undefined
        /** The token's address. */
        token: Address.Address
      }[]
    | undefined
  /** The calls that the access key may make. Absent, it may make any call. */
  scopes?: readonly KeyAuthorization.Scope[] | undefined
}

/**
 * The claim that the code request sends, which `Actions.device.authorize` derives from the
 * configurable account. Tempo ID checks it against the chain, so the user signs only a
 * reconfiguration of the account that the chain holds.
 */
export type Claim = {
  /** The access key that the claim keeps: the owner key. */
  accessKey: AccessKey
  /** The configured account's address. */
  account: Address.Address
  /** The chain's ID. */
  chain: number
  /** The account's initial configuration, which the claim replaces. */
  config: {
    /** The account's owners, as the chain holds them. */
    owners: readonly {
      /** The owner's address. */
      owner: Address.Address
      /** The owner's weight. */
      weight: number
    }[]
    /** The salt of the account's address. */
    salt: Hex.Hex
    /** The weight that a signature needs. */
    threshold: number
  }
}

/**
 * The claim of a grant, as `Actions.device.authorize` returns it: the claim that the code request
 * sent, with the key authorization of the owner key, which the authorization of an approval keeps. A
 * program that polls with `Actions.device.poll` keeps it with the device code, and passes it as the
 * poll's `claim`. It holds no secret.
 */
export type Granted = Claim & {
  /** The owner key's authorization, signed by the account before the claim. */
  keyAuthorization: KeyAuthorization.Rpc
}

/**
 * A claim that waits for the signature of its owner key. Tempo ID returns it with `claim_pending`,
 * and `Actions.account.claim` submits the signature.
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
  /** When the claim expires, as an ISO 8601 time or Unix seconds. */
  expires_at: number | string
  /** The claim's ID. */
  id: string
  /** The serialized transaction that the signature completes. */
  transaction: `0x${string}`
}

/** Returns `claim` as base64url JSON, for the `claim` parameter of a device code. */
export function encode(claim: Claim): string {
  return Base64.fromString(JSON.stringify(toJson(claim)), {
    pad: false,
    url: true,
  })
}

/**
 * Returns the claim of `account` with `accessKey`'s permissions, the access key that the grant
 * authorizes, and the key authorization that the grant's authorization keeps for the owner key. The
 * account must hold one local secp256k1 owner that meets its threshold. The claim authorizes the
 * owner key onchain, so the key authorization is never sent.
 *
 * @throws {RequestError} With `invalid_claim` and status 0, for an account without a configuration,
 *   or without exactly one local secp256k1 owner that meets its threshold, and for an `accessKey`
 *   that names another access key.
 */
export async function from(
  auth: Config,
  options: from.Options,
): Promise<from.ReturnType> {
  const { account } = options
  const { config, owner } = signer(account)

  const named = options.accessKey as Record<string, unknown>
  if (named.account || named.address || named.publicKey)
    throw invalid(
      'Conflicting options: `accessKey` names an access key, but a claim keeps the account owner key as its access key. Remove `accessKey.account`, `accessKey.address`, or `accessKey.publicKey`.',
    )

  // The root entry imports AccessKeyMeta statically, so a dynamic import of it splits nothing, and
  // a bundler warns about it.
  const [{ keyAuthorization }, { Account: TempoAccount }] = await Promise.all([
    import('./Request.js'),
    import('viem/tempo'),
  ])
  // A claim's access key needs an expiry, so one without it expires as a sign-in's does. Viem's
  // owner account of a private key names no key type.
  const accessKey = {
    ...options.accessKey,
    account: { ...owner, keyType: 'secp256k1' } as unknown as Account.Account,
    expiry: options.accessKey.expiry ?? AccessKeyMeta.defaultExpiry,
  }
  const authorization = keyAuthorization(auth, { accessKey })
  const chainId = Number(authorization.chainId)
  if (!authorization.expiry)
    throw invalid(
      "Invalid `accessKey.expiry`: a claim's access key needs an expiry. Pass a duration, such as `'1d'`.",
    )

  // The owner signs as the account, which the claim authorizes the owner key for.
  const signed = await TempoAccount.signKeyAuthorization(account, {
    chainId: BigInt(chainId),
    configurable: { config },
    expiry: authorization.expiry,
    key: { address: owner.address, type: 'secp256k1' },
    limits: authorization.limits?.map(({ limit, period, token }) => ({
      limit: BigInt(limit),
      ...(period ? { period } : {}),
      token,
    })),
    scopes: authorization.scopes,
  })
  const { KeyAuthorization } = await import('ox/tempo')

  return {
    accessKey,
    claim: {
      accessKey: {
        address: authorization.address,
        expiry: authorization.expiry,
        ...(authorization.limits ? { limits: authorization.limits } : {}),
        ...(authorization.scopes ? { scopes: authorization.scopes } : {}),
      },
      account: account.address,
      chain: chainId,
      config: {
        owners: config.owners.map(({ owner, weight }) => ({
          owner,
          weight: Number(weight),
        })),
        salt: config.salt,
        threshold: Number(config.threshold),
      },
    },
    keyAuthorization: KeyAuthorization.toRpc(signed),
    owner,
  }
}

export declare namespace from {
  type Options = {
    /** What the owner key may do as the access key after the claim. */
    accessKey: Permissions
    /** The configured account, with its owner key as a local account. */
    account: Account.ConfigurableAccount
  }

  type ReturnType = {
    /** The access key that the grant authorizes: the permissions, with the owner key as `account`. */
    accessKey: Permissions & { account: Account.Account }
    /** The claim that the code request sends. */
    claim: Claim
    /** The owner key's authorization, signed by the account, which the grant's authorization keeps. */
    keyAuthorization: KeyAuthorization.Rpc
    /** The owner key, which signs the claim's digest. */
    owner: LocalAccount
  }
}

/**
 * Returns a pending claim from Tempo ID's response, with its expiry in Unix seconds, or `undefined`
 * for a claim without an ID, a 32-byte digest, a transaction, or an expiry, which no submission
 * completes.
 */
export function fromResponse(response: unknown): Pending | undefined {
  if (!response || typeof response !== 'object') return undefined
  const { digest, expires_at, id, transaction } =
    response as Partial<PendingResponse>
  const expiresAt =
    typeof expires_at === 'number'
      ? expires_at
      : typeof expires_at === 'string'
        ? Math.floor(Date.parse(expires_at) / 1000)
        : Number.NaN
  if (
    typeof id !== 'string' ||
    !id ||
    typeof digest !== 'string' ||
    !/^0x[0-9a-fA-F]{64}$/.test(digest) ||
    typeof transaction !== 'string' ||
    !/^0x(?:[0-9a-fA-F]{2})+$/.test(transaction) ||
    !Number.isSafeInteger(expiresAt)
  )
    return undefined
  return {
    digest: digest as Pending['digest'],
    expiresAt,
    id,
    transaction: transaction as Pending['transaction'],
  }
}

/** Returns `claim` in the shape of Tempo ID's API, with snake_case members. */
export function toJson(claim: Claim) {
  const { accessKey, account, chain, config } = claim
  return {
    access_key: {
      address: accessKey.address,
      expiry: accessKey.expiry,
      ...(accessKey.limits ? { limits: accessKey.limits } : {}),
      ...(accessKey.scopes ? { scopes: accessKey.scopes } : {}),
    },
    account,
    chain,
    config,
  }
}

/**
 * Checks that a pending claim's transaction does what `claim` asks, and nothing else, and returns
 * the digest that the owner key signs. The owner's signature authorizes any transaction of the
 * account, so only a transaction that authorizes the owner key as the access key with the claim's
 * expiry, limits, and scopes, then hands the account to one new owner, passes. It moves no value,
 * and carries no other call, key authorization, authorization list, or signature, on the claim's
 * chain. A program that polls with `Actions.device.poll` checks `claim_pending` with it before it
 * signs.
 *
 * The signature cannot outlive the claim or cost the account more than a claim needs:
 * - `validBefore` is set, and at most 360 seconds from now: the 300 seconds that the chain allows a
 *   transaction of an expiring nonce, with 60 seconds of clock skew. `validAfter` is absent, or at
 *   most 60 seconds from now.
 * - A transaction without a fee payer, whose fee the account pays, names `gas` and `maxFeePerGas`,
 *   and costs at most 1 USD: `gas` × `maxFeePerGas`, in attodollars, at most 10¹⁸.
 *   `maxPriorityFeePerGas` is at most `maxFeePerGas`. A sponsored transaction, whose fee payer
 *   signs after the owner key, carries no fee payer signature yet.
 * - `feeToken` is absent, or a TIP-20 token, whose address starts with `0x20c0`.
 *
 * @throws {RequestError} With `invalid_claim` and status 0, for any other transaction, or a digest
 *   that another transaction derives. Nothing is signed, and the owner key keeps the account.
 *
 * @example
 * ```ts
 * import { Claim } from 'accounts/internal'
 *
 * const digest = await Claim.verify(result.claim, grant.claim)
 * const signature = await owner.sign({ hash: digest })
 * await Actions.account.claim(auth, { id: result.claim.id, signature })
 * ```
 */
export async function verify(
  pending: Pick<Pending, 'digest' | 'transaction'>,
  claim: Claim,
): Promise<Hex.Hex> {
  const [
    { AbiFunction, Address },
    { AccountConfig, TxEnvelopeTempo },
    { decodeFunctionData },
    { Abis, Actions, Addresses },
  ] = await Promise.all([
    import('ox'),
    import('ox/tempo'),
    import('viem'),
    import('viem/tempo'),
  ])
  const fail = (reason: string) =>
    invalid(
      `Invalid claim: Tempo ID sent a claim transaction that ${reason}. Nothing was signed, and the owner key keeps the account. Start a new grant.`,
    )
  const same = (a: string | undefined, b: string | undefined) =>
    !!a && !!b && Address.isEqual(a as Address.Address, b as Address.Address)
  const { accessKey } = claim

  const envelope = (() => {
    try {
      return TxEnvelopeTempo.deserialize(pending.transaction as never)
    } catch {
      throw fail('does not decode')
    }
  })()
  if (Number(envelope.chainId) !== claim.chain)
    throw fail(`is for chain ${envelope.chainId}, not ${claim.chain}`)
  if (envelope.signature) throw fail('is signed already')
  if (envelope.keyAuthorization) throw fail('carries a key authorization')
  if (envelope.authorizationList?.length)
    throw fail('carries an authorization list')

  // The validity window and the fee bound what the signature commits the account to.
  const now = Math.floor(Date.now() / 1000)
  if (envelope.validBefore === undefined)
    throw fail('stays valid without an end')
  if (envelope.validBefore > now + validity)
    throw fail(`stays valid for more than ${validity} seconds`)
  if (envelope.validAfter !== undefined && envelope.validAfter > now + skew)
    throw fail('becomes valid only later')
  if (envelope.feePayerSignature) throw fail('carries a fee payer signature')
  if (
    envelope.maxPriorityFeePerGas !== undefined &&
    envelope.maxFeePerGas !== undefined &&
    BigInt(envelope.maxPriorityFeePerGas) > BigInt(envelope.maxFeePerGas)
  )
    throw fail('pays a priority fee above its maximum fee')
  // `null` marks a fee payer that signs after the sender, and pays the fee.
  if (envelope.feePayerSignature !== null) {
    if (envelope.gas === undefined || envelope.maxFeePerGas === undefined)
      throw fail('names no bound of its fee')
    if (BigInt(envelope.gas) * BigInt(envelope.maxFeePerGas) > maxFee)
      throw fail('can cost the account more than 1 USD in fees')
  }
  if (
    envelope.feeToken !== undefined &&
    !/^0x20c0[0-9a-f]{36}$/i.test(String(envelope.feeToken))
  )
    throw fail('pays its fee in no TIP-20 token')
  const calls = envelope.calls ?? []
  if (
    calls.some((call) => call.value !== undefined && BigInt(call.value) !== 0n)
  )
    throw fail('moves value')
  const [authorize, update] = calls
  if (calls.length !== 2 || !authorize || !update)
    throw fail(
      'makes other calls than the authorization of the access key and the update of the owners',
    )

  // The first call authorizes the owner key with the claim's permissions.
  if (!same(authorize.to, Addresses.accountKeychain))
    throw fail('does not authorize the access key on the keychain')
  const authorized = (() => {
    try {
      return decodeFunctionData({
        abi: Abis.accountKeychain,
        data: authorize.data ?? '0x',
      })
    } catch {
      return undefined
    }
  })()
  if (
    authorized?.functionName !== 'authorizeKey' ||
    authorized.args.length !== 3
  )
    throw fail('does not authorize the access key')
  const [keyId, signatureType, keyConfig] = authorized.args as unknown as [
    Address.Address,
    number,
    {
      allowAnyCalls: boolean
      allowedCalls: readonly {
        selectorRules: readonly {
          recipients: readonly Address.Address[]
          selector: Hex.Hex
        }[]
        target: Address.Address
      }[]
      enforceLimits: boolean
      expiry: bigint
      limits: readonly {
        amount: bigint
        period: bigint
        token: Address.Address
      }[]
    },
  ]
  // Signature type 0 is secp256k1.
  if (!same(keyId, accessKey.address) || Number(signatureType) !== 0)
    throw fail('authorizes another key than the owner key')
  if (BigInt(keyConfig.expiry) !== BigInt(accessKey.expiry))
    throw fail('authorizes the access key until another expiry')
  const limits = accessKey.limits ?? []
  if (
    keyConfig.enforceLimits !== (accessKey.limits !== undefined) ||
    keyConfig.limits.length !== limits.length ||
    !keyConfig.limits.every((limit, index) => {
      const expected = limits[index]!
      return (
        same(limit.token, expected.token) &&
        BigInt(limit.amount) === BigInt(expected.limit) &&
        BigInt(limit.period) === BigInt(expected.period ?? 0)
      )
    })
  )
    throw fail('authorizes the access key with other limits')
  // Tempo ID groups the scopes by target, in their order.
  const scopes = (() => {
    if (!accessKey.scopes) return undefined
    const grouped = new Map<
      string,
      { recipients: readonly string[]; selector: string }[]
    >()
    for (const scope of accessKey.scopes) {
      const target = scope.address.toLowerCase()
      const rules = grouped.get(target) ?? []
      grouped.set(target, rules)
      if (scope.selector === undefined) continue
      rules.push({
        recipients: (scope.recipients ?? []).map((recipient) =>
          recipient.toLowerCase(),
        ),
        selector: /^0x[0-9a-fA-F]{8}$/.test(scope.selector)
          ? scope.selector.toLowerCase()
          : AbiFunction.getSelector(scope.selector),
      })
    }
    return [...grouped.entries()].map(([target, selectorRules]) => ({
      selectorRules,
      target,
    }))
  })()
  const allowed = keyConfig.allowedCalls.map((call) => ({
    selectorRules: call.selectorRules.map((rule) => ({
      recipients: rule.recipients.map((recipient) => recipient.toLowerCase()),
      selector: rule.selector.toLowerCase(),
    })),
    target: call.target.toLowerCase(),
  }))
  if (
    keyConfig.allowAnyCalls !== (scopes === undefined) ||
    JSON.stringify(allowed) !== JSON.stringify(scopes ?? [])
  )
    throw fail('authorizes the access key for other calls')

  // The second call hands the claimed configuration to one new owner.
  if (!same(update.to, Addresses.configurableAccount))
    throw fail('does not update the owners of the account')
  const updated = (() => {
    try {
      return decodeFunctionData({
        abi: Abis.configurableAccount,
        data: update.data ?? '0x',
      })
    } catch {
      return undefined
    }
  })()
  if (updated?.functionName !== 'updateConfig')
    throw fail('does not update the owners of the account')
  const [, threshold, owners] = updated.args as unknown as [
    unknown,
    bigint | number,
    readonly { owner: Address.Address; weight: bigint | number }[],
  ]
  const [owner] = owners
  if (
    owners.length !== 1 ||
    !owner ||
    Number(owner.weight) !== 1 ||
    Number(threshold) !== 1
  )
    throw fail('does not hand the account to one owner of weight 1')
  if (
    same(owner.owner, accessKey.address) ||
    claim.config.owners.some((entry) => same(entry.owner, owner.owner))
  )
    throw fail('keeps the owner key as an owner of the account')
  const config = AccountConfig.from(claim.config)
  const expected = Actions.accounts.updateConfig.call({
    currentConfig: config,
    nextConfig: { owners: [{ owner: owner.owner, weight: 1 }], threshold: 1 },
  })
  if (update.data?.toLowerCase() !== expected.data.toLowerCase())
    throw fail('updates another configuration than the claimed account')

  const digest = AccountConfig.getSignPayload({
    account: claim.account,
    config,
    payload: TxEnvelopeTempo.getSignPayload(envelope),
  })
  if (digest.toLowerCase() !== pending.digest.toLowerCase())
    throw fail('derives another digest than the one it sent')
  return digest
}

/**
 * The latest `validBefore` of a claim transaction, in seconds from now: the 300 seconds that the
 * chain allows a transaction of an expiring nonce, with {@link skew}.
 */
const validity = 360

/** The seconds of clock skew between the program and Tempo ID that a claim transaction tolerates. */
const skew = 60

/** The most that a claim transaction without a fee payer may cost the account, in attodollars: 1 USD. */
const maxFee = 10n ** 18n

/**
 * Returns the account's configuration and its owner key: its one owner, as a local secp256k1
 * account, whose weight meets the threshold.
 */
function signer(account: Account.ConfigurableAccount) {
  const { config, owners } = account
  if (!config)
    throw invalid(
      'Invalid `claim`: the account holds no configuration. Pass the account that `Account.fromConfig` returns for its owners, salt, and threshold.',
    )
  const [entry] = config.owners
  const [owner] = owners
  if (config.owners.length !== 1 || !entry || owners.length !== 1 || !owner)
    throw invalid(
      'Invalid `claim`: the account must hold exactly one owner, as a local account. Pass `Account.fromConfig({ owners: [{ owner: Account.fromSecp256k1(privateKey), weight: 1 }], salt, threshold: 1 })`.',
    )
  const keyType = (owner as { keyType?: string | undefined }).keyType
  if ((keyType ?? 'secp256k1') !== 'secp256k1' || !owner.sign)
    throw invalid(
      'Invalid `claim`: the owner of the account is no secp256k1 key that signs here. Pass an owner that `Account.fromSecp256k1` returns.',
    )
  if (BigInt(entry.weight) < BigInt(config.threshold))
    throw invalid(
      'Invalid `claim`: the weight of the owner does not meet the threshold of the account. Configure the account with weight 1 and threshold 1.',
    )
  return {
    config,
    owner: owner as LocalAccount & Required<Pick<LocalAccount, 'sign'>>,
  }
}

/** Returns the `invalid_claim` refusal, before any request. */
function invalid(message: string) {
  return new RequestError({
    code: 'invalid_request',
    field: 'claim',
    message,
    reason: 'invalid_claim',
    status: 0,
  })
}
