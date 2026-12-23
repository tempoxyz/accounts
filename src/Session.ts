/**
 * The session of a signed-in user, which an instance holds and saves to its store.
 * @module
 */
import type * as AccessKey from './internal/AccessKey.js'
import * as AccessKeyMeta from './internal/AccessKeyMeta.js'
import type * as TempoAccount from './internal/TempoAccount.js'
import type { Tokens } from './internal/Tokens.js'
import type { User } from './internal/User.js'

/**
 * The session of a user whom Tempo ID signed in, which an instance holds and saves to its store, and
 * each sign-in of a Tempo ID plugin returns. It holds the {@link Tokens}, the user, the app's access
 * key as data, the user's Tempo Account, and any signature of the sign-in's challenge.
 * {@link expired} reports an access key past its expiry. An instance with the `local` plugin holds
 * {@link Any} instead.
 */
export type Session = TempoIdSession

/**
 * Any session that an instance holds: a Tempo ID sign-in's, the `local` plugin's, or a guest
 * session of an instance with `guest`.
 */
export type Any = GuestSession | LocalSession | TempoIdSession

/**
 * The session that an instance of `plugins` holds: {@link Session} for plugins whose ids exclude the
 * `local` plugin's, else {@link Any}, such as for a list of any plugins. With `guest`, the session
 * can also be a {@link GuestSession}.
 */
export type Of<
  plugins extends readonly { id: string }[],
  guest extends boolean | undefined = undefined,
> =
  | (string extends plugins[number]['id']
      ? Any
      : 'local' extends plugins[number]['id']
        ? Any
        : Session)
  | (true extends guest ? GuestSession : never)

/**
 * The session of a guest account: a root Tempo Account whose owner is a P256 key pair in the
 * instance's store, with no Tempo ID sign-in. Tempo ID issues it no tokens and names no user, and it
 * holds no access key. The owner signs each transaction. The store keeps the key pair under its own
 * entry, so the session holds only its public key. A sign-out ends the session and keeps the key
 * pair, so the next guest session holds the same account.
 */
export type GuestSession = {
  accessKey?: undefined
  accessKeys?: undefined
  accessToken?: undefined
  account?: undefined
  /** The guest account, the address of the key pair's public key. */
  address: `0x${string}`
  challengeSignature?: undefined
  expiresAt?: undefined
  idToken?: undefined
  /** Marks a guest session. */
  kind: 'guest'
  /** The key pair's public key, serialized, which derives `address`. */
  publicKey: `0x${string}`
  receivedAt?: undefined
  refreshToken?: undefined
  /**
   * When the guest session started, in milliseconds, and greater than each earlier revision. Of two
   * saved copies of one guest session, the greater revision is the later one.
   */
  revision: number
  user?: undefined
}

/**
 * The session of an account whose owner key the instance holds, which the `local` plugin signs in.
 * Tempo ID issues it no tokens and names no user: `address` is the owner's account, and the owner
 * signs each access key that it holds. It expires only with its access keys.
 */
export type LocalSession = Omit<
  TempoIdSession,
  keyof Tokens | 'kind' | 'user'
> & {
  accessToken?: undefined
  /** The account of the owner key. */
  address: `0x${string}`
  expiresAt?: undefined
  idToken?: undefined
  /** Marks a session of the `local` plugin. */
  kind: 'local'
  receivedAt?: undefined
  refreshToken?: undefined
  /**
   * When the `local` plugin last signed in, in milliseconds, and greater than each earlier
   * revision. Of two saved copies of one local session, the greater revision is the later one.
   */
  revision: number
  user?: undefined
}

/** The session of a user whom Tempo ID signed in, with its tokens. */
export type TempoIdSession = Tokens & {
  /** Absent for a session of Tempo ID, such as one that an earlier release saved. */
  kind?: 'tempoId' | undefined
  /**
   * The app's access key, with its material: the latest sign-in's, or, after `switchChain`, the one
   * on the instance's chain. The `viem` plugin signs with it. Absent after a sign-in without an
   * access key, and after a switch to a chain where the session holds none.
   */
  accessKey?: AccessKey.AccessKey | undefined
  /**
   * The app's access keys on chains other than the chain of `accessKey`, at most one for each
   * chain. The `viem` plugin's client of each chain signs with the access key on it. A
   * transaction's request for an access key on a new chain adds one. Its sign-in of the same user
   * keeps them, unless it returns an access key on the same chain. Any other new sign-in replaces
   * them. Absent without one.
   */
  accessKeys?: readonly AccessKey.AccessKey[] | undefined
  /**
   * The user's Tempo Account that Tempo ID selects for the app, on the instance's chain: the account
   * that the user selected, else the oldest. Absent where the sign-in read no account, such as a
   * sign-in through a redirect, a dialog, or a device, and after a `switchChain` of a session with
   * access keys. `accounts.account.get` reads it. A read that the session's access token
   * authenticates, on the instance's chain, saves it in the session.
   */
  account?: TempoAccount.TempoAccount | undefined
  /**
   * The Tempo Account that signed the sign-in's `challenge`. Absent without a challenge, and after a
   * sign-in through a redirect, a dialog, or a device, it is the only account address the session
   * holds without an access key.
   */
  address?: `0x${string}` | undefined
  /**
   * The signature of the sign-in's `challenge` by `address`, serialized. Without an access key, it
   * signs the challenge's EIP-191 hash, as `personal_sign` does, on the instance's chain, so Viem's
   * `verifyMessage` verifies it. With one, whose `witness` binds that hash
   * ([TIP-1053](https://tips.sh/1053)), it is the key authorization's signature, which verifies over
   * the key authorization's digest. A passkey registration with an access key signs the same way. A
   * Tempo ID that binds its own witness to a passkey registration returns a signature over the
   * EIP-191 hash instead, whose key authorization's witness is not that hash. A refresh keeps it,
   * and the next sign-in or authorization replaces it.
   */
  challengeSignature?: `0x${string}` | undefined
  /**
   * The count of wallet unlinks that `accounts.account.unlink` made in the session, in any
   * instance that shares its store. A read of the account that began at another count saves no
   * account. A refresh keeps it. Absent before the first unlink.
   */
  unlinks?: number | undefined
  /** The signed-in user, from the ID token. */
  user: User
}

/**
 * The status of an instance's session, with the session to show, which `accounts.session.status`
 * and `accounts.useSession()` return. It is the state of `accounts.session.actor`. An authorization
 * of the browser's Tempo ID session, such as `accounts.authorize`, holds it at `pending`, or at
 * `reauthorizing` while it renews a saved session whose access key expired.
 */
export type Status<session extends Any = Session> =
  | {
      /** No session to show. */
      session: undefined
      /**
       * The instance reads the saved session, completes a redirect's callback, or authorizes the
       * browser's Tempo ID session with no saved session to show.
       */
      status: 'pending'
    }
  | {
      /**
       * The saved session whose access key expired, which the authorization renews. Its access key
       * signs nothing, so it shows only the user and the account.
       */
      session: session
      /** An authorization renews the saved session, which expired. */
      status: 'reauthorizing'
    }
  | {
      /** The session. */
      session: session
      /** The instance holds a session. */
      status: 'signedIn'
    }
  | {
      /** No session. */
      session: undefined
      /** The instance holds no session, and no authorization runs. */
      status: 'signedOut'
    }

/**
 * Instantiates a {@link Session}.
 *
 * @example
 * ```ts
 * const session = Session.from({ ...tokens, accessKey, user })
 * ```
 */
export function from<const value extends Any>(value: value): value {
  return value
}

/**
 * Returns whether the session is a {@link GuestSession}, whose key pair in the store signs each
 * transaction.
 *
 * @example
 * ```ts
 * import { Session } from 'accounts'
 *
 * const session = await accounts.session.get()
 * if (session && Session.guest(session)) console.log(session.address)
 * ```
 */
export function guest(session: Any): session is GuestSession {
  return session.kind === 'guest'
}

/**
 * Returns whether the session is a {@link LocalSession}, which Tempo ID issued no tokens for.
 *
 * @example
 * ```ts
 * import { Session } from 'accounts'
 *
 * const session = await accounts.session.get()
 * if (session && !Session.local(session)) console.log(session.user.email)
 * ```
 */
export function local(session: Any): session is LocalSession {
  return session.kind === 'local'
}

/**
 * Returns whether the session is a {@link TempoIdSession}, which holds the tokens that Tempo ID
 * issued. A {@link GuestSession} and a {@link LocalSession} hold none.
 *
 * @example
 * ```ts
 * import { Session } from 'accounts'
 *
 * const session = await accounts.session.get()
 * if (session && Session.tempoId(session)) console.log(session.user.email)
 * ```
 */
export function tempoId(session: Any): session is TempoIdSession {
  return !guest(session) && !local(session)
}

/**
 * Returns who the session belongs to: the user's ID, `local:` and the lowercase address of a
 * {@link LocalSession}, or `guest:` and the lowercase address of a {@link GuestSession}. Two
 * sessions of the same subject belong to the same user.
 *
 * @example
 * ```ts
 * import { Session } from 'accounts'
 *
 * const same = Session.subject(before) === Session.subject(after)
 * ```
 */
export function subject(session: Any): string {
  if (guest(session)) return `guest:${session.address.toLowerCase()}`
  if (local(session)) return `local:${session.address.toLowerCase()}`
  return session.user.id
}

/**
 * Returns whether `session` belongs to the {@link subject} of `other`. A missing `session` belongs
 * to no one.
 *
 * @example
 * ```ts
 * import { Session } from 'accounts'
 *
 * if (!Session.same(await accounts.session.get(), before)) throw new Error('Signed out.')
 * ```
 */
export function same<session extends Any>(
  session: session | undefined,
  other: Any,
): session is session {
  return !!session && subject(session) === subject(other)
}

/**
 * Returns whether the session can no longer act: its access key expired, and no access key on another
 * chain lives, or, without an access key, its access token expired and it holds no refresh token. A
 * {@link GuestSession} never expires, since its key pair signs. A
 * session without an access key that holds a refresh token never expires here, since its tokens
 * refresh. An instance's status changes to `signedOut` once its session expires, and
 * `accounts.session.get()` empties such a session.
 *
 * @example
 * ```ts
 * import { Session } from 'accounts'
 *
 * const expired = Session.expired(session)
 * ```
 */
export function expired(session: Any): boolean {
  if (guest(session)) return false
  if (session.accessKey)
    return (
      AccessKeyMeta.expired(session.accessKey) &&
      !session.accessKeys?.some((entry) => !AccessKeyMeta.expired(entry))
    )
  if (session.accessKeys?.some((entry) => !AccessKeyMeta.expired(entry)))
    return false
  if (local(session)) return true
  return !session.refreshToken && session.expiresAt <= Date.now()
}
