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
 * that no unlink removes, such as the user's passkey, keeps the account the user's. A passkey's owner
 * key without its credential is not the user's, so it keeps no account.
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
  const kept = account.keys.some((key) =>
    key.type === 'webAuthn' ? !!key.credential : key.type !== 'linked',
  )
  return kept ? account.address : undefined
}

/**
 * Returns the address of the session's Tempo Account on `options.chainId`, and whether an app
 * reuses it without a read: the session's account on the instance's chain, or else the account of
 * an access key on the chain. Returns `undefined` when the session names no account on the chain.
 *
 * A read checks that the user still holds the account: one that only linked wallets own, as
 * {@link reusable} decides, and an access key's account after the session unlinked a wallet, since
 * an unlink can remove it. The read names the address, so it never returns another account.
 *
 * @example
 * ```ts
 * const held = LinkedWallet.held(session, { chainId: 4217, selected: 4217 })
 * ```
 */
export function held(
  session: Session.Any | undefined,
  options: held.Options,
): held.ReturnType {
  const { chainId, selected } = options
  if (!session) return undefined
  const account = chainId === selected ? session.account : undefined
  if (account && reusable(account))
    return { address: account.address, reused: true }
  const keyed = [session.accessKey, ...(session.accessKeys ?? [])].find(
    (entry) => entry && Number(entry.chainId) === chainId,
  )?.account
  const address = account?.address ?? keyed
  if (!address) return undefined
  const unlinked = 'unlinks' in session && !!session.unlinks
  return { address, reused: !account && !unlinked }
}

export declare namespace held {
  type Options = {
    /** The chain of the account. */
    chainId: number
    /** The instance's chain, which the session's account belongs to. */
    selected: number
  }

  type ReturnType =
    | {
        /** The account's address. */
        address: `0x${string}`
        /** Whether an app reuses the address without a read of the account. */
        reused: boolean
      }
    | undefined
}
