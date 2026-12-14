/**
 * Payment field types and validators (`amount`, `memo`, `to`) without token-list resolution.
 * @module
 */
import { Address, Hex } from 'ox'
import { RequestError } from '../Accounts.js'
export type { Payment } from './Payment.js'

/** A memo that is hex: `0x` and an even count of hex digits. */
const hexPattern = /^0x(?:[0-9a-fA-F]{2})*$/

/**
 * An amount that is a decimal, as the limits of an access key take it, such as `50`, `.5`, or `5.`.
 * The fraction follows only a point, so no two quantifiers match the same digits.
 */
const amountPattern = /^(\d+(\.\d*)?|\.\d+)$/

/** The decimals of a TIP-20 token, which an amount holds at most, past its trailing zeros. */
const decimals = 6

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
 * @throws {RequestError} `invalid_request` with the reason `invalid_field` and the field `memo`,
 * for a value other than a string of 1 to 32 bytes.
 */
export function memo(value: string): `0x${string}` {
  // TextEncoder converts a number or null to text, which the chain would record as the memo.
  if (typeof value === 'string') {
    const hex = hexPattern.test(value)
      ? (value as `0x${string}`)
      : Hex.fromString(value)
    const size = Hex.size(hex)
    if (size >= 1 && size <= 32) return hex
  }

  throw new RequestError({
    code: 'invalid_request',
    field: 'memo',
    message:
      'Invalid `memo`: expected a string of 1 to 32 bytes. Pass text or hex, or omit the memo.',
    reason: 'invalid_field',
    status: 0,
  })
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
