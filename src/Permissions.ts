/**
 * What an app's access key may do, and its resolution into the key authorization that a sign-in
 * requests, with the fee allowance of an access key whose limits cannot pay its network fees.
 * @module
 */
import type { Address, Hex } from 'ox'
import { KeyAuthorization } from 'ox/tempo'
import type { OneOf } from 'viem'
import type { Account } from 'viem/tempo'
import type { tokens } from 'viem/tokens'
import type { AccessKey } from './internal/AccessKey.js'

export {
  DecimalsUnknownError,
  from,
  InvalidDurationError,
  InvalidLimitError,
  LimitPrecisionError,
  resolve,
  TokenUnknownError,
} from './internal/Permissions.js'

/**
 * A length of time: a whole number and a unit, such as `'30m'` or `'1d'`. The units are seconds
 * (`s`), minutes (`m`), hours (`h`), days (`d`), and weeks (`w`).
 */
export type Duration = `${bigint}${'d' | 'h' | 'm' | 's' | 'w'}`

/** How much of one token an access key may spend. */
export type Limit = {
  /**
   * The total that the access key may spend: a decimal string in the token's units, such as `'10'`,
   * or a bigint in base units, such as `10_000_000n`. A decimal string needs a listed token. A
   * sign-in with a limit outside the uint256 range throws `Accounts.RequestError` with `invalid_field` before the
   * request that carries the access key.
   */
  limit: bigint | `${number}`
  /**
   * The period after which the limit resets: a {@link Duration}, such as `'1d'`, or whole seconds.
   * Absent for a one-time total. A sign-in with a negative duration, fractional or negative seconds, or a period
   * above `Number.MAX_SAFE_INTEGER` seconds, throws `Accounts.RequestError` with
   * [`invalid_period`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#invalid_period)
   * and status 0, before the request that carries the access key.
   */
  period?: Duration | number | undefined
  /**
   * The contracts that the access key may approve to spend the token. Absent, the scopes that
   * {@link resolve} fills from the limits include no `approve`. A sign-in with the zero address or
   * a repeated address throws `Accounts.RequestError` with
   * [`invalid_recipients`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#invalid_recipients)
   * and status 0, before the request that carries the access key.
   */
  spenders?: readonly Address.Address[] | undefined
  /** The token: its symbol on the chain, such as `'ousd'` or `'OUSD'`, or its address. */
  token: Token
}

/**
 * What an app's access key may do. `Accounts.create` takes it, or a function that returns it, for
 * each sign-in, and each sign-in and `authorize` take it as `accessKey`, or `false` for no access
 * key. {@link resolve} turns it into the key authorization request at each call. Without `expiry`,
 * a sign-in and `authorize` request an access key that expires a day after the request. Without
 * `limits`, the access key spends
 * any amount. Without `scopes`, {@link resolve} fills them from `limits`. An access key that never
 * expires (`expiry: false`), spends any amount (no `limits`), or makes any call (`scopes: 'any'`)
 * is an
 * [access key without bounds](https://github.com/tempoxyz/id/blob/main/docs/permissions.md#access-keys-without-bounds).
 * Tempo ID refuses it, unless a headless sign-in of an app with the `tempo-id:sign` scope requests
 * it. `chainId` types the authorization's `accessKey.chainId`.
 */
export type Permissions<chainId extends number = number> = {
  /** The access key's chain, such as `tempoTestnet.id`. Defaults to the instance's `chainId`. */
  chainId?: chainId | undefined
  /**
   * When the access key expires: a {@link Duration} from the request, such as `'1d'`, Unix
   * seconds, such as Viem's `Expiry.days(1)`, or `false` for an access key that never expires. A
   * sign-in with a number that has passed, such as a lifetime of `3600` in place of `'1h'`, throws
   * [`expiry_passed`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#expiry_passed) with
   * `status` 0, before the request that carries the access key or the navigation to Tempo ID. A
   * number that is not a whole number of seconds, such as `Date.now() / 1000 + 3600`, or that holds
   * milliseconds, such as `Date.now() + 3_600_000`, throws
   * [`invalid_expiry`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#invalid_expiry)
   * with status 0 there too, since Tempo ID's page reads milliseconds as an expiry thousands of
   * years away. For `false`, the request sends an expiry of 0. Tempo ID accepts it only for a headless sign-in of a
   * first-party app with the `tempo-id:sign` scope, and refuses it elsewhere with
   * [`invalid_expiry`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#invalid_expiry).
   * A redirect or dialog sign-in throws it with status 0, before Tempo ID's page opens.
   * Absent, a sign-in and `authorize` request `'1d'`. {@link resolve} leaves it absent, and Tempo
   * ID then fills it with the app's refresh token lifetime, at most one year.
   */
  expiry?: Duration | number | false | undefined
  /**
   * How much of each token the access key may spend, in total or per `period`, such as
   * `[{ limit: '10', token: 'ousd' }]`. Each token takes one limit. A sign-in with two limits on
   * one token, such as `'ousd'` and its address, throws `Accounts.RequestError` with
   * `duplicate_limit` before the request that carries the access key. An empty list throws
   * `Accounts.RequestError` with `empty_limits` and status 0 there too. Absent for an access key
   * that spends any amount of any token.
   */
  limits?: readonly Limit[] | undefined
  /**
   * The calls the access key may make, such as `[Scopes.tip20(token).transfer()]` from Viem, or
   * `'any'` for an access key that makes any call, also with `limits`. Absent with `limits`, the
   * scopes are `transfer` and `transferWithMemo` on each limited token, `approve` to each limit's
   * `spenders`, and `open` and `topUp` on the TIP-1034 channel reserve, which MPP sessions pay
   * through. Absent without `limits`, the request sends no scopes, and the access key makes any
   * call. Named scopes replace the filled ones. An empty list throws `Accounts.RequestError` with
   * `empty_scopes` and status 0. A malformed selector throws `unsupported_call`,
   * two scopes of one call on a target throw `duplicate_scope`,
   * a repeated or zero address in a scope's `recipients` throws `invalid_recipients`, and a scope
   * on a token that Tempo ID lists, which `limits` leaves out, throws `scope_without_limit`, each
   * with status 0, before the request that carries the access key. Only a headless
   * access key of an app with `tempo-id:sign` may make any call. Tempo ID refuses it elsewhere with
   * [`missing_permissions`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#missing_permissions).
   */
  scopes?: KeyAuthorization.KeyAuthorization['scopes'] | 'any'
}

/**
 * The access key of a low-level action: its {@link Permissions}, and the app's own access key in
 * place of a new one, as a Viem account, or as its `publicKey` and `type` for an access key whose
 * private key the page does not hold.
 */
export type WithAccount<chainId extends number = number> =
  Permissions<chainId> &
    OneOf<
      | {
          /**
           * The app's own access key, as a Viem account. Its `access` names the Tempo Account, which
           * defaults to the app's selected account, or the user's oldest. Defaults to a new access
           * key, whose material the authorization keeps.
           */
          account?: Account.Account | undefined
        }
      | {
          /**
           * The public key of the app's own access key, with or without its `0x04` prefix. The
           * result's `signer` rejects each signature with `AccessKey.SignerRequiredError`.
           */
          publicKey: Hex.Hex
          /** The signature type of the access key of `publicKey`. Defaults to `secp256k1`. */
          type?: 'p256' | 'secp256k1' | undefined
        }
    >

/**
 * The access key of a redirect or dialog sign-in that another party holds, such as an MPP merchant,
 * named by its `address`. The result holds the signed access key, and no `signer`, since nothing on
 * the page signs with it.
 */
export type WithAddress<chainId extends number = number> =
  Permissions<chainId> & {
    /**
     * The Tempo Account that the access key acts for. Defaults to the app's selected account, or
     * the user's oldest.
     */
    access?: Address.Address | undefined
    /** The access key's address. */
    address: Address.Address
    /** The signature type of the access key. Defaults to `secp256k1`. */
    type?: 'p256' | 'secp256k1' | 'webAuthn' | undefined
    /**
     * 32 bytes that the key authorization binds unchanged as its `witness`, such as the ID of an
     * MPP subscription challenge. Absent, the key authorization binds none.
     */
    witness?: Hex.Hex | undefined
  }

/**
 * Whether an action's `accessKey` names an access key that another party holds, by its address.
 */
export type Addressed<accessKey> = accessKey extends {
  address: Address.Address
}
  ? true
  : false

/**
 * The permissions that {@link resolve} returns, as the key authorization request sends them: Unix
 * seconds, base units, addresses, and scopes. The request sends `fees` after `limits`, as limits of
 * the access key.
 */
export type Resolved = {
  /** The access key's chain: the chain that the permissions name, else the `chainId` option. */
  chainId: number
  /**
   * When the access key expires, in Unix seconds, or 0 for an access key that never expires. Absent
   * for the expiry that Tempo ID fills.
   */
  expiry?: number | undefined
  /**
   * The fee allowance: how much of each stablecoin the access key may spend on network fees, in base
   * units, apart from `limits`. Tempo charges the fees of an access key to its limit of the fee
   * token, so limits that name no stablecoin, such as limits of MACH alone, pay no fee. The
   * allowance is 0.1 of each of pathUSD, USDC.e, USDT0, OUSD, alphaUSD, betaUSD, and thetaUSD that
   * the chain lists. No scope calls those tokens, so the allowance pays fees only. Absent for
   * limits that name one of those stablecoins, for an access key without limits or without scopes,
   * for an access key that another party holds, whose holder verifies the limits that it named,
   * and for scopes that call a contract that spends the token that its call names: the TIP-1034
   * channel reserve, the stablecoin DEX, or the fee manager. The scopes that `resolve` fills from
   * the limits call the channel reserve, so only named scopes receive an allowance.
   */
  fees?: KeyAuthorization.KeyAuthorization['limits']
  /**
   * How much of each token the access key may spend, in base units, with each `period` in seconds,
   * as the permissions name it, without `fees`.
   */
  limits?: KeyAuthorization.KeyAuthorization['limits']
  /**
   * The calls the access key may make. Absent for an access key that makes any call: for
   * `scopes: 'any'`, or for permissions without `scopes` and `limits`.
   */
  scopes?: KeyAuthorization.KeyAuthorization['scopes']
}

/** The symbol of a token that the library lists for Tempo chains, as listed or in lowercase. */
export type TokenSymbol =
  | (typeof tokens.tempo)[number]['symbol']
  | Lowercase<(typeof tokens.tempo)[number]['symbol']>
  | 'mach'
  | 'MACH'

/** A token: its symbol on the chain, as listed or in lowercase, or its address. */
export type Token = Address.Address | TokenSymbol

/**
 * Whether an action with `accessKey` authorizes an access key: `true` for an access key, `false`
 * for none, and `boolean` for a value that may be either. It decides whether the result holds
 * `accessKey` and `signer`.
 */
export type HasAccessKey<accessKey> = accessKey extends undefined ? false : true

/**
 * The literal chain that `accessKey` names, or `fallback`, such as the instance's chain, for an
 * access key that names none. It types the result's `key.chainId`.
 */
export type ChainId<
  accessKey,
  fallback extends number = number,
> = accessKey extends { chainId?: infer id }
  ? // A `Permissions<chainId>` names its chain in an optional property.
    [Exclude<id, undefined>] extends [never]
    ? fallback
    : Exclude<id, undefined> extends number
      ? Exclude<id, undefined>
      : fallback
  : fallback

/**
 * Returns what an access key's signed authorization permits: its chain, its limits in base units,
 * and its scopes, without its expiry. A limit without a period holds no `period`. An authorization
 * without scopes makes any call, so its `scopes` are `'any'`. A renewal of an expired access key
 * requests them again, so the new access key does what the old one did.
 *
 * @example
 * ```ts
 * import { Permissions } from 'accounts'
 *
 * const { session } = accounts.useSession()
 * const { limits } = Permissions.fromAccessKey(session.accessKey)
 * ```
 */
export function fromAccessKey(
  accessKey: Pick<AccessKey, 'keyAuthorization'>,
): Permissions {
  const authorization = KeyAuthorization.fromRpc(accessKey.keyAuthorization)
  return {
    chainId: Number(authorization.chainId),
    // A key authorization holds a period of 0 for a limit without a period.
    limits: authorization.limits?.map((entry) => ({
      limit: entry.limit,
      ...(entry.period ? { period: entry.period } : {}),
      token: entry.token,
    })),
    scopes: authorization.scopes ?? 'any',
  }
}
