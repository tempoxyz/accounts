/**
 * Decisions about a Tempo Account that a linked wallet owns, without Viem, so an instance's first
 * load can read them.
 * @module
 */
import type * as TempoAccount from './TempoAccount.js'

/**
 * Returns the address of `account` that an app reuses without a read, or `undefined` if only linked
 * wallets own it. An unlink updates only the store of the instance that sends it, so any other
 * session, also one of the linking app on another device, reads such an account again. An owner key
 * that no unlink removes, such as a passkey, keeps the account the user's.
 *
 * @example
 * ```ts
 * const address = LinkedWallet.reusable(session.account)
 * ```
 */
export function reusable(
  account: TempoAccount.TempoAccount | undefined,
): `0x${string}` | undefined {
  if (!account) return undefined
  const kept = account.keys.some((key) => key.type !== 'linked')
  return kept ? account.address : undefined
}
