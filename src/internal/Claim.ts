/**
 * Claimable accounts: a Tempo Account that a program holds the key of before its user signs in,
 * which the user takes over with a passkey through a sign-in. The key is a local secp256k1 or P256
 * key. It owns either a configurable account, as the one owner of its initial configuration, or its
 * own root account, which the claim upgrades in place (TIP-1113). The account keeps its address.
 * @module
 */
import { AbiFunction, Address, Base64, Hex, PublicKey } from 'ox'
import type { KeyAuthorization } from 'ox/tempo'
import type { LocalAccount } from 'viem'
import type { Account } from 'viem/tempo'
import { type Config, RequestError } from '../Accounts.js'
import type { Permissions } from '../Permissions.js'
import * as AccessKeyMeta from './AccessKeyMeta.js'

/**
 * The access key of a claim: the account's key, which the claim keeps with the access key's
 * permissions, as the key authorization request sends them.
 */
export type AccessKey = {
  /** The key's address. */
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
 * The account of a claim, with its key as a local account: a configurable account from
 * `Account.fromConfig` whose one owner is the key, or the key's own root account, such as from
 * `Account.fromSecp256k1`, `Account.fromP256`, `Account.fromWebCryptoP256`, or Viem's
 * `privateKeyToAccount`.
 */
export type Claimable = Account.ConfigurableAccount | LocalAccount

/**
 * The claim that the authorization request or the code request sends, which `Claim.from` derives
 * from the account. Tempo ID checks it against the chain, so the user signs only a change of the
 * account that the chain holds.
 */
export type Claim = {
  /** The access key that the claim keeps: the account's key. Absent, the claim keeps none. */
  accessKey?: AccessKey | undefined
  /** The claimed account's address. */
  account: Address.Address
  /** The chain's ID. */
  chain: number
  /**
   * The initial configuration of a configurable account, which the claim replaces. Absent, the
   * account is the key's own root account, which the claim upgrades in place.
   */
  config?:
    | {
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
    | undefined
  /** The key that signs the claim's transaction. */
  key: Key
}

/**
 * The claim of a grant, as `Actions.device.authorize` returns it: the claim that the code request
 * sent, with the key authorization of the account's key, which the authorization of an approval
 * keeps. A program that polls with `Actions.device.poll` keeps it with the device code, and passes
 * it as the poll's `claim`. It holds no secret.
 */
export type Granted = Claim & {
  /** The access key that the claim keeps: the account's key. */
  accessKey: AccessKey
  /** The key's authorization, signed by the account before the claim. */
  keyAuthorization: KeyAuthorization.Rpc
}

/**
 * The key of a claim. `webCrypto` is a P256 key that signs the SHA-256 hash of the digest, as
 * WebCrypto does.
 */
export type Key = {
  /** The uncompressed public key of a P256 key. Absent for a secp256k1 key. */
  publicKey?: Hex.Hex | undefined
  /** The type of the key. */
  type: 'p256' | 'secp256k1' | 'webCrypto'
}

/**
 * A claim that waits for the signature of its key. Tempo ID returns it with `claim_pending`, and
 * `Actions.account.claim` submits the signature.
 */
export type Pending = {
  /** The hash that the key signs. */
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
  /** The hash that the key signs. */
  digest: `0x${string}`
  /** When the claim expires, as an ISO 8601 time or Unix seconds. */
  expires_at: number | string
  /** The claim's ID. */
  id: string
  /** The serialized transaction that the signature completes. */
  transaction: `0x${string}`
}

/** Returns `claim` as base64url JSON, for the `claim` parameter of a request. */
export function encode(claim: Claim): string {
  return Base64.fromString(JSON.stringify(toJson(claim)), {
    pad: false,
    url: true,
  })
}

/**
 * Returns the claim of `account`, and its key, which signs the claim's digest. With `accessKey`,
 * the claim keeps the key as an access key with those permissions, and the result holds the access
 * key and its key authorization, which the account signs. The claim's transaction authorizes the
 * key onchain, so the key authorization is never sent.
 *
 * A P256 key signs one random hash, so the claim names whether it signs as WebCrypto does. No
 * transaction has a known preimage of that hash.
 *
 * @throws {RequestError} With `invalid_claim` and status 0, for a configurable account without a
 *   configuration, or without exactly one local owner that meets its threshold, for a key that is
 *   no local secp256k1 or P256 key, and for an `accessKey` that names another access key.
 */
export async function from<const options extends from.Options>(
  auth: Config,
  options: options,
): Promise<
  from.ReturnType<options['accessKey'] extends Permissions ? true : false>
> {
  const { account } = options
  const { config } = signer(account)
  const owner = key(account)

  const named = (options.accessKey ?? {}) as Record<string, unknown>
  if (named.account || named.address || named.publicKey)
    throw invalid(
      'Conflicting options: `accessKey` names an access key, but a claim keeps the account owner key as its access key. Remove `accessKey.account`, `accessKey.address`, or `accessKey.publicKey`.',
    )

  // The root entry imports AccessKeyMeta statically, so a dynamic import of it splits nothing, and
  // a bundler warns about it.
  // Each import names what it reads, so a bundler keeps no other export of the module.
  const [
    { KeyAuthorization, SignatureEnvelope },
    { keyAuthorization },
    TempoAccount,
  ] = await Promise.all([
    import('ox/tempo').then(({ KeyAuthorization, SignatureEnvelope }) => ({
      KeyAuthorization,
      SignatureEnvelope,
    })),
    import('./Request.js').then(({ keyAuthorization }) => ({
      keyAuthorization,
    })),
    import('viem/tempo').then(({ Account }) => Account),
  ])
  const claimKey = await (async (): Promise<Key> => {
    if (owner.keyType === 'secp256k1') return { type: 'secp256k1' }
    // The parser's own error quotes the value, which can be a private key in its place, so the
    // refusal quotes none of it and has no `cause`.
    const publicKey = (() => {
      try {
        return PublicKey.toHex(PublicKey.fromHex(owner.publicKey))
      } catch {
        throw invalid(
          'Invalid `claim`: the P256 key holds no public key, such as a private key in its place. Pass the account that `Account.fromP256` or `Account.fromWebCryptoP256` returns.',
        )
      }
    })()
    if (
      !Address.isEqual(
        Address.fromPublicKey(PublicKey.fromHex(publicKey)),
        owner.address,
      )
    )
      throw invalid(
        'Invalid `claim`: the public key of the key does not derive its address. Pass the account that `Account.fromP256` or `Account.fromWebCryptoP256` returns.',
      )
    // A WebCrypto key signs the SHA-256 hash of the payload, which its envelope marks as `prehash`.
    const probe = SignatureEnvelope.deserialize(
      (await owner.sign({ hash: Hex.random(32) })) as never,
    )
    return {
      publicKey,
      type: probe.type === 'p256' && probe.prehash ? 'webCrypto' : 'p256',
    }
  })()
  // The root key of a root account owns the address that it derives.
  if (!config && !Address.isEqual(account.address, owner.address))
    throw invalid(
      'Invalid `claim`: the account is no root account of its key. Pass the account of the key, or a configurable account whose one owner is the key.',
    )
  const chainId = options.accessKey?.chainId ?? auth.chainId
  const claim = {
    account: account.address,
    chain: chainId,
    ...(config
      ? {
          config: {
            owners: config.owners.map(({ owner, weight }) => ({
              owner,
              weight: Number(weight),
            })),
            salt: config.salt,
            threshold: Number(config.threshold),
          },
        }
      : {}),
    key: claimKey,
  } satisfies Claim
  if (!options.accessKey) return { claim, owner } as never

  // A claim's access key needs an expiry, so one without it expires as a sign-in's does.
  const { keyType } = owner
  const accessKey = {
    ...options.accessKey,
    account: owner as unknown as Account.Account,
    expiry: options.accessKey.expiry ?? AccessKeyMeta.defaultExpiry,
  }
  const authorization = keyAuthorization(auth, { accessKey })
  if (!authorization.expiry)
    throw invalid(
      "Invalid `accessKey.expiry`: a claim's access key needs an expiry. Pass a duration, such as `'1d'`.",
    )

  // The key signs as the account, which the claim authorizes the key for.
  const signed = await TempoAccount.signKeyAuthorization(account, {
    chainId: BigInt(chainId),
    ...(config ? { configurable: { config } } : {}),
    expiry: authorization.expiry,
    key: { address: owner.address, type: keyType },
    limits: authorization.limits?.map(({ limit, period, token }) => ({
      limit: BigInt(limit),
      ...(period ? { period } : {}),
      token,
    })),
    scopes: authorization.scopes,
  })

  return {
    accessKey,
    claim: {
      ...claim,
      accessKey: {
        address: authorization.address,
        expiry: authorization.expiry,
        ...(authorization.limits ? { limits: authorization.limits } : {}),
        ...(authorization.scopes ? { scopes: authorization.scopes } : {}),
      },
    },
    keyAuthorization: KeyAuthorization.toRpc(signed),
    owner,
  } as never
}

export declare namespace from {
  type Options = {
    /**
     * What the key may do as the access key after the claim. Absent, the claim keeps no access key,
     * and the key signs nothing for the account after it.
     */
    accessKey?: Permissions | undefined
    /** The claimed account, with its key as a local account. */
    account: Claimable
  }

  type ReturnType<withAccessKey extends boolean = boolean> = {
    /** The claim that the request sends. */
    claim: withAccessKey extends true ? Claim & { accessKey: AccessKey } : Claim
    /** The key, which signs the claim's digest. */
    owner: Owner
  } & (withAccessKey extends true
    ? {
        /** The access key that the grant authorizes: the permissions, with the key as `account`. */
        accessKey: Permissions & { account: Account.Account }
        /** The key's authorization, signed by the account, which the grant's authorization keeps. */
        keyAuthorization: KeyAuthorization.Rpc
      }
    : {
        accessKey?: undefined
        keyAuthorization?: undefined
      })
}

/**
 * Returns the key of `account`, as {@link from} does, with its key type, which Viem's account of a
 * private key leaves out. It sends no request, and signs nothing.
 *
 * @throws {RequestError} With `invalid_claim` and status 0, as {@link from} throws it for the account.
 */
export function key(account: Claimable): Owner & {
  /** The key's type. A WebCrypto key is a P256 key. */
  keyType: 'p256' | 'secp256k1'
} {
  const { owner } = signer(account)
  return {
    ...owner,
    keyType: owner.keyType === 'p256' ? 'p256' : 'secp256k1',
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

/**
 * Checks a pending claim's transaction with {@link verify}, and returns the key's signature of its
 * digest, serialized as `POST /v1/account/claim` takes it: a 65-byte signature of a secp256k1
 * key, or the signature envelope of a P256 key.
 *
 * @throws {RequestError} With `invalid_claim` and status 0, for an `owner` that is not the key that
 *   the claim names, and as {@link verify} throws it. Nothing is signed.
 *
 * @example
 * ```ts
 * import { Claim } from 'accounts/internal'
 *
 * const signature = await Claim.sign(pending, { claim, owner })
 * await Actions.account.claim(auth, { id: pending.id, signature })
 * ```
 */
export async function sign(
  pending: Pick<Pending, 'digest' | 'transaction'>,
  options: sign.Options,
): Promise<`0x${string}`> {
  const { claim, owner } = options
  // The digest of a root account does not name its sender, so only the claim's own key signs it.
  const key = keyOf(claim)
  if (!key || !Address.isEqual(owner.address, key))
    throw invalid(
      'Invalid `claim`: the key of the account is not the key that the claim names. Pass the account that the request named as `claim`.',
    )
  const digest = await verify(pending, claim)
  return owner.sign({ hash: digest })
}

export declare namespace sign {
  type Options = {
    /** The claim that the request sent. */
    claim: Claim
    /** The key, from {@link from}. */
    owner: Owner
  }
}

/** Returns `claim` in the shape of Tempo ID's API, with snake_case members. */
export function toJson(claim: Claim) {
  const { accessKey, account, chain, config, key } = claim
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
    ...(config ? { config } : {}),
    key: {
      ...(key.publicKey ? { public_key: key.publicKey } : {}),
      type: key.type,
    },
  }
}

/**
 * Checks that a pending claim's transaction does what `claim` asks, and nothing else, and returns
 * the digest that the key signs. The key's signature authorizes any transaction of the account, so
 * only a transaction with these calls passes, on the claim's chain:
 * - With the claim's access key, first the authorization of the key as the access key, with the
 *   claim's expiry, limits, and scopes.
 * - Then one change of the account to one new owner of weight 1 at threshold 1, other than the key:
 *   the update of the claimed configuration, or the upgrade of the key's root account in place.
 *
 * The transaction moves no value, and carries no other call, key authorization, authorization list,
 * or signature. A program that polls with `Actions.device.poll` checks `claim_pending` with it
 * before it signs.
 *
 * The signature cannot outlive the claim or cost the account more than a claim needs:
 * - `validBefore` is set, and at most 360 seconds from now: the 300 seconds that the chain allows a
 *   transaction of an expiring nonce, with 60 seconds of clock skew. `validAfter` is absent, or at
 *   most 60 seconds from now.
 * - A transaction without a fee payer, whose fee the account pays, names `gas` and `maxFeePerGas`,
 *   and costs at most 1 USD: `gas` × `maxFeePerGas`, in attodollars, at most 10¹⁸.
 *   `maxPriorityFeePerGas` is at most `maxFeePerGas`. A sponsored transaction, whose fee payer
 *   signs after the key, carries no fee payer signature yet.
 * - `feeToken` is absent, or a TIP-20 token, whose address starts with `0x20c0`.
 *
 * The digest of a configurable account is its configuration's sign payload of the transaction. The
 * digest of a root account is the transaction's own sign payload.
 *
 * @throws {RequestError} With `invalid_claim` and status 0, for any other transaction, or a digest
 *   that another transaction derives. Nothing is signed, and the key keeps the account.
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
  // Each import names what it reads, so a bundler keeps no other export of the module.
  const [
    { AccountConfig, TxEnvelopeTempo },
    decodeFunctionData,
    { Abis, Actions, Addresses },
  ] = await Promise.all([
    import('ox/tempo').then(({ AccountConfig, TxEnvelopeTempo }) => ({
      AccountConfig,
      TxEnvelopeTempo,
    })),
    import('viem').then(({ decodeFunctionData }) => decodeFunctionData),
    import('viem/tempo').then(({ Abis, Actions, Addresses }) => ({
      Abis,
      Actions,
      Addresses,
    })),
  ])
  const fail = (reason: string) =>
    invalid(
      `Invalid claim: Tempo ID sent a claim transaction that ${reason}. Nothing was signed, and the owner key keeps the account. Start the claim again.`,
    )
  const same = (a: string | undefined, b: string | undefined) =>
    !!a && !!b && Address.isEqual(a as Address.Address, b as Address.Address)
  const { accessKey } = claim
  const keyAddress = keyOf(claim)
  // A grant that an earlier release saved names no key, whose only type was secp256k1.
  const keyType = (claim.key as Key | undefined)?.type ?? 'secp256k1'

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
  const [authorize, change] = accessKey ? calls : [undefined, ...calls]
  if (
    calls.length !== (accessKey ? 2 : 1) ||
    !change ||
    (accessKey && !authorize)
  )
    throw fail(
      accessKey
        ? claim.config
          ? 'makes other calls than the authorization of the access key and the update of the owners'
          : 'makes other calls than the authorization of the access key and the upgrade of the account'
        : claim.config
          ? 'makes other calls than the update of the owners'
          : 'makes other calls than the upgrade of the account',
    )

  // With an access key, the first call authorizes the key with the claim's permissions.
  if (accessKey && authorize) {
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
    // Signature type 0 is secp256k1, and 1 is P256, also for a WebCrypto key.
    if (
      !same(keyId, accessKey.address) ||
      !same(keyId, keyAddress) ||
      Number(signatureType) !== (keyType === 'secp256k1' ? 0 : 1)
    )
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
  }

  // The last call hands the account to one new owner: an update of the claimed configuration, or
  // the upgrade of the root account in place.
  if (!same(change.to, Addresses.configurableAccount))
    throw fail('does not change the owners of the account')
  const changed = (() => {
    try {
      return decodeFunctionData({
        abi: Abis.configurableAccount,
        data: change.data ?? '0x',
      })
    } catch {
      return undefined
    }
  })()
  const functionName = claim.config ? 'updateConfig' : 'upgradeAccount'
  if (changed?.functionName !== functionName)
    throw fail(
      claim.config
        ? 'does not update the owners of the account'
        : 'does not upgrade the account',
    )
  // `updateConfig` takes the current configuration first, and `upgradeAccount` takes none.
  const [threshold, owners] = (claim.config
    ? changed.args.slice(1)
    : changed.args) as unknown as [
    bigint | number,
    readonly { owner: Address.Address; weight: bigint | number }[],
  ]
  const [owner] = owners
  if (
    owners.length !== 1 ||
    !owner ||
    Number(owner.weight) !== 1 ||
    Number(threshold) !== 1 ||
    /^0x0{40}$/i.test(owner.owner)
  )
    throw fail('does not hand the account to one owner of weight 1')
  if (
    same(owner.owner, keyAddress) ||
    same(owner.owner, claim.account) ||
    claim.config?.owners.some((entry) => same(entry.owner, owner.owner))
  )
    throw fail('keeps the owner key as an owner of the account')
  const nextConfig = {
    owners: [{ owner: owner.owner, weight: 1 }],
    threshold: 1,
  }
  const config = claim.config ? AccountConfig.from(claim.config) : undefined
  const expected = config
    ? Actions.accounts.updateConfig.call({ currentConfig: config, nextConfig })
    : Actions.accounts.upgrade.call(nextConfig)
  if (change.data?.toLowerCase() !== expected.data.toLowerCase())
    throw fail(
      config
        ? 'updates another configuration than the claimed account'
        : 'upgrades the account to another configuration',
    )

  const payload = TxEnvelopeTempo.getSignPayload(envelope)
  const digest = config
    ? AccountConfig.getSignPayload({ account: claim.account, config, payload })
    : payload
  if (digest.toLowerCase() !== pending.digest.toLowerCase())
    throw fail('derives another digest than the one it sent')
  return digest
}

/** The key of a claim, as a local account that signs a hash. */
type Owner = LocalAccount & {
  /** Signs a hash with the key. */
  sign: NonNullable<LocalAccount['sign']>
  /** The key's type, which Viem's account of a private key leaves out. */
  keyType?: string | undefined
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
 * Returns the configuration of a configurable account, and its key: its one owner, as a local
 * secp256k1 or P256 account, whose weight meets the threshold. A root account has no configuration,
 * and is its own key.
 */
function signer(account: Claimable): {
  config: Account.ConfigurableAccount['config']
  owner: Owner
} {
  const { config, owner } = (() => {
    if (account.source !== 'configurable')
      return { config: undefined, owner: account }
    const { config, owners } = account as Account.ConfigurableAccount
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
    if (BigInt(entry.weight) < BigInt(config.threshold))
      throw invalid(
        'Invalid `claim`: the weight of the owner does not meet the threshold of the account. Configure the account with weight 1 and threshold 1.',
      )
    return { config, owner }
  })()
  const keyType = (owner as { keyType?: string | undefined }).keyType
  if (
    !['p256', 'secp256k1'].includes(keyType ?? 'secp256k1') ||
    !owner.sign ||
    owner.source === 'accessKey'
  )
    throw invalid(
      'Invalid `claim`: the key of the account is no secp256k1 or P256 key that signs here. Pass a key that `Account.fromSecp256k1`, `Account.fromP256`, or `Account.fromWebCryptoP256` returns.',
    )
  return { config, owner: owner as Owner }
}

/**
 * Returns the address of the key of `claim`: the one owner of a configurable account, or the root
 * account itself.
 */
function keyOf(
  claim: Pick<Claim, 'account' | 'config'>,
): Address.Address | undefined {
  return claim.config ? claim.config.owners[0]?.owner : claim.account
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
