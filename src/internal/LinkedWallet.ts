/**
 * Decisions about a Tempo Account that a linked wallet owns, without Viem, so an instance's first
 * load can read them.
 * @module
 */
import type * as Session from '../Session.js'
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

/**
 * Returns the address of the session's Tempo Account on `options.chainId` that an app reuses without
 * a read: the session's account on the instance's chain, as {@link reusable} decides, or else the
 * account of an access key on the chain. Returns `undefined` when the account needs a read.
 *
 * An access key can name the account of a wallet that the session unlinked, so after an unlink the
 * session reuses no access key's account, and the app reads the account again.
 *
 * @example
 * ```ts
 * const address = LinkedWallet.held(session, { chainId: 4217, selected: 4217 })
 * ```
 */
export function held(
  session: Session.Any | undefined,
  options: held.Options,
): `0x${string}` | undefined {
  const { chainId, selected } = options
  if (!session) return undefined
  const own = chainId === selected ? reusable(session.account) : undefined
  if (own) return own
  if ('unlinks' in session && session.unlinks) return undefined
  return [session.accessKey, ...(session.accessKeys ?? [])].find(
    (entry) => entry && Number(entry.chainId) === chainId,
  )?.account
}

export declare namespace held {
  type Options = {
    /** The chain of the account. */
    chainId: number
    /** The instance's chain, which the session's account belongs to. */
    selected: number
  }
}
