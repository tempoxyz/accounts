/**
 * Decisions about a Tempo Account that a linked wallet owns, without Viem, so an instance's first
 * load can read them.
 * @module
 */
import type * as TempoAccount from './TempoAccount.js'

/**
 * Returns the address of `account` that the app `clientId` reuses without a read, or `undefined` if
 * another app linked the wallet that owns it. Only the linking app unlinks a wallet, and another
 * app's session never learns of the unlink, so that app reads the account again.
 *
 * @example
 * ```ts
 * const address = LinkedWallet.reusable(session.account, { clientId: 'tempo-cash' })
 * ```
 */
export function reusable(
  account: TempoAccount.TempoAccount | undefined,
  options: reusable.Options,
): `0x${string}` | undefined {
  if (!account) return undefined
  const elsewhere = account.keys.some(
    (key) => key.type === 'linked' && key.app?.clientId !== options.clientId,
  )
  return elsewhere ? undefined : account.address
}

export declare namespace reusable {
  type Options = {
    /** The client ID of the app that reads the account. */
    clientId: string
  }
}
