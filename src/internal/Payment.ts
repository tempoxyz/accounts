/**
 * A payment that `accounts.pay` requests: its shape for a plugin that sends it, and its memo.
 * @module
 */
import { Address, Hex } from 'ox'
import { RequestError } from '../Accounts.js'
import * as Permissions from '../Permissions.js'
import type * as Session from '../Session.js'

/** A memo that is hex: `0x` and an even count of hex digits. */
const hexPattern = /^0x(?:[0-9a-fA-F]{2})*$/

/**
 * An amount that is a decimal, as the limits of an access key take it, such as `50`, `.5`, or `5.`.
 * The fraction follows only a point, so no two quantifiers match the same digits.
 */
const amountPattern = /^(\d+(\.\d*)?|\.\d+)$/

/** The decimals of a TIP-20 token, which an amount holds at most, past its trailing zeros. */
const decimals = 6

/** A payment of `accounts.pay`, with its account and its chain resolved, and its memo as hex. */
export type Payment = {
  /** The user's Tempo Account that pays, on the payment's chain. */
  account: `0x${string}`
  /** The amount that the recipient receives, as a decimal string in whole units, such as `50`. */
  amount: string
  /** The payment's chain. */
  chainId: number
  /** The transfer's memo, as hex of 1 to 32 bytes. Absent, the transfer holds no memo. */
  memo?: `0x${string}` | undefined
  /** Rejects the payment with the signal's reason. */
  signal?: AbortSignal | undefined
  /**
   * A fixed session whose access key sends the payment, such as the session of a backend's request.
   * Absent, the instance's session sends it.
   */
  session?:
    | Pick<Session.Any, 'accessKey' | 'accessKeys' | 'account'>
    | undefined
  /** The recipient's address. */
  to: `0x${string}`
  /** The token that the recipient receives: its symbol in any case, such as `ousd`, or its address. */
  token: string
}

/**
 * Returns `value`, the amount of a payment, if it is a decimal string above 0 in whole units, with
 * at most 6 decimal places past its trailing zeros, such as `50`, `0.5`, or `1.50000000`.
 *
 * @example
 * ```ts
 * const amount = Payment.amount('0.5') // '0.5'
 * ```
 *
 * @throws {RequestError} `invalid_request` with the reason `invalid_field` and the field `amount`,
 * for any other value, such as `-5`, `0`, `1e3`, or a number.
 */
export function amount(value: string): string {
  // A caller without types can pass a number or a bigint, which an access key reads as base units.
  const fraction = typeof value === 'string' ? (value.split('.')[1] ?? '') : ''
  if (
    typeof value === 'string' &&
    amountPattern.test(value) &&
    /[1-9]/.test(value) &&
    !/[1-9]/.test(fraction.slice(decimals))
  )
    return value

  throw new RequestError({
    code: 'invalid_request',
    field: 'amount',
    message: `Invalid \`amount\`: "${String(value)}" is not a decimal above 0 with at most 6 decimal places. Pass such a decimal string, such as \`'50'\`.`,
    reason: 'invalid_field',
    status: 0,
  })
}

/**
 * Returns `value`, the memo of a payment, as the hex that the chain records: text as its UTF-8
 * bytes, and hex as its own bytes. Hex is `0x` and an even count of hex digits. Any other value is
 * text, such as `0xINV-1042`.
 *
 * @example
 * ```ts
 * const hex = Payment.memo('inv-1042') // '0x696e762d31303432'
 * ```
 *
 * @throws {RequestError} `invalid_request` with the field `memo`, for a memo that holds no byte, or
 * more than 32 bytes.
 */
export function memo(value: string): `0x${string}` {
  const hex = hexPattern.test(value)
    ? (value as `0x${string}`)
    : Hex.fromString(value)
  if (Hex.size(hex) >= 1 && Hex.size(hex) <= 32) return hex

  throw new RequestError({
    code: 'invalid_request',
    field: 'memo',
    message:
      'Invalid `memo`: it holds no byte, or more than 32 bytes. Pass text or hex of 1 to 32 bytes.',
    status: 0,
  })
}

/**
 * Returns `value`, the token of a payment, if the chain lists it: by its symbol in any case, such as
 * `ousd`, or by its address. Outside a page, only an access key sends a payment, and only of a
 * listed token, since its limits need the token's decimals.
 *
 * @example
 * ```ts
 * const token = Payment.token('ousd', { chainId: tempo.id }) // 'ousd'
 * ```
 *
 * @throws {RequestError} `invalid_request` with the reason `invalid_field` and the field `token`,
 * for a symbol or an address that the chain does not list.
 */
export function token(value: string, options: token.Options): string {
  const { chainId } = options
  try {
    Permissions.resolve(
      {
        limits: [{ limit: '1', token: value as Permissions.Token }],
        scopes: 'any',
      },
      { chainId },
    )
    return value
  } catch {
    throw new RequestError({
      code: 'invalid_request',
      field: 'token',
      message: `Invalid \`token\`: "${String(value)}" is no token that chain ${chainId} lists. Pass the symbol or the address of a listed token, such as \`'ousd'\`.`,
      reason: 'invalid_field',
      status: 0,
    })
  }
}

export declare namespace token {
  type Options = {
    /** The payment's chain. */
    chainId: number
  }
}

/**
 * Returns `value`, the recipient of a payment, if it is an address of 20 bytes: in lowercase, or
 * with the checksum of EIP-55 in mixed case.
 *
 * @example
 * ```ts
 * const to = Payment.to('0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326')
 * ```
 *
 * @throws {RequestError} `invalid_request` with the reason `invalid_field` and the field `to`,
 * for any other value, such as `0x123`, a name, or a mixed-case address with a wrong checksum.
 */
export function to(value: string): `0x${string}` {
  if (typeof value === 'string' && Address.validate(value))
    return value as `0x${string}`

  throw new RequestError({
    code: 'invalid_request',
    field: 'to',
    message:
      'Invalid `to`: it is no address of 20 bytes, or its checksum is wrong. Pass the address in lowercase, or with its checksum.',
    reason: 'invalid_field',
    status: 0,
  })
}
