/**
 * What the sign-in plugins share: the access key of a sign-in, the session that a sign-in's result
 * becomes, and the read of the account that Tempo ID selects for the app.
 * @module
 */
import { RequestError } from '../Accounts.js'
import type { Permissions } from '../Permissions.js'
import type * as Plugin from '../Plugin.js'
import type * as InternalSession from './Session.js'
import * as Session from '../Session.js'
import * as AccessKeyMeta from './AccessKeyMeta.js'
import type * as TempoAccount from './TempoAccount.js'
import type { Tokens } from './Tokens.js'
import type { User } from './User.js'
import * as Api from './Api.js'
import type * as ApiAccount from './ApiAccount.js'

/**
 * The `accessKey` of a sign-in: what the access key may do, a function that returns it, or `false`
 * for a sign-in without an access key. Absent, the instance's `accessKey` applies.
 */
export type AccessKeyOption =
  | Permissions
  | (() => Permissions | undefined)
  | false
  | undefined

/**
 * The `accessKey` of a headless sign-in, which also takes {@link External}. A redirect or backend
 * sign-in finishes in another request, which cannot rebuild an access key without its private key.
 */
export type AccessKeyOption_external = AccessKeyOption | External

/**
 * Another app's access key by its public key, whose private key that app holds, such as the access
 * key of an app whose dialog a wallet shows. The session then holds its key authorization, and the
 * account's owner signs for the session, since the session cannot sign with it.
 */
export type External = Permissions & {
  /** The public key of the other app's access key, with or without its `0x04` prefix. */
  publicKey: `0x${string}`
  /** The signature type of the access key of `publicKey`. Defaults to `secp256k1`. */
  type?: 'p256' | 'secp256k1' | undefined
}

/**
 * Returns the access key of a sign-in, or `undefined` for a sign-in without an access key, such as
 * one without a Tempo Account. An access key without `expiry` expires `AccessKey.defaultExpiry`
 * after the sign-in. The default access key of an instance without `accessKey` applies only to a
 * sign-in without a challenge, on a store that can keep it, and to no sign-in of a backend. Throws a
 * `TypeError` for an access key beside `account: false`, and on a page whose instance's `store` has
 * `json`, for an access key that the sign-in generates, before any request.
 */
export function accessKey(
  context: Plugin.Context,
  value: AccessKeyOption_external,
  options: accessKey.Options = {},
): Permissions | External | undefined {
  if (options.account === false && value)
    throw new TypeError(
      'Conflicting options: `accessKey` describes an access key for a Tempo Account, which `account: false` creates none of. Remove `accessKey`, or remove `account`.',
    )
  const resolved = (() => {
    const given = (() => {
      if (value === false) return undefined
      if (typeof value === 'function') return value()
      if (value) return value
      if (options.account === false) return undefined
      const configured = context.accessKey()
      if (configured) return configured
      // Only a passkey on a page signs an access key, so Tempo ID refuses each one of a backend, and
      // the refusal can spend the code. An access key that the app names still reaches Tempo ID.
      if (options.backend) return undefined
      // With the default access key, the challenge's signature would sign the key authorization,
      // which no EIP-191 verifier accepts. A page's store with `json` cannot keep its key.
      if (options.challenge) return undefined
      if (context.config.store?.json && typeof indexedDB !== 'undefined')
        return undefined
      return context.defaultAccessKey()
    })()
    if (!given || given.expiry !== undefined) return given
    return { ...given, expiry: AccessKeyMeta.defaultExpiry }
  })()
  // A page generates a non-extractable access key, which the save of the session would refuse after
  // Tempo ID spent the sign-in's code. An access key of `account` or `publicKey` holds no such key.
  const generated =
    !!resolved &&
    !('account' in resolved && resolved.account) &&
    !('publicKey' in resolved && resolved.publicKey)
  if (
    generated &&
    context.config.store?.json &&
    typeof indexedDB !== 'undefined'
  )
    throw new TypeError(
      'Unserializable value: a non-extractable access key has no JSON form. In a browser, keep the session in the default store.',
    )
  return resolved
}

export declare namespace accessKey {
  type Options = {
    /** The sign-in's own `account`. `false` requests no access key. */
    account?: boolean | undefined
    /**
     * Whether a backend signs the user in with the app's client authentication, and no page of the
     * user takes part. The default access key then applies to no sign-in. Defaults to `false`.
     */
    backend?: boolean | undefined
    /** Whether the sign-in carries a challenge. Defaults to `false`. */
    challenge?: boolean | undefined
  }
}

/** Reads the current user when a passkey prompt closes, without emptying an expired session. */
export async function cancellationUser(
  session: Pick<Plugin.Context['session'], 'get' | 'load'>,
) {
  // Join the first store read, not the expiry cleanup under another tab's lock.
  await session.load({ expired: 'keep' })
  const current = session.get()
  return current && Session.tempoId(current) ? current.user.id : null
}

/**
 * Returns whether a sign-in returns the user's Tempo Account: its own `account`, else `true` for a
 * sign-in that names an access key, else the instance's `account`.
 */
export function withAccount(
  context: Pick<Plugin.Context, 'config'>,
  options: withAccount.Options,
): boolean {
  if (options.account !== undefined) return options.account
  if (options.accessKey) return true
  return context.config.account !== false
}

export declare namespace withAccount {
  type Options = {
    /** The sign-in's own `accessKey`. */
    accessKey?: AccessKeyOption_external
    /** The sign-in's own `account`. */
    account?: boolean | undefined
  }
}

/**
 * The `accessKey` and `account` of a sign-in. An access key acts for a Tempo Account, so the type
 * refuses one beside `account: false`.
 */
export type AccountOption<accessKey> =
  | {
      accessKey?: accessKey
      /**
       * Whether the sign-in returns the user's Tempo Account. Defaults to `true` for a sign-in that
       * names an access key, else to the instance's `account`.
       */
      account?: true | undefined
    }
  | {
      accessKey?: false | undefined
      /**
       * Signs the user in without a Tempo Account and without an access key, in place of the
       * instance's `account`.
       */
      account: false
    }

/**
 * Commits a new guest session of the instance with `options.change`, and returns it. The guest
 * account's key pair loads from the store, or the call creates and saves one. The call sends no
 * request. A failure, or an abort of `options.signal` before the commit, rejects through the change.
 *
 * With `options.challenge`, a plugin's challenge, the guest key pair signs its message as the guest
 * account, as `signMessage` does. The call then settles the signature before the commit, and
 * returns the result as `auth`. A refused verification commits no session.
 */
export async function guest(
  context: Pick<Plugin.Context, 'config'>,
  options: guest.Options,
): Promise<guest.ReturnType> {
  const { challenge, change } = options
  try {
    // The guest module loads at the first guest session, so an instance without one bundles none of
    // its signing.
    const Guest = await import('../actions/guest.js')
    const session = await Guest.session(context.config)
    const auth = challenge
      ? await (async () => {
          const message = await challenge.message()
          const signature = await Guest.account(context.config, {
            session,
          }).signMessage({ message })
          return await challenge.settle({
            address: session.address,
            message,
            signature,
          })
        })()
      : undefined
    throwIfAborted(options.signal)
    await change.commit(session)
    return auth ? { ...session, auth } : session
  } catch (error) {
    return await change.fail(error)
  }
}

export declare namespace guest {
  type Options = {
    /**
     * A plugin's challenge, such as the `siwe` plugin's, which the guest key pair signs. Its
     * `message` returns the message to sign. Absent, the guest signs nothing.
     */
    challenge?:
      | {
          /** Returns the message to sign, such as one that the sign-in received already. */
          message: () => Promise<string>
          /** Verifies the signature, as the plugin's `settle` does. */
          settle: Plugin.Challenge['settle']
        }
      | undefined
    /** The sign-in's change, which the guest session commits. */
    change: Pick<InternalSession.Change, 'commit' | 'fail'>
    /** The sign-in's signal, whose abort before the commit rejects with its reason. */
    signal?: AbortSignal | undefined
  }

  /** The guest session, with the verification's result as `auth` for a challenge. */
  type ReturnType = Session.GuestSession & {
    /** The verify route's JSON object, such as `{ token }`. Absent without a challenge. */
    auth?: Plugin.Challenge.Result | undefined
  }
}

/**
 * Returns whether `error` is the refusal of a sign-in whose user selected "Continue as guest", the
 * reason `guest_selected`, on an instance with `guest`. The sign-in then starts the guest session.
 */
export function guestSelected(
  context: Pick<Plugin.Context, 'config'>,
  error: unknown,
): boolean {
  return (
    context.config.guest === true &&
    error instanceof RequestError &&
    error.reason === 'guest_selected'
  )
}

/**
 * Returns whether `error` is a refusal of `prompt=none` that only a Tempo ID page could pass, such as
 * `login_required` for a browser without a Tempo ID session.
 */
export function interactive(error: unknown): boolean {
  return (
    error instanceof RequestError &&
    [
      'account_selection_required',
      'consent_required',
      'interaction_required',
      'login_required',
    ].includes(error.code)
  )
}

/** Private property marking an interactive OIDC refusal of a `prompt=none` redirect. */
const silentRefusalKey = Symbol('tempo-id:silent-refusal')

/**
 * Private property marking the authorization of a `prompt=none` redirect, with whether a sign-out
 * followed it, or `undefined` when no read ran.
 */
const silentResultKey = Symbol('tempo-id:silent-result')

/** Marks `error` as an interactive refusal of a `prompt=none` redirect. */
export function markSilent(error: Error): void {
  if (Reflect.get(error, silentRefusalKey) === true) return
  Object.defineProperty(error, silentRefusalKey, { value: true })
}

/**
 * Marks `result` as the authorization of a `prompt=none` redirect, with whether a sign-out
 * followed it. `undefined` means that no read ran, so the reader of the result reads it.
 */
export function markSilentResult(
  result: object,
  options: { signedOut: boolean | undefined },
): void {
  Object.defineProperty(result, silentResultKey, {
    value: { signedOut: options.signedOut },
  })
}

/** Returns whether `error` is an interactive refusal of a `prompt=none` redirect. */
export function silentRefusal(error: unknown): boolean {
  return (
    error instanceof Error &&
    Reflect.get(error, silentRefusalKey) === true &&
    interactive(error)
  )
}

/**
 * Returns the mark of `result`, the authorization of a `prompt=none` redirect, with whether a
 * sign-out followed it, or `undefined` for an interactive redirect's.
 */
export function silentResult(
  result: unknown,
): { signedOut: boolean | undefined } | undefined {
  if (typeof result !== 'object' || result === null) return undefined
  return Reflect.get(result, silentResultKey) as
    | { signedOut: boolean | undefined }
    | undefined
}

/**
 * Throws the reason of `signal` once it aborted. React Native's `AbortSignal` has no reason, so an
 * abort without one throws an `AbortError`.
 */
function throwIfAborted(signal: AbortSignal | undefined) {
  if (!signal?.aborted) return
  throw signal.reason !== undefined
    ? signal.reason
    : Object.assign(new Error('The sign-in was aborted.'), {
        name: 'AbortError',
      })
}

/** Returns the session of a sign-in's result: its tokens, its user, its access key, and its account. */
export function toSession(
  result: Tokens & {
    accessKey?: Session.Session['accessKey']
    account?: TempoAccount.TempoAccount | undefined
    address?: Session.Session['address']
    challengeSignature?: Session.Session['challengeSignature']
    user: User
  },
): Session.Session {
  return Session.from<Session.Session>({
    accessToken: result.accessToken,
    ...(result.account ? { account: result.account } : {}),
    ...(result.address && result.challengeSignature
      ? {
          address: result.address,
          challengeSignature: result.challengeSignature,
        }
      : {}),
    expiresAt: result.expiresAt,
    ...(result.idToken !== undefined ? { idToken: result.idToken } : {}),
    ...(result.accessKey ? { accessKey: withLifetime(result.accessKey) } : {}),
    ...(result.receivedAt !== undefined
      ? { receivedAt: result.receivedAt }
      : {}),
    ...(result.refreshToken !== undefined
      ? { refreshToken: result.refreshToken }
      : {}),
    user: result.user,
  })
}

/**
 * Returns `accessKey` with the seconds from now to its expiry as `lifetime`, which a renewal requests
 * again. An access key whose request recorded its lifetime keeps it. An access key that never
 * expires has no lifetime.
 */
function withLifetime(accessKey: NonNullable<Session.Any['accessKey']>) {
  if (accessKey.lifetime !== undefined) return accessKey
  const { expiry: raw } = accessKey.keyAuthorization
  const expiry = raw != null ? Number(raw) : undefined
  if (!expiry) return accessKey
  return { ...accessKey, lifetime: expiry - Math.floor(Date.now() / 1000) }
}

/**
 * Returns the user's Tempo Account that `GET /v1/account` lists first for the app, on the
 * instance's chain: the account that the user selected, else the oldest. Returns `undefined` when
 * Tempo ID lists no such chain, the session belongs to another user than `userId`, or the user has
 * no account. It creates no account. A failed read throws `Accounts.RequestError` marked `signedIn`, since
 * it follows a sign-in.
 */
export async function account(
  config: Plugin.Context['config'],
  options: account.Options,
): Promise<TempoAccount.TempoAccount | undefined> {
  const listed = await (async () => {
    try {
      return await Api.json<{
        id: string
        tempo: readonly Api.TempoAccountResponse[]
      }>(
        await (config.fetch ?? fetch)(
          new URL(
            `/v1/account?${new URLSearchParams({ chain: String(config.chainId), client_id: config.clientId })}`,
            config.url,
          ),
          // A redirect would send the session cookie's request to another origin.
          { credentials: 'include', redirect: 'manual' },
        ),
      )
    } catch (error) {
      // Tempo ID reads a chain ID in `chain` as it reads a name. An unlisted chain has no accounts.
      if (unlisted(error, { field: 'chain' })) return undefined
      return Api.signedIn(error, {
        message:
          'The account read failed after the sign-in, with no response from Tempo ID. The user is signed in, so sign in again.',
      })
    }
  })()
  // A sign-in in another tab can change the session after this one.
  if (!listed || listed.id !== options.userId) return undefined
  const [first] = listed.tempo
  if (!first) return undefined
  const ApiAccount = await import('./ApiAccount.js')
  return ApiAccount.tempoAccount(first, { getFn: options.getFn })
}

export declare namespace account {
  type Options = {
    /** Runs the ceremony of a passkey owner in place of `navigator.credentials.get`. */
    getFn?: ApiAccount.tempoAccount.Options['getFn'] | undefined
    /** The ID of the user whom the sign-in signed in. */
    userId: string
  }
}

/** Returns whether Tempo ID refused the request's chain at `field` as one that it does not list. */
export function unlisted(error: unknown, options: { field: string }) {
  return (
    error instanceof RequestError &&
    error.reason === 'invalid_field' &&
    error.field === options.field
  )
}
