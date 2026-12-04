/**
 * A payment that `accounts.pay` requests: its shape for a plugin that sends it, and its memo.
 * @module
 */
import { RequestError } from '../Accounts.js'
import * as Permissions from './Permissions.js'
export { amount, memo, type Payment, to } from './PaymentFields.js'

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
