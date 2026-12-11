/**
 * A payment that `accounts.pay` requests: its shape for a plugin that sends it, and its memo.
 * @module
 */
import { Address } from 'ox'
import { RequestError } from '../Accounts.js'
import type * as Session from '../Session.js'
import * as Permissions from './Permissions.js'
export { amount, memo, to } from './PaymentFields.js'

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
 * Returns whether the limits of the session's access key on `options.chainId` name `token`, a token
 * that the chain lists. An access key spends only the tokens that its limits name, whatever the
 * amount. Returns `true` without an access key on the chain, and for an access key without limits.
 *
 * @example
 * ```ts
 * if (!Payment.limited(session, 'ousd', { chainId: tempo.id })) await signInAgain()
 * ```
 */
export function limited(
  session: Pick<Session.Any, 'accessKey' | 'accessKeys'>,
  token: string,
  options: limited.Options,
): boolean {
  const { chainId } = options
  const accessKey = [session.accessKey, ...(session.accessKeys ?? [])].find(
    (entry) => entry && Number(entry.chainId) === chainId,
  )
  if (!accessKey) return true
  const { limits } = accessKey.keyAuthorization
  if (!limits) return true

  const resolved = Permissions.resolve(
    {
      limits: [{ limit: '1', token: token as Permissions.Token }],
      scopes: 'any',
    },
    { chainId },
  ).limits?.[0]
  return (
    resolved !== undefined &&
    limits.some((entry) => Address.isEqual(entry.token, resolved.token))
  )
}

export declare namespace limited {
  type Options = {
    /** The payment's chain. */
    chainId: number
  }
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
