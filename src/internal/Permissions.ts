/**
 * What an app's access key may do, and its resolution into the key authorization that a sign-in
 * requests, with the fee allowance of an access key whose limits cannot pay its network fees.
 * @module
 */
import { Address, Value } from 'ox'
import { Addresses, Scopes, Selectors } from 'viem/tempo'
import { defineToken, tokens } from 'viem/tokens'
import * as Chains from './Chains.js'
import type {
  Addressed,
  ChainId,
  Duration,
  HasAccessKey,
  Limit,
  Permissions,
  Resolved,
  Token,
  TokenSymbol,
  WithAccount,
  WithAddress,
} from '../Permissions.js'
import * as FeeAllowance from './FeeAllowance.js'

export type {
  Addressed,
  ChainId,
  Duration,
  HasAccessKey,
  Limit,
  Permissions,
  Resolved,
  Token,
  TokenSymbol,
  WithAccount,
  WithAddress,
}

/**
 * Thrown by {@link resolve}, and by each sign-in, for a decimal `limit` on a token that the chain
 * does not list, whose decimals the library thus does not list. Pass the limit in base units as a
 * bigint.
 */
export class DecimalsUnknownError extends Error {
  override readonly name = 'Permissions.DecimalsUnknownError'

  constructor(options: { token: string }) {
    super(
      `Unknown decimals for token ${options.token}: a decimal \`limit\` needs a listed token. Pass the limit in base units as a bigint, or name a listed token.`,
    )
  }
}

/**
 * Thrown by {@link resolve}, and by each sign-in, for a duration string that is not a whole number
 * and one of the units `s`, `m`, `h`, `d`, or `w`, such as `'1d'`.
 */
export class InvalidDurationError extends Error {
  override readonly name = 'Permissions.InvalidDurationError'

  constructor(options: { value: string }) {
    super(
      `Invalid duration "${options.value}": a duration is a whole number and one of the units s, m, h, d, or w, such as "30m" or "1d".`,
    )
  }
}

/**
 * Thrown by {@link resolve}, and by each sign-in, for a decimal `limit` that holds no plain decimal
 * number, such as one in exponent notation: `'1e-7'`, which `String(0.0000001)` returns. Pass the
 * limit without an exponent, or in base units as a bigint. Also thrown for a `limit` that is a
 * number, such as from an app without types. Pass the limit as a string.
 */
export class InvalidLimitError extends Error {
  override readonly name = 'Permissions.InvalidLimitError'

  constructor(options: { limit: number | string }) {
    super(
      typeof options.limit === 'number'
        ? `Invalid limit ${options.limit}: a limit is a decimal string or a bigint, not a number. Pass the limit as a string, such as "10", or in base units as a bigint.`
        : `Invalid limit "${options.limit}": a decimal limit holds only digits and one ".", such as "10" or "0.5". Pass the limit without an exponent, or in base units as a bigint.`,
    )
  }
}

/**
 * Thrown by {@link resolve}, and by each sign-in, for a decimal `limit` with more fractional digits
 * than its token's decimals, such as `'0.0000005'` for a 6-decimal token. Round the limit down.
 */
export class LimitPrecisionError extends Error {
  override readonly name = 'Permissions.LimitPrecisionError'

  constructor(options: { decimals: number; limit: string }) {
    super(
      `Invalid limit "${options.limit}": the token has ${options.decimals} decimals. Round the limit down to ${options.decimals} fractional digits.`,
    )
  }
}

/**
 * Thrown by {@link resolve}, and by each sign-in, for a limit that names a token symbol that the
 * chain does not list. Pass the token's address.
 */
export class TokenUnknownError extends Error {
  override readonly name = 'Permissions.TokenUnknownError'

  constructor(options: { chainId: number; token: string }) {
    super(
      `Unknown token "${options.token}" on chain ${options.chainId}. Name a token that the chain lists, such as "ousd", or pass its address.`,
    )
  }
}

/** Seconds in each unit of a {@link Duration}. */
const units = {
  d: 86_400,
  h: 3_600,
  m: 60,
  s: 1,
  w: 604_800,
} as const

/**
 * MACH, the machine token that MPP sessions pay in, at the same address on mainnet and Moderato.
 * Viem's token list does not name it.
 */
const mach = defineToken({
  addresses: {
    [Chains.ids.mainnet]: '0x20c000000000000000000000f37de3740adec032',
    [Chains.ids.testnet]: '0x20c000000000000000000000f37de3740adec032',
  },
  currency: 'USD',
  decimals: 6,
  name: 'MACH',
  symbol: 'MACH',
})

/**
 * Instantiates a {@link Permissions}, keeping `chainId` as a literal type.
 *
 * @example
 * ```ts
 * const permissions = Permissions.from({
 *   expiry: '1d',
 *   limits: [{ limit: '10', token: 'ousd' }],
 * })
 * ```
 */
export function from<const chainId extends number = number>(
  value: Permissions<chainId>,
): Permissions<chainId> {
  return value
}

/**
 * Returns `permissions` as the key authorization request sends them, on `chainId` unless they name
 * a chain. Each sign-in and `authorize` calls it, so an app calls it only to read what a request
 * will send, such as to show the access key before a sign-in. A {@link Duration} expiry counts from
 * the call, `expiry: false` becomes 0, and an absent expiry stays absent, for Tempo ID to fill. A
 * token symbol becomes the token's address on the chain, and a decimal limit becomes base units
 * with the token's decimals. Without `scopes`, the scopes come from `limits`, as
 * {@link Permissions} describes, and `scopes: 'any'` resolves to no scopes. Limits that name no
 * stablecoin, with named scopes that spend no other token, receive the fee allowance that
 * {@link Resolved} describes, as `fees`, apart from `limits`. An access key that another party
 * holds, which names its `address`, receives none.
 * @throws {DecimalsUnknownError} For a decimal limit on an unlisted token.
 * @throws {InvalidDurationError} For a malformed duration.
 * @throws {InvalidLimitError} For a decimal limit that holds no plain decimal number.
 * @throws {LimitPrecisionError} For a decimal limit finer than its token.
 * @throws {TokenUnknownError} For a symbol that the chain does not list.
 *
 * @example
 * ```ts
 * import { Permissions } from 'accounts'
 * import { tempo } from 'viem/tempo/chains'
 *
 * const resolved = Permissions.resolve(
 *   { expiry: '1d', limits: [{ limit: '10', token: 'ousd' }] },
 *   { chainId: tempo.id },
 * )
 * ```
 */
export function resolve(
  permissions: Permissions | WithAddress,
  options: resolve.Options,
): Resolved {
  const chainId = permissions.chainId ?? options.chainId

  const limits = permissions.limits?.map((entry) => {
    const token = listing({ chainId, token: entry.token })
    const limit = (() => {
      if (typeof entry.limit === 'bigint') return entry.limit
      // An app without types can pass a number, which no string method reads.
      if (typeof entry.limit !== 'string')
        throw new InvalidLimitError({ limit: entry.limit })
      if (!token.decimals)
        throw new DecimalsUnknownError({ token: entry.token })
      // `String(amount)` writes a small or a large number in exponent notation, which the type
      // admits. A negative limit passes, so the sign-in refuses it with its own reason.
      if (!/^-?(\d+\.?\d*|\.\d+)$/.test(entry.limit))
        throw new InvalidLimitError({ limit: entry.limit })
      // A rounded limit could exceed the maximum that the app names, so excess digits throw.
      const fraction = entry.limit.split('.')[1] ?? ''
      if (fraction.replace(/0+$/, '').length > token.decimals)
        throw new LimitPrecisionError({
          decimals: token.decimals,
          limit: entry.limit,
        })
      return Value.from(entry.limit, token.decimals)
    })()
    return {
      address: token.address,
      limit,
      period: entry.period,
      spenders: entry.spenders,
    }
  })

  const scopes = (() => {
    if (permissions.scopes === 'any') return undefined
    if (permissions.scopes || !limits) return permissions.scopes
    const reserve = Scopes.contract(
      Addresses.tip20ChannelReserve,
      Selectors.tip20ChannelReserve,
    )
    return [
      ...limits.flatMap((entry) => {
        const tip20 = Scopes.tip20(entry.address)
        return [
          tip20.transfer(),
          tip20.transferWithMemo(),
          ...(entry.spenders?.length
            ? [tip20.approve({ recipients: entry.spenders })]
            : []),
        ]
      }),
      reserve.open(),
      reserve.topUp(),
    ]
  })()

  // The holder of an access key verifies the limits that it named, so its request holds no more.
  const fees =
    'address' in permissions
      ? undefined
      : FeeAllowance.from({
          limits,
          scopes,
          tokens: listings({ chainId }),
        })

  const expiry = (() => {
    const value = permissions.expiry
    if (value === undefined) return undefined
    // TIP-1011 signs an expiry of 0 as an access key that never expires.
    if (value === false) return 0
    if (typeof value === 'number') return value
    return Math.floor(Date.now() / 1000) + seconds({ value })
  })()

  return {
    chainId,
    ...(expiry === undefined ? {} : { expiry }),
    ...(fees ? { fees } : {}),
    ...(limits
      ? {
          limits: limits.map((entry) => {
            const period =
              typeof entry.period === 'string'
                ? seconds({ value: entry.period })
                : entry.period
            // A period of 0 is a one-time total, which the request sends without a period.
            return {
              limit: entry.limit,
              ...(period ? { period } : {}),
              token: entry.address,
            }
          }),
        }
      : {}),
    ...(scopes ? { scopes } : {}),
  }
}

export declare namespace resolve {
  type Options = {
    /** The chain of permissions that name none, such as the instance's `chainId`. */
    chainId: number
  }
}

/**
 * Returns a check of whether the chain lists an address as a token, as Tempo ID lists them. Tempo
 * ID refuses a scope on such a token unless the limits name it. The list is read once, so one check
 * serves every scope of a request.
 */
export function listed(options: listed.Options): (address: string) => boolean {
  const { chainId } = options
  const addresses = new Set(
    listings({ chainId }).map((entry) => entry.address.toLowerCase()),
  )
  return (address) => addresses.has(address.toLowerCase())
}

export declare namespace listed {
  type Options = {
    /** The chain's ID. */
    chainId: number
  }
}

/**
 * Returns the address and decimals of `token` on the chain, as Tempo ID lists it. An address that
 * the chain does not list returns no decimals.
 */
function listing(options: listing.Options): {
  address: Address.Address
  decimals?: number | undefined
} {
  const { chainId, token } = options
  const listed = listings({ chainId })

  if (Address.validate(token, { strict: false })) {
    const match = listed.find((entry) => Address.isEqual(entry.address, token))
    return match ?? { address: token }
  }

  const match = listed.find((entry) => entry.symbol === token.toLowerCase())
  if (!match) throw new TokenUnknownError({ chainId, token })
  return match
}

declare namespace listing {
  type Options = {
    /** The chain's ID. */
    chainId: number
    /** The token's symbol or address. */
    token: Token
  }
}

/**
 * Returns the tokens of the chain, as Tempo ID lists them: each one's address, decimals, and symbol
 * in lowercase.
 */
function listings(options: listings.Options) {
  const { chainId } = options
  return [...tokens.tempo, mach].flatMap((entry) => {
    const addresses = entry.addresses as Record<number, string>
    // Devnets and a local Tempo node predeploy the testnet's tokens at the same addresses, which
    // Viem's list does not name. OUSD has its mainnet address on every Tempo chain.
    const address =
      addresses[chainId] ??
      (chainId === Chains.devIds.devnet || chainId === Chains.devIds.localnet
        ? addresses[Chains.ids.testnet]
        : undefined) ??
      (entry.symbol === 'OUSD' ? addresses[Chains.ids.mainnet] : undefined)
    if (!address) return []
    return [
      {
        address: Address.checksum(address as Address.Address),
        decimals: entry.decimals,
        symbol: entry.symbol.toLowerCase(),
      },
    ]
  })
}

declare namespace listings {
  type Options = {
    /** The chain's ID. */
    chainId: number
  }
}

/** Returns the seconds in a {@link Duration}. Throws `Permissions.InvalidDurationError`. */
function seconds(options: seconds.Options) {
  const match = /^(\d+)(d|h|m|s|w)$/.exec(options.value)
  if (!match) throw new InvalidDurationError({ value: options.value })
  return Number(match[1]) * units[match[2] as keyof typeof units]
}

declare namespace seconds {
  type Options = {
    /** The duration, such as `'1d'`. */
    value: string
  }
}
