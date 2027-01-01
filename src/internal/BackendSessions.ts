/**
 * The sessions of a backend's users, in a `Store`: each redirect in progress, each session with its
 * tokens and access key, each session of a SIWE sign-in, and each challenge in progress. Concurrent
 * reads of one session share one refresh. `backend` and `DurableObject.sessions` run it.
 * @module
 */
import { Base64, Bytes } from 'ox'
import { KeyAuthorization } from 'ox/tempo'
import {
  type ActorRefFrom,
  assign,
  createActor,
  fromPromise,
  setup,
  type SnapshotFrom,
} from 'xstate'
import * as AccessKey from './AccessKey.js'
import * as RedirectActions from '../actions/redirect.js'
import * as Actions from './Actions.js'
import type * as Funding from './Funding.js'
import { type Config, PendingNotFoundError, RequestError } from '../Accounts.js'
import type * as Pending from './Pending.js'
import type { Permissions } from '../Permissions.js'
import type * as Session from '../Session.js'
import type { Store } from '../Store.js'
import * as TempoAccount from './TempoAccount.js'
import * as Api from './Api.js'
import * as Callback from './Callback.js'
import * as Clock from './Clock.js'
import * as InternalSession from './Session.js'
import * as Lock from './Lock.js'
import { authorizeUrl } from './Request.js'
import * as StoreValue from './StoreValue.js'
import * as Verifier from './Verifier.js'

/** A failed session read from the store, distinct from a fault in the app's signer. */
export class StoreReadError extends Error {
  override readonly name = 'BackendSessions.StoreReadError'

  constructor(cause: unknown) {
    super('The store could not read the session. Retry the request later.', {
      cause,
    })
  }
}

/**
 * A session of a backend's user from a Tempo ID sign-in, as `get` returns it. The `backend`
 * plugin's `complete`, `get`, and `session` return it as `backend.Session.TempoId`. The refresh
 * token stays in the store.
 */
export type BackendSession = Omit<
  Session.TempoIdSession,
  'idToken' | 'refreshToken'
> & {
  /**
   * The session ID, which the browser holds in the `__Host-tempo-id.sid` cookie. Keep it as secret
   * as a session.
   */
  id: string
  /** How the user signed in: through Tempo ID. */
  method: 'tempo-id'
  /**
   * The Tempo ID session that signed the user in, as the ID token's `sid`. A
   * [logout token](https://github.com/tempoxyz/id/blob/main/docs/authentication.md#back-channel-logout)
   * names it as `sessionId`. Absent when the ID token holds no `sid`, as for an app without a
   * back-channel logout URI.
   */
  sid?: string | undefined
}

/**
 * A session of a backend's user from a Sign-In with Ethereum message (EIP-4361), as `get` returns
 * it. The `siwe` plugin's `complete`, and the `backend` plugin's `get` and `session`, return it as
 * `backend.Session.Siwe`. It holds no tokens, so it never refreshes, and ends at `expiresAt`.
 */
export type SiweSession = {
  /** The account that signed the message, checksummed. */
  address: `0x${string}`
  /** The chain of the message, whose view of the account verified the signature. */
  chainId: number
  /** When the session ends, in milliseconds. */
  expiresAt: number
  /**
   * The session ID, which the browser holds in the `__Host-tempo-id.sid` cookie. Keep it as secret
   * as a session.
   */
  id: string
  /** When the account signed in, in milliseconds. */
  issuedAt: number
  /** The message that the account signed. */
  message: string
  /** How the user signed in: with a signed message. */
  method: 'siwe'
}

/** A challenge in progress, as `issue` stores it and `take` returns it. */
export type Challenge = {
  /** When the challenge expires, in milliseconds. */
  expiresAt: number
  /** The message to sign. */
  message: string
  /** The resources of an approval's message, as the app named them. Absent for a sign-in. */
  resources?: readonly string[] | undefined
  /** The statement of an approval's message, as the app named it. Absent for a sign-in. */
  statement?: string | undefined
}

/** Creates the in-flight operations of one store, client ID and transport origin.
 * Issuer settings for that same owner coordinate refresh, callback and sign-out here.
 */
export function operations() {
  // The `complete` call in progress for each session ID, so a second callback redeems no code, and
  // `end` awaits it before it deletes the session.
  const completing = new Map<string, Promise<BackendSession>>()
  // When each sealed sign-in's callback redeemed, by its `state`. The browser holds a sealed
  // sign-in, so no store entry spends it, and a second callback with the same cookie would send
  // its code again, which Tempo ID reads as reuse. An entry lasts as long as a sign-in can.
  const spent = new Map<string, number>()
  // The `end` call in progress for each session ID, which concurrent calls share, and for which no
  // refresh starts. `end` awaits a refresh that started before it, and revokes the token it stored.
  const ending = new Map<string, Promise<end.ReturnType>>()
  // The `sid` guard of each `end` in progress. A call with another guard reads the session again
  // once that call settles, since its own guard can decide otherwise.
  const endingSid = new Map<string, string | undefined>()
  // The logout token's issue of each `end` in progress. A call with another cutoff reads the
  // session again once that call settles, since its own cutoff can decide otherwise.
  const endingIssuedAt = new Map<string, number | undefined>()
  // The last end of the redirect sign-in of each session ID whose `end` in progress also ends it. A
  // callback in progress leaves its session to that `end`, which waits for it, so a failed revocation
  // rejects the `end`. A call that joins the `end` records its own end after the last one.
  const endingSignIn = new Map<string, SignInEnd>()
  // The session IDs whose `end` in progress sends no revocation, since a call with `revoke: false`
  // started or joined it. A call that joins after the revocation started cannot stop it.
  const unrevoked = new Set<string>()
  // The `sid` and issue of each logout token that met an `end` in progress without a guard or of
  // its `sid`, for each session ID. That end sends no revocation if the session it reads names one
  // of them, with tokens that Tempo ID issued no later than that token.
  const unrevokedSids = new Map<
    string,
    readonly { issuedAt?: number | undefined; sid: string }[]
  >()
  // The last save in progress for each session ID. Each save of an ID waits for the one before it,
  // and `end` and `get` wait for the last.
  const saving = new Map<string, Promise<unknown>>()
  // One refresh for each session ID, which concurrent reads of that session await.
  const refreshes = new Map<string, Promise<Stored | undefined>>()
  // Refresh tokens sent without a known outcome. Tempo ID may have rotated each, so a later refresh
  // can be a reuse, which revokes every refresh token of the app for the user.
  const unknown = new Set<string>()
  // Refresh tokens that `end` revoked but whose session the store kept, as during an outage. A retry
  // of `end` or a refresh sends none of them again, and a later deletion releases each.
  const revoked = new Set<string>()
  // The `take` call in progress for each challenge's key, so a concurrent `take` finds it spent, or
  // fails with it.
  const taking = new Map<string, Promise<Challenge | undefined>>()
  // The last write in progress to the index of each `sid`: a `link`, `close`, or `unlink`. Each
  // rewrites the index, so each waits for the one before it. The store's `lock` also orders the
  // writes of other instances on `store`.
  const indexing = new Map<string, Promise<unknown>>()
  // The DPoP nonce that each API's last refusal named, by origin, so the proofs of later calls hold
  // it. A Durable Object keeps it between the instances that a Worker creates in each request.
  const nonces = new Map<string, string>()

  return {
    completing,
    ending,
    endingIssuedAt,
    endingSid,
    endingSignIn,
    indexing,
    nonces,
    refreshes,
    revoked,
    saving,
    spent,
    taking,
    unknown,
    unrevoked,
    unrevokedSids,
  }
}

/**
 * Creates the sessions of one backend. Concurrent `get` calls of one session share one refresh. The
 * instances of a session must share `operations` when a Durable Object serves several issuer settings. Several processes or
 * replicas that share `store` need session affinity, so each session reaches one process, since
 * `end` orders itself only against the refreshes of its own instance. If `store` has `lock`, as
 * `Store.file`, `Store.memory`, and `Store.redis` do, the instances on `store` refresh a session one
 * at a time, so they send one refresh. With `shared`, a waiting instance on a non-private store
 * returns the refreshed session without the lock. An `end` and a callback that it overtook also revoke
 * and delete a session in turn through `lock`, so they send one revocation. Writes to the index of a `sid` wait for each other. If it has `update`, as `Store.postgres` does, each write
 * lands only over the index it read, so no session drops out either. A refresh then writes its
 * tokens only over the session it read, so an `end` of another process keeps the session ended.
 * Without either, instances that share `store` can lose a `link` that runs at the same time as another write to the same index, so
 * `end` writes no index there, and the ended session's entry stays until a logout token drops it.
 *
 * @example
 * ```ts
 * const sessions = BackendSessions.create(accounts.config, { store })
 * ```
 */
export function create(
  auth: Config,
  options: create.Options,
): create.ReturnType {
  const { indexes = true, shared = false, store } = options
  // The app and the Tempo ID deployment of this instance. Each Tempo ID session that it stores
  // records both, and each SIWE session records the app, so another owner on the store reads none.
  const owner: Owner = {
    clientId: auth.clientId,
    issuer: Verifier.issuerOf(auth),
  }

  const {
    completing,
    ending,
    endingIssuedAt,
    endingSid,
    endingSignIn,
    indexing,
    nonces,
    refreshes,
    revoked,
    saving,
    spent,
    taking,
    unknown,
    unrevoked,
    unrevokedSids,
  } = options.operations ?? operations()

  /** Runs `fn` on the index of `sid` after the call before it, and returns its result. */
  function queue<result>(sid: string, fn: () => Promise<result>) {
    const previous = indexing.get(sid)
    const updated = (async () => {
      await previous?.catch(() => undefined)
      // `update` orders writes across processes alone, and a store may build it on its own
      // `lock`, which does not reenter. So `lock` holds the index only for a store without `update`.
      return store.lock && !store.update ? store.lock(indexKey(sid), fn) : fn()
    })().finally(() => {
      if (indexing.get(sid) === updated) indexing.delete(sid)
    })
    indexing.set(sid, updated)
    return updated
  }

  /** Returns the `stored` index, without its entries that expired by `now`. */
  function parseIndex(value: unknown, now: number): Index {
    const stored = (value as Index | null | undefined) ?? { entries: [] }
    // A kept session holds the index past its close, so the close ends at `closedUntil`.
    const { closed, closedAt, closedUntil, ...read } = stored
    const open = closedUntil !== undefined && closedUntil <= now
    return {
      ...read,
      ...(open
        ? {}
        : {
            ...(closed === undefined ? {} : { closed }),
            ...(closedAt === undefined ? {} : { closedAt }),
            ...(closedUntil === undefined ? {} : { closedUntil }),
          }),
      entries: read.entries.filter(
        (entry) => entry.expiresAt === undefined || entry.expiresAt > now,
      ),
    }
  }

  /** Runs `write` on the index of `sid` after the call before it, and returns its result. */
  function updateIndex<result>(
    sid: string,
    write: (index: Index) => { index: Index; result: result },
  ): Promise<result> {
    return queue(sid, () => rewriteIndex(sid, write))
  }

  /**
   * Drops the ended session `id` from the index of `sid`, so the index holds only live sessions,
   * also of a session without an expiry, while the entry still holds `tag`, the tag of the `link`
   * that `end` read before the deletion. A session that another instance saved and linked under
   * the ID after the deletion wrote another tag, or none on an earlier release, so its entry stays.
   * The session is gone, so a failure resolves too: the entry stays until a logout token of the
   * `sid` finds no session under it and drops it.
   */
  async function unindex(options: { id: string; sid: string; tag: string }) {
    const { id, sid, tag } = options
    await updateIndex(sid, (index) => ({
      index: {
        ...index,
        entries: index.entries.filter(
          (entry) => entry.id !== id || entry.tag !== tag,
        ),
      },
      result: undefined,
    })).catch(() => undefined)
  }

  /**
   * Ends the redirect sign-in in progress under `id`. It deletes the sign-in, so a later callback
   * redeems no code, and records when the ID ended, so a callback that another process redeems keeps
   * no session. The record also ends a sealed sign-in, which only the browser holds. A sign-in
   * that started after the end stays. Resolves once the clock passed the end, so a sign-in that starts
   * after it compares as later. Returns the error of a failed store call, so the caller still ends the
   * session.
   */
  async function endSignIn(
    id: string,
    options: { endedAt: number; revoke: boolean },
  ) {
    const { endedAt } = options
    // A delayed write of an earlier end keeps the latest end.
    const record = (value: unknown) => {
      const stored = value as StoredEnd | null | undefined
      const latest = Math.max(stored?.endedAt ?? 0, endedAt)
      const unrevokedAt = options.revoke
        ? stored?.unrevokedAt
        : Math.max(stored?.unrevokedAt ?? 0, endedAt)
      const next: StoredEnd = {
        endedAt: latest,
        ...(unrevokedAt === undefined ? {} : { unrevokedAt }),
      }
      return {
        expiresAt: latest + endedLifetime,
        result: undefined,
        value: next,
      }
    }
    try {
      await Promise.all([
        // The deletion can land late, after another sign-in started under the ID.
        rewrite(pendingKey(id), (value) => {
          const stored = value as StoredPending | null | undefined
          const later =
            stored && stored.createdAt > endedAt ? stored : undefined
          return {
            expiresAt:
              later && later.createdAt + (later.lifetime ?? pendingLifetime),
            result: undefined,
            value: later,
          }
        }),
        // Workers KV, which has no `update`, refuses a second write of a key within a second, such as
        // of a sign-out that the browser sends twice, so a refused write goes once more after it.
        rewrite(endedKey(id), record).catch(async (error: unknown) => {
          if (store.update) throw error
          await new Promise((resolve) => setTimeout(resolve, writeInterval))
          return rewrite(endedKey(id), record)
        }),
      ])
      while (Date.now() === endedAt)
        await new Promise((resolve) => setTimeout(resolve, 1))
      return undefined
    } catch (error) {
      return { error }
    }
  }

  /**
   * Runs `fn`, which reads the session `id`, revokes its refresh token, and deletes it, in turn with
   * the calls of other processes, if the store has `lock`. So only the call that finds the session
   * revokes its refresh token, since a second revocation revokes every refresh token of the app for
   * the user. Without `lock`, two processes that read the session at once each revoke the token.
   */
  function exclusively<result>(id: string, fn: () => Promise<result>) {
    return store.lock ? store.lock(endKey(id), fn) : fn()
  }

  /**
   * Writes the value that `plan` returns for the value at `key`, or deletes the entry for
   * `undefined`, and returns the result of `plan`. With `update`, the write lands only over the value
   * that `plan` read, so a write of another process between the two makes it read again. Without it,
   * the same value takes no write.
   */
  async function rewrite<result>(
    key: string,
    plan: (value: unknown) => {
      expiresAt?: number | undefined
      result: result
      value: unknown
    },
  ): Promise<result> {
    if (store.update) return store.update(key, plan)
    const stored = await store.getItem(key)
    const { expiresAt, result, value } = plan(stored)
    if (value === stored) return result
    if (value === undefined) await store.removeItem(key)
    else
      await store.setItem(
        key,
        value,
        expiresAt === undefined ? {} : { expiresAt },
      )
    return result
  }

  /** Runs `write` on the index of `sid`, and returns its result. The caller holds the queue of `sid`. */
  async function rewriteIndex<result>(
    sid: string,
    write: (index: Index) => { index: Index; result: result },
  ): Promise<result> {
    return rewrite(indexKey(sid), (value) => {
      const now = Date.now()
      const next = write(parseIndex(value, now))
      const { closed, closedUntil, entries } = next.index
      if (!closed && entries.length === 0)
        return { expiresAt: undefined, result: next.result, value: undefined }
      // The index lasts as long as its longest session, and has no expiry beside a session
      // without one. A closed index outlasts a sign-in in progress, whose `link` then finds it
      // closed.
      const lasting = entries.some((entry) => entry.expiresAt === undefined)
      const expiresAt = Math.max(
        ...entries.map((entry) => entry.expiresAt ?? 0),
        closed ? (closedUntil ?? now + pendingLifetime * 2) : 0,
      )
      return {
        ...(lasting ? {} : { expiresAt }),
        result: next.result,
        value: next.index,
      }
    })
  }

  /**
   * Reads the stored session of `id`, as {@link entry} does, if this instance owns it. A session of
   * another app or Tempo ID deployment on the store reads as absent, so its refresh token is never
   * sent with this instance's configuration.
   */
  async function read(id: string): Promise<Stored | undefined> {
    const stored = await entry(id)
    return stored && owns(owner, stored) ? stored : undefined
  }

  /**
   * Reads the stored session of `id`, of any owner, as {@link parse} returns it.
   */
  async function entry(id: string): Promise<Stored | undefined> {
    const value = await (async () => {
      try {
        return await store.getItem(sessionKey(id))
      } catch (error) {
        // A retry cannot repair invalid JSON. Let the host handle the corrupt entry.
        if (error instanceof StoreValue.InvalidValueError) throw error
        throw new StoreReadError(error)
      }
    })()
    return parse(id, value)
  }

  /**
   * Returns the session that `value`, the store's entry of the session `id`, holds, of any owner. A
   * session that an earlier release stored names `accessKey` as `key`, and `accessKeys` as `keys`.
   * Under a value that is no session ID, only a session counts, which an earlier release stored
   * under a custom ID. Any other entry reads as absent, such as the session of an instance that
   * shares the store. A SIWE sign-in in progress reads as absent too.
   */
  function parse(id: string, value: unknown): Stored | undefined {
    if (!sessionIdPattern.test(id) && !holdsSession(value)) return undefined
    if (signingIn(value)) return undefined

    const stored = value as
      | (Stored & {
          key?: StoredTempoId['accessKey']
          keys?: StoredTempoId['accessKeys']
        })
      | undefined
    if (!stored || stored.method === 'siwe') return stored

    const { key: earlier, keys: earlier_keys, ...rest } = stored
    const accessKey = rest.accessKey ?? earlier
    const accessKeys = rest.accessKeys ?? earlier_keys
    return {
      ...rest,
      ...(accessKey ? { accessKey } : {}),
      ...(accessKeys ? { accessKeys } : {}),
    }
  }

  /**
   * Refreshes the session under the store's `lock`, so instances on the store, such as processes on
   * one `Store.file`, send one refresh: the later reads the tokens of the first, and sends none. If
   * the lock rejects before the refresh, such as a folder that refuses the lock file, the refresh
   * runs without it. On a shared store, a call that waits for the lock also reads the session, as
   * {@link machines.wait} describes. It leaves the wait once another instance refreshed the session,
   * so the waiting calls return together, and take no lock in turn. An expired lease cannot prove
   * that a refresh token remains unused. A later request could resend it outside the replay window,
   * so the lock in memory has no lease. In workerd, the request of a hold can disappear, so a call
   * waits at most {@link lockTimeout}, and then rejects without a refresh. The session stays for the
   * next request.
   */
  async function exclusive(id: string, refused?: string) {
    // Without the lock, another process that shares the store can refresh the session meanwhile.
    const alone = !shared
    if (!store.lock) return refresh(id, { alone, refused })
    // The store takes a signal, which the machine aborts.
    const waiting = new AbortController()
    const timeout = Lock.workerd()
      ? AbortSignal.timeout(lockTimeout)
      : undefined
    // The last read of the wait. The machine drops its result once the call holds the lock.
    let reading: Promise<Stored | undefined> | undefined
    const wait = createActor(
      machines.wait.provide({
        actions: { leave: () => waiting.abort() },
        actors: {
          read: fromPromise(() => {
            reading = (async () => {
              const stored = await read(id)
              if (!stored || !usable(stored)) return undefined
              if (stored.method !== 'siwe' && stored.accessToken === refused)
                return undefined
              return stored
            })()
            return reading
          }),
        },
      }),
      // Private stores such as Store.file can decode the entire file for each read. Wait for the lock instead.
      { clock: Clock.unref, input: { shared: shared && !store.private } },
    ).start()
    try {
      // The call returns once the store's wait settles. An attempt in flight at the abort can still
      // take the lock, and a Worker that already answered its request would never release it.
      return await store.lock(
        refreshKey(id),
        () => {
          wait.send({ type: 'hold.start' })
          return refresh(id, { alone: true, refused })
        },
        {
          signal: timeout
            ? AbortSignal.any([waiting.signal, timeout])
            : waiting.signal,
        },
      )
    } catch (error) {
      const snapshot = wait.getSnapshot()
      if (snapshot.matches('held')) throw error
      if (snapshot.context.session) return snapshot.context.session
      // The holder can still send the refresh token, so this call sends none. The status keeps the
      // session, and marks a failure that can pass at the next request.
      if (timeout?.aborted)
        throw new RequestError({
          cause: error,
          code: 'temporarily_unavailable',
          message:
            'Session unavailable: another request did not finish its refresh. Send the request again.',
          status: 408,
        })
      // The refresh needs no more reads of the wait.
      wait.stop()
      return await refresh(id, { alone, refused })
    } finally {
      wait.stop()
      // The request can close its client once the call returns, so no read outlasts it. The read ran
      // beside the refresh, so it settled long before in most calls.
      await reading?.catch(() => undefined)
    }
  }

  /**
   * Replaces or deletes a matching session. With `update`, the check and the write form one step.
   * A replacement by another instance returns as it is, without a write that could change its expiry.
   */
  async function replace(
    id: string,
    options: {
      matches: (current: Stored | undefined) => boolean
      next?: Stored | undefined
    },
  ) {
    const { matches, next } = options
    if (!next && store.removeItemIf) {
      const owned = (value: unknown) => {
        const stored = parse(id, value)
        return stored && owns(owner, stored) ? stored : undefined
      }
      return owned(
        await store.removeItemIf(sessionKey(id), (value) =>
          matches(owned(value)),
        ),
      )
    }
    const update = store.update?.bind(store)
    if (update) {
      const replaced = Symbol('replaced')
      // A custom store's `update` can run `fn` and throw before it returns a promise, so the
      // call runs in one, and the `catch` below also receives that throw.
      return await Promise.resolve()
        .then(() =>
          update(sessionKey(id), (value) => {
            const parsed = parse(id, value)
            // A session of another owner reads as absent, as `read` reads it.
            const current = parsed && owns(owner, parsed) ? parsed : undefined
            if (!matches(current)) throw { current, tag: replaced }
            return {
              ...(next ? lifetime(next) : {}),
              result: next,
              value: next,
            }
          }),
        )
        .catch((error: unknown) => {
          if ((error as { tag?: unknown } | null)?.tag !== replaced) throw error
          return (error as { current: Stored | undefined }).current
        })
    }
    const current = await read(id)
    if (!matches(current)) return current
    if (next) await store.setItem(sessionKey(id), next, lifetime(next))
    else await store.removeItem(sessionKey(id))
    return next
  }

  /**
   * Ends the session `id` that a read found ended and unable to refresh, without the refresh lock.
   * It reads the session again first, so a session that a save or a callback wrote after that read
   * stays, and one of them that can refresh refreshes under the lock.
   */
  async function expire(id: string) {
    for (let attempt = 0; attempt < expiryAttempts; attempt++) {
      const stored = await replace(id, {
        matches: (current) => {
          if (!current || renewable(current)) return false
          return !serves(current)
        },
      })
      if (!stored || usable(stored)) return stored
      if (renewable(stored)) return exclusive(id)
      // The replacement expired after the comparison. Compare again rather than remove it by ID.
    }
    throw new Error('Session expiry could not confirm the stored session.')
  }

  /**
   * Sends the refresh token of the session `id`, and again after a send without an answer, within the
   * 30 seconds in which Tempo ID replays the tokens of a rotation. Returns no `tokens` for a refused
   * refresh token, and `current` once the store holds another session, or none, before a resend.
   * Returns `unsent`, the error of an attempt that sent no request, such as a failed client assertion,
   * when no earlier send went unanswered.
   * Throws the error of the unanswered send when no resend is answered. Unless the refresh runs
   * `alone`, another process can have started the window earlier, so an unanswered send is final.
   */
  async function exchange(options: {
    alone: boolean
    id: string
    readAt: number
    refreshToken: string
    stored: StoredTempoId
  }) {
    const { alone, id, readAt, refreshToken } = options
    // The start of the first fetch, which can start the replay window. A change of the system's time
    // never moves it. A send that ended without a recorded outcome, such as at a reset of a Durable
    // Object, started the window earlier, while that window is open.
    let sentAt = (() => {
      const { refreshSentAt } = options.stored
      if (refreshSentAt === undefined) return undefined
      const age = Math.max(Date.now() - refreshSentAt, 0)
      return age > InternalSession.replayWindow
        ? undefined
        : performance.now() - age
    })()
    let interrupted = sentAt !== undefined
    let refusal: RequestError | undefined
    let unanswered: RequestError | undefined
    // Whether this refresh wrote the time of its first send, which stays only without an outcome.
    let recorded = false
    const changed = Symbol('changed')
    const expired = (at: number) =>
      sentAt !== undefined && at - sentAt > InternalSession.replayWindow

    /**
     * Drops the time of the first send once Tempo ID answered it without a rotation, or no request
     * went out, so the next refresh reads no interrupted send. A failed write changes nothing else.
     */
    async function settled() {
      if (!recorded || unanswered) return
      const { refreshSentAt: _, ...next } = options.stored
      await replace(id, {
        matches: (current) => refreshTokenOf(current) === refreshToken,
        next,
      }).catch(() => undefined)
    }

    for (const delay of resendDelays) {
      let dispatchedAt: number | undefined
      const result = await Api.refresh(auth, {
        // Another process can end or replace the session before a resend, which revokes the token.
        // The read follows the client assertion, so a slow signer hides no such change. A failed
        // read shows none, so the resend goes. The first send of a store that no other process shares
        // records its time first, so a refresh after a restart finds a send without an outcome. A
        // shared store takes no such write, since a refusal there goes again anyway. It reads the
        // store again only if the refresh stalled since its read, such as in a slow signer or a
        // paused process, since the lease of its lock can then end, and another process can rotate
        // the token.
        async prepare() {
          if (
            sentAt === undefined &&
            shared &&
            performance.now() - readAt <= InternalSession.replayWindow
          )
            return
          const records = sentAt === undefined && !shared
          if (records) recorded = true
          const stored = await (
            records
              ? replace(id, {
                  matches: (current) =>
                    refreshTokenOf(current) === refreshToken,
                  next: { ...options.stored, refreshSentAt: Date.now() },
                })
              : read(id)
          ).then(
            (current) => ({ current }),
            () => undefined,
          )
          if (stored && refreshTokenOf(stored.current) !== refreshToken)
            throw { current: stored.current, tag: changed }
        },
        refreshToken,
        sent() {
          // A slow client assertion or read of a resend can pass the window, so the check runs at
          // the fetch.
          const now = performance.now()
          if (expired(now)) {
            const failure = unanswered ?? refusal
            if (failure) throw failure
            // The window of the interrupted send closed before this refresh sent anything, so the
            // token goes once, as without a record of that send.
            interrupted = false
            sentAt = undefined
          }
          sentAt ??= now
          dispatchedAt = now
          // Every send waits until one deadline after the first fetch, so a stalled send settles.
          return sentAt + Api.refreshTimeout - now
        },
      }).then(
        (tokens) => ({ tokens }),
        (error: unknown) => ({ error }),
      )
      if ('tokens' in result) {
        const { tokens } = result
        // A resend can return the tokens of an earlier send, so their lifetime counts from the first.
        const waited = (dispatchedAt ?? 0) - (sentAt ?? 0)
        return { tokens: { ...tokens, expiresAt: tokens.expiresAt - waited } }
      }

      const { error } = result
      if ((error as { tag?: unknown } | null)?.tag === changed) {
        unknown.delete(refreshToken)
        return { current: (error as { current: Stored | undefined }).current }
      }
      // The window of a refused token passed before its resend, so the refusal is final.
      if (error === refusal) return { tokens: undefined }
      // An attempt that sent no request, such as one whose client assertion failed, goes once. A
      // refusal before it rotated nothing, so only an unanswered send leaves the outcome unknown.
      if (dispatchedAt === undefined && !unanswered) {
        await settled()
        return { unsent: error }
      }
      if (dispatchedAt === undefined || !(error instanceof RequestError))
        throw unanswered ?? error
      // A server error carries no answer, also with `invalid_grant`.
      const refuses = keeps(error) && error.code === 'invalid_grant'
      if (!keeps(error)) unanswered = error
      // Tempo ID refuses the token while its rotation runs: one of an unanswered send, one of an
      // interrupted send, or one of another process that shares the store. Without any, a refusal is
      // final.
      const resend = refuses
        ? !!unanswered || interrupted || (shared && !refusal)
        : alone && !!unanswered && transient(error)
      if (refuses) refusal = error
      if (
        !resend ||
        delay === undefined ||
        expired(performance.now() + delay)
      ) {
        if (refuses) return { tokens: undefined }
        await settled()
        throw unanswered ?? error
      }
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
    throw new Error('Unreachable.')
  }

  /**
   * Refreshes the session's access token unless it is still valid. It reads the session again, since
   * a read before this refresh started can hold a refresh token that an earlier refresh rotated. A
   * session that still holds `refused`, an access token that an API refused, refreshes while fresh.
   */
  async function refresh(
    id: string,
    options: {
      alone: boolean
      attempt?: number | undefined
      refused?: string | undefined
    },
  ): Promise<Stored | undefined> {
    const { alone, attempt = 1, refused } = options
    // Replicas may disagree on every read. Release the refresh lock rather than retry forever.
    function replacement(current: Stored | undefined) {
      if (!current || usable(current)) return current
      if (attempt >= expiryAttempts)
        throw new Error('Session expiry could not confirm the stored session.')
      return refresh(id, { alone, attempt: attempt + 1, refused })
    }

    const readAt = performance.now()
    const stored = await read(id)
    if (!stored) return stored
    // A SIWE session holds no tokens, so it ends at its expiry.
    if (stored.method === 'siwe') {
      if (stored.expiresAt > Date.now()) return stored
      const current = await replace(id, {
        matches: (value) => value?.method === 'siwe' && !serves(value),
      })
      return replacement(current)
    }
    if (stored.accessKey && AccessKey.expired(stored.accessKey)) {
      // The session can no longer act, so it ends without a refresh. The deletion comes first, so no
      // later read sends the refresh token again, and the revocation replaces the refresh's request.
      // A failed revocation leaves a token that nothing holds, which rejects nothing. A token that
      // `end` revoked or a refresh may have rotated is never sent, since a second send is a reuse.
      const { refreshToken } = stored
      const current = await replace(id, {
        matches: (value) =>
          !!value &&
          value.method !== 'siwe' &&
          value.refreshToken === refreshToken &&
          !!value.accessKey &&
          AccessKey.expired(value.accessKey),
      })
      if (current) return replacement(current)
      if (!refreshToken) return undefined
      const sent = unknown.has(refreshToken) || revoked.has(refreshToken)
      revoked.delete(refreshToken)
      if (!sent) {
        const revoking = Api.revoke(auth, { refreshToken }).catch(
          () => undefined,
        )
        // The store holds no session any more, so with `defer`, neither the read nor the refresh lock
        // waits for the answer. Without it, a runtime that stops at the response, such as a Worker,
        // would cancel the revocation, so the read waits.
        const defer = auth.keySet?.defer
        if (!defer) {
          await revoking
          return undefined
        }
        // An app's `defer` can throw, such as outside a request, and the revocation still runs.
        try {
          defer(revoking)
        } catch {}
      }
      return undefined
    }
    const rejected = stored.accessToken === refused && !stored.renewed
    if (fresh(stored) && !rejected) return stored
    const { refreshToken } = stored
    // Without a refresh token, the session lasts until its access token expires.
    if (!refreshToken && stored.expiresAt > Date.now()) return stored
    if (
      !refreshToken ||
      unknown.has(refreshToken) ||
      revoked.has(refreshToken)
    ) {
      const current = await replace(id, {
        matches: (value) =>
          !!value &&
          value.method !== 'siwe' &&
          value.refreshToken === refreshToken &&
          (refreshToken
            ? !fresh(value) || value.accessToken === refused
            : !serves(value)),
      })
      if (current) return replacement(current)
      if (refreshToken) revoked.delete(refreshToken)
      return undefined
    }

    /**
     * Writes the refresh's result, or deletes the session when `next` is absent, only while the store
     * still holds the refresh token that the refresh read. Otherwise a save, another sign-in, or an
     * `end` replaced or deleted the session, which stays so. With `update`, the check and the write
     * are one step, so an `end` of another process between them keeps the session ended.
     */
    async function settle(next: Stored | undefined) {
      return replace(id, {
        matches: (current) => refreshTokenOf(current) === refreshToken,
        next,
      })
    }

    // Tokens that another DPoP key binds, such as a key that the backend created at an earlier start,
    // never refresh with this instance, so the refresh sends no request. The session stays, as for
    // any other refusal before a rotation.
    Api.checkBound(auth, { accessToken: stored.accessToken })

    unknown.add(refreshToken)
    const outcome = await (async () => {
      try {
        return await exchange({ alone, id, readAt, refreshToken, stored })
      } catch (error) {
        // Any other refusal returns before a rotation, so the session stays for the next request.
        if (error instanceof RequestError && keeps(error)) {
          unknown.delete(refreshToken)
          throw error
        }
        // Tempo ID answered no send, and may have rotated the token. A send after its replay window
        // is a reuse, so the session ends. A session that replaced it during the refresh, such as
        // another process's refresh on a shared store, stays, and the read returns it.
        const current = await settle(undefined)
        unknown.delete(refreshToken)
        if (current) return { current }
        throw error
      }
    })()
    // A failed client assertion or DPoP proof sends no request, so the session stays for the next
    // request. Another process can have replaced it meanwhile, and the read returns that.
    if ('unsent' in outcome) {
      const { unsent } = outcome
      unknown.delete(refreshToken)
      const current = await read(id).catch(() => stored)
      if (refreshTokenOf(current) !== refreshToken) return replacement(current)
      // A `RequestError` of the app's signer reads as an answer of Tempo ID, which can end the
      // session, so it becomes the cause of a plain error. A request timeout or a rate limit keeps
      // the session as such an answer too, so callers receive it as it is.
      if (
        !(unsent instanceof RequestError) ||
        (keeps(unsent) && transient(unsent))
      )
        throw unsent
      throw new Error(unsent.message, { cause: unsent })
    }
    // The session that replaced this one can need a refresh of its own.
    if ('current' in outcome) return replacement(outcome.current)
    const { tokens } = outcome
    // A refused refresh token is revoked or expired, so the session ends.
    if (!tokens) {
      // If the deletion fails, `unknown` keeps the token unsent, and the next read deletes the session.
      const current = await settle(undefined)
      unknown.delete(refreshToken)
      return current
    }

    const { idToken: _, ...rest } = tokens
    const { refreshSentAt: __, renewed: ___, ...base } = stored
    // If the write fails, store still holds the rotated token, which `unknown` keeps unsent.
    // A session of an earlier release records its owner from here on. The ID token names the user's
    // role in the organization now, which only the user keeps.
    const next = await settle({
      ...base,
      ...rest,
      owner,
      user: Api.refreshed(base.user, tokens),
      ...(rejected ? { renewed: true } : {}),
    })
    unknown.delete(refreshToken)
    return next
  }

  async function get(options: get.Options): Promise<get.ReturnType> {
    const { id } = options
    // A save in progress replaces the session, so the read waits for it.
    await saving.get(id)?.catch(() => undefined)
    // An end with a `sid` guard can keep the session, so the read waits for it and reads again,
    // also for one that starts during the read.
    const guarded = () => endingSid.get(id) !== undefined && ending.get(id)
    const before = guarded()
    if (before) {
      await before.catch(() => undefined)
      return get(options)
    }
    const inProgress = refreshes.get(id)
    const stored = inProgress ? await inProgress : await read(id)
    const after = guarded()
    if (after) {
      await after.catch(() => undefined)
      return get(options)
    }
    if (!stored || ending.has(id)) return undefined
    // An API refused the access token that the session still holds, such as after Tempo ID ended the
    // user's session, so the read refreshes it, also while it is fresh.
    const refused =
      stored.method !== 'siwe' &&
      stored.accessToken === options.refused &&
      !stored.renewed
    if (!refused && usable(stored)) return view(stored, id)
    // A session without a refresh token never refreshes, so it takes no refresh lock: it serves
    // until its access token expires, as `refresh` serves it, and otherwise `expire` ends it.
    if (!renewable(stored) && serves(stored)) return view(stored, id)

    // The map entry is set before the refresh's first await, so every later read shares it, and a
    // save or a callback that starts later waits for it.
    // The first read can lag the replica that holds the refused token. Check each later read too.
    const refreshing =
      refreshes.get(id) ??
      (renewable(stored) ? exclusive(id, options.refused) : expire(id)).finally(
        () => refreshes.delete(id),
      )
    refreshes.set(id, refreshing)
    const next = await refreshing
    return next && view(next, id)
  }

  const sessions: create.ReturnType = {
    close(options) {
      const { sid } = options
      // A `link` of another process rewrites the index, so the close writes a key of its own, which
      // outlasts a sign-in in progress. It reads the index after that write, and `link` reads the
      // key after its own write, so one of them always finds the other. The index is closed too,
      // since a process of an earlier release reads only the index.
      // A second key and the index hold when Tempo ID issued the logout token, so a later sign-in
      // of the `sid`, such as after the app's disconnection, which keeps the Tempo ID session,
      // stays. The logout key stays `true`, which a process of an earlier release reads.
      const { issuedAt } = options
      return queue(sid, async () => {
        const expiresAt = Date.now() + pendingLifetime * 2
        // A delayed delivery of an earlier token keeps the latest issue, as the index does. A close
        // without `issuedAt` removes it, so every session of the `sid` ends.
        const latest = (stored: unknown) => {
          if (issuedAt === undefined) return undefined
          return typeof stored === 'number'
            ? Math.max(stored, issuedAt)
            : issuedAt
        }
        // The cutoff lands before the marker, so a `link` of another process that reads the marker
        // reads its cutoff too, and keeps a sign-in that Tempo ID issued after the token. The queue
        // holds no `lock` for a store with `update`, so `update` keeps a close of another process
        // from lowering the cutoff.
        if (store.update)
          await store.update(logoutIssuedAtKey(sid), (stored) => ({
            expiresAt,
            result: undefined,
            value: latest(stored),
          }))
        else {
          const value = latest(await store.getItem(logoutIssuedAtKey(sid)))
          await (value === undefined
            ? store.removeItem(logoutIssuedAtKey(sid))
            : store.setItem(logoutIssuedAtKey(sid), value, { expiresAt }))
        }
        await store.setItem(logoutKey(sid), true, { expiresAt })
        return rewriteIndex(sid, (index) => {
          // A close without `issuedAt`, also of an earlier release, ends every session of the `sid`.
          const closedAt =
            issuedAt === undefined || (index.closed && !index.closedAt)
              ? undefined
              : Math.max(index.closedAt ?? 0, issuedAt)
          return {
            index: {
              closed: true,
              ...(closedAt === undefined ? {} : { closedAt }),
              closedUntil: expiresAt,
              entries: index.entries,
            },
            // Every entry returns, also one issued after the token, since saves of one ID can store
            // an earlier session than the entry's latest issue. `end` reads the stored session's own
            // issue, and keeps one that Tempo ID issued after the token.
            result: index.entries.map(({ expiresAt, id, issuedAt }) => ({
              ...(expiresAt === undefined ? {} : { expiresAt }),
              id,
              ...(issuedAt === undefined ? {} : { issuedAt }),
            })),
          }
        })
      })
    },
    complete(options) {
      const { id, url } = options
      // Validate the callback URL before any store read, so a malformed URL, such as a request's
      // path, always surfaces as `invalid_request` on `url`.
      let parsed: URL
      try {
        parsed = Callback.url(url)
      } catch (error) {
        return Promise.reject(error)
      }
      // No redirect starts under a value that is no session ID, so its callback stores no session.
      if (!sessionIdPattern.test(id))
        return Promise.reject(new PendingNotFoundError())
      // A sign-out in progress deletes the session, so a callback during it stores none.
      if (ending.has(id)) return Promise.reject(new PendingNotFoundError())

      // A stale callback must not reject a valid callback that arrives while its state is checked.
      const previous = completing.get(id)
      // A save of the ID that started earlier writes first, and the callback's session replaces it.
      // The save's promise is taken before the first await, as `save` takes this one.
      const saved = saving.get(id)
      const completed = (async () => {
        await previous?.catch(() => undefined)
        // A sealed sign-in holds its state in the browser's cookie, so the store holds none to take.
        if (options.pending) {
          check(options.pending)
          const now = Date.now()
          for (const [state, at] of spent)
            if (at + pendingLifetime + fundingLifetime <= now)
              spent.delete(state)
          if (spent.has(options.pending.state)) throw new PendingNotFoundError()
          spent.set(options.pending.state, now)
          // The store keeps the record for other instances, such as replicas or a restarted
          // Durable Object. Its lock spans the processes that share it, so of callbacks that
          // arrive at once, only one passes. A store without a lock orders only this instance.
          const key = spentKey(options.pending.state)
          // A write can commit before it rejects, so once it starts, a failure may have spent the
          // state, and a retry could only find it spent.
          let writing = false
          const record = async (check?: () => Promise<void>) => {
            if (await store.getItem(key)) throw new PendingNotFoundError()
            await check?.()
            writing = true
            await store.setItem(key, 1, {
              expiresAt: now + pendingLifetime + fundingLifetime,
            })
          }
          // A refusal, such as `login_required`, holds no code to send again, so it writes nothing.
          if (parsed.searchParams.has('code'))
            await (store.lock ? store.lock(key, record) : record()).catch(
              (error: unknown) => {
                if (error instanceof PendingNotFoundError || writing)
                  throw error
                // The state stays unspent for a failed store call, so the callback can come again.
                spent.delete(options.pending!.state)
                throw unavailable(error)
              },
            )
          return redeem(options.pending, { startedAt: options.startedAt ?? 0 })
        }
        const pending = (await spending(store.getItem(pendingKey(id)))) as
          | StoredPending
          | undefined
        if (
          !pending ||
          pending.createdAt + (pending.lifetime ?? pendingLifetime) <=
            Date.now()
        ) {
          await store.removeItem(pendingKey(id))
          throw new PendingNotFoundError()
        }

        check(pending.pending)
        // Consume before any token exchange, including one whose outcome may be unknown. A store
        // with `takeItem` spends it in one step, so of processes that share the store, only one
        // redeems the code. A take can commit before it rejects, so its failure throws, as a
        // retry could only find the redirect spent.
        const taken = (await (store.takeItem
          ? store.takeItem(pendingKey(id))
          : store.removeItem(pendingKey(id)).then(() => pending))) as
          | StoredPending
          | null
          | undefined
        // A custom store can resolve `null` for a key that another process took.
        if (!taken) throw new PendingNotFoundError()
        // A start under the same ID can replace the entry after the read, so the take spent the new
        // redirect, and the code of the old one redeems nothing. A write back could replace a newer
        // start, so the spent redirect stays spent, as a removal after the read spends it.
        if (taken.pending.state !== pending.pending.state)
          throw new PendingNotFoundError()
        return redeem(pending.pending, { startedAt: pending.createdAt })
      })().finally(() => {
        if (completing.get(id) === completed) completing.delete(id)
      })

      /**
       * Checks the callback's `state` against `pending`. The redirect of another app or another
       * Tempo ID deployment in a shared store completes only at its own instance, so this instance
       * leaves it there. The check follows the state's, so a callback of another `state` refuses on
       * `state`, and the handler keeps that redirect's cookie. A redirect that names no app or no
       * issuer completes.
       */
      function check(pending: StoredPending['pending']) {
        Callback.checkState(parsed, { state: pending.state })
        const { clientId, issuer } = pending
        if (clientId !== undefined && clientId !== auth.clientId)
          throw new PendingNotFoundError()
        if (issuer !== undefined && issuer !== Verifier.issuerOf(auth))
          throw new PendingNotFoundError()
      }

      /**
       * Redeems the code of the callback for `pending`, and stores the session. If an `end` of the ID
       * ended the sign-in, which started at `startedAt` in milliseconds, it keeps no session.
       */
      async function redeem(
        pending: StoredPending['pending'],
        options_redeem: { startedAt: number },
      ) {
        const authorization = await RedirectActions.handleCallback(auth, {
          pending,
          url: parsed,
        })
        // The ID token holds the user's personal data, so only its `sid` stays, for a logout token.
        // The access key rebuilds from `accessKey`.
        const stored = {
          ...tagged(toStored(authorization), options.tag),
          owner,
        }
        await saved?.catch(() => undefined)
        // A refresh in progress can delete the session that it read, such as one whose access key
        // expired, so the callback's session waits for it. A later refresh reads this session.
        await refreshes.get(id)?.catch(() => undefined)
        // The function wraps a store's synchronous throw in the promise, so it revokes too.
        await Promise.resolve()
          .then(() => store.setItem(sessionKey(id), stored, lifetime(stored)))
          .catch(async (error: unknown) => {
            // The callback sets no cookie for a failed write, so no request reads the session, and
            // its refresh token is revoked. A write that rejects can still have landed, so the
            // session is removed first, and the store keeps no session with a revoked token. A
            // failed removal still revokes: a stored session whose refresh token is revoked only
            // fails its next refresh, while a live refresh token that no cookie names stays
            // redeemable. A failed removal or revocation leaves the write's error.
            await Promise.resolve()
              .then(() => store.removeItem(sessionKey(id)))
              .catch(() => undefined)
            const { refreshToken } = stored
            if (refreshToken)
              await Api.revoke(auth, { refreshToken }).catch(() => undefined)
            throw error
          })
        // An `end` of another process records the end before it reads the session, and this read
        // follows the write of the session. So the `end` finds the session, or the read finds the end.
        // A failed read can hide an end, so the callback keeps no session then either.
        const { startedAt } = options_redeem
        const readEnd = () =>
          Promise.resolve()
            .then(() => store.getItem(endedKey(id)))
            .then(
              (value) => {
                const record = value as StoredEnd | null | undefined
                if (!record || record.endedAt < startedAt) return undefined
                const { unrevokedAt } = record
                return {
                  error: new PendingNotFoundError(),
                  revoke: unrevokedAt === undefined || unrevokedAt < startedAt,
                }
              },
              (error: unknown) => ({ error, revoke: true }),
            )
        const ended = await readEnd()
        // The waiting `end` of this process finds the session, and revokes and deletes it.
        if (endingSignIn.has(id)) throw new PendingNotFoundError()
        if (!ended) return viewTempoId(stored, id)
        await exclusively(id, async () => {
          // An `end` that found the session first decided the revocation of its refresh token.
          // A failed read hides such an `end`, and a second revocation revokes every refresh token of
          // the app for the user. So the callback then deletes the session and sends no revocation.
          let unread = false
          const current = await entry(id).catch(() => {
            unread = true
            return stored
          })
          if (
            !current ||
            current.method === 'siwe' ||
            current.accessToken !== stored.accessToken
          )
            return
          // The session goes first, as above, and a failed deletion writes an ended marker in its
          // place, as in `end_unlink`. A failed revocation leaves a token that nothing holds.
          const { refreshToken } = stored
          try {
            await store
              .removeItem(sessionKey(id))
              .catch(() =>
                store.setItem(
                  sessionKey(id),
                  { expiresAt: 0 },
                  { expiresAt: Date.now() + pendingLifetime },
                ),
              )
          } finally {
            // An end with `revoke: false` can join the recorded one after the first read, and that read
            // can have failed, so the record decides again.
            const latest = ended.revoke ? await readEnd() : ended
            if ((latest ?? ended).revoke && refreshToken && !unread)
              await Api.revoke(auth, { refreshToken }).catch(() => undefined)
          }
        })
        throw ended.error
      }
      completing.set(id, completed)
      return completed
    },
    async end(options) {
      const ended = await sessions.end_unlink(options)
      if (ended?.failure) throw ended.failure.error
    },
    end_unlink(options) {
      const { id } = options
      // A call can wait for an end in progress, and a redirect that starts in that wait follows the call.
      const endedAt = Date.now()
      const run = (): Promise<end.ReturnType> => {
        // Concurrent calls share one revocation, since a second revocation of a refresh token revokes
        // every refresh token of the app for the user. Only a call of the same `sid` guard shares it,
        // and stops its revocation.
        const inProgress = ending.get(id)
        if (
          inProgress &&
          (endingSid.get(id) !== options.sid ||
            endingIssuedAt.get(id) !== options.issuedAt)
        ) {
          // A logout token stops the revocation of an end without a guard, or of its `sid`, only if
          // the session that the end reads names its `sid` with tokens issued no later than the
          // token, since Tempo ID revoked that refresh token already. A stale token's `sid` names no
          // stored session, so it stops nothing.
          const guard = endingSid.get(id)
          if (
            options.revoke === false &&
            options.sid !== undefined &&
            (guard === undefined || guard === options.sid)
          )
            unrevokedSids.set(id, [
              ...(unrevokedSids.get(id) ?? []),
              { issuedAt: options.issuedAt, sid: options.sid },
            ])
          return inProgress.catch(() => undefined).then(run)
        }
        if (options.revoke === false) unrevoked.add(id)
        const revoke = options.revoke !== false
        if (inProgress) {
          const last = endingSignIn.get(id)
          if (!last) return inProgress
          // A callback of another process reads only the record, and a redirect can start after the end
          // in progress, so this call records its own end. Its write follows the last one, since a store
          // without `update` keeps the later write.
          if (last.endedAt !== endedAt || (last.revoke && !revoke))
            endingSignIn.set(id, {
              endedAt,
              recorded: last.recorded.then(() =>
                endSignIn(id, { endedAt, revoke }),
              ),
              revoke: last.revoke && revoke,
            })
          const { recorded } = endingSignIn.get(id)!
          return Promise.all([inProgress, recorded]).then(
            ([result, unrecorded]) => {
              if (unrecorded) throw unrecorded.error
              return result
            },
          )
        }

        // No refresh or callback starts from here, and one in progress finishes first. The map entry
        // is set before the first await, so every later call shares it.
        const saved = saving.get(id)
        // The end of the sign-in starts first, so a callback in progress finds it, and sets no cookies
        // after a sign-out. An end for a logout token or a cutoff ends only the session that it names.
        const signInEnded =
          options.sid === undefined &&
          options.issuedAt === undefined &&
          sessionIdPattern.test(id)
            ? endSignIn(id, { endedAt, revoke })
            : undefined
        if (signInEnded)
          endingSignIn.set(id, { endedAt, recorded: signInEnded, revoke })
        const finish = async (): Promise<end.ReturnType> => {
          // The record lands before the read, so a callback of another process that stores its session
          // after the read finds the record.
          const unrecorded = await signInEnded
          // A session of another app or Tempo ID deployment on the store ends too, so a logout token
          // that unlinks its ID from the index of a shared `sid` leaves no session behind.
          const stored = await entry(id)
          // Under a value that is no session ID, an entry that is no session belongs to another owner,
          // so the store keeps it.
          if (!stored && !sessionIdPattern.test(id)) return
          // A session that names another `sid`, such as one that replaced the ended one under its ID,
          // stays.
          if (
            options.sid !== undefined &&
            (!stored || !('sid' in stored) || stored.sid !== options.sid)
          )
            return
          // A session whose tokens Tempo ID issued after the logout token, such as one that replaced
          // the ended one under its ID and `sid`, stays.
          if (
            stored &&
            'accessToken' in stored &&
            issuedAfter(issuedAt(stored.accessToken), options.issuedAt)
          )
            return
          // A session that holds a refresh token stays redeemable until it is gone, so a failed
          // deletion writes an ended marker in its place, also for a session of another app.
          const refreshable = refreshTokenOf(stored)
          // Tempo ID issued the refresh token of another app's session to that app, so only its own
          // instance revokes it, and this one sends it nowhere.
          const refreshToken =
            stored && owns(owner, stored) ? refreshable : undefined
          // A session that Tempo ID ended holds a revoked refresh token, whose revocation reads as reuse.
          const storedIssuedAt =
            stored && 'accessToken' in stored
              ? issuedAt(stored.accessToken)
              : undefined
          const loggedOut =
            !!stored &&
            'sid' in stored &&
            !!unrevokedSids
              .get(id)
              ?.some(
                (entry) =>
                  entry.sid === stored.sid &&
                  !issuedAfter(storedIssuedAt, entry.issuedAt),
              )
          // Without `lock` or `update`, an index write lands over the index that it read, which drops
          // a `link` of another process in between. Workers KV also refuses a second write of a key
          // within a second, such as the `link` of the next sign-in of the `sid`. So the entry stays.
          const sid =
            indexes &&
            (store.lock || store.update) &&
            stored &&
            'sid' in stored &&
            stored.sid &&
            options.sid === undefined
              ? stored.sid
              : undefined
          // Read the entry's tag before the deletion, so a session that another instance saves and
          // links under the ID after the deletion writes another tag, and `unindex` keeps it.
          const readTag = () =>
            sid
              ? Promise.resolve()
                  .then(() => store.getItem(indexKey(sid)))
                  .then((value) => {
                    const index = value as Index | null | undefined
                    return Array.isArray(index?.entries)
                      ? index.entries.find((entry) => entry.id === id)?.tag
                      : undefined
                  })
                  .catch(() => undefined)
              : Promise.resolve(undefined)
          const token =
            refreshToken &&
            !unrevoked.has(id) &&
            !loggedOut &&
            !revoked.has(refreshToken)
              ? refreshToken
              : undefined
          const [, tag] = await Promise.all([
            token ? Api.revoke(auth, { refreshToken: token }) : undefined,
            readTag(),
          ])
          // A second revocation of the token counts as a reuse. A failed deletion therefore writes an
          // ended marker in place of the session: no tokens, no access key, already expired, and dropped by
          // the store within `pendingLifetime`. A read or a retry finds nothing to send. Only when the
          // store refuses that write too does the token stay in `revoked`, so no call sends it again.
          await Promise.all([
            store.removeItem(sessionKey(id)).catch(async (error: unknown) => {
              if (refreshable) {
                const written = await store
                  .setItem(
                    sessionKey(id),
                    { expiresAt: 0 },
                    { expiresAt: Date.now() + pendingLifetime },
                  )
                  .then(
                    () => true,
                    () => false,
                  )
                if (!written && refreshToken) revoked.add(refreshToken)
              }
              throw error
            }),
            // Without `update`, a SIWE sign-in in progress under the ID has a key of its own.
            options.sid === undefined && !store.update
              ? store.removeItem(signInKey(store, id))
              : undefined,
          ])
          // The session is gone, so no call sends its refresh token again.
          if (refreshToken) revoked.delete(refreshToken)
          // Once the session is gone, the index of its `sid` drops its ID. An end of a logout token
          // names `sid`, and `logout` drops its IDs itself. A failed deletion keeps the entry, so a
          // logout token still finds the session.
          if (sid && tag !== undefined) await unindex({ id, sid, tag })
          // Without indexes of its own, the store keeps no index of the `sid`, so the caller that keeps
          // it elsewhere drops the ID, such as `Sessions.durableObject` in the object of the `sid`.
          if (!indexes && stored && 'sid' in stored && stored.sid)
            return {
              ...(unrecorded ? { failure: unrecorded } : {}),
              sid: stored.sid,
              ...('tag' in stored && stored.tag ? { tag: stored.tag } : {}),
            }
          // The session and its entry end first, and then the failed end of the sign-in surfaces,
          // since its callback can still sign in.
          if (unrecorded) throw unrecorded.error
          return undefined
        }
        const ended = (async () => {
          await completing.get(id)?.catch(() => undefined)
          await refreshes.get(id)?.catch(() => undefined)
          await saved?.catch(() => undefined)
          // An end without a revocation has none to send twice, so it takes no lock.
          return options.revoke === false ? finish() : exclusively(id, finish)
        })().finally(() => {
          ending.delete(id)
          endingIssuedAt.delete(id)
          endingSid.delete(id)
          endingSignIn.delete(id)
          unrevoked.delete(id)
          unrevokedSids.delete(id)
        })
        ending.set(id, ended)
        endingIssuedAt.set(id, options.issuedAt)
        endingSid.set(id, options.sid)
        return ended
      }
      return run()
    },
    async fetch(options) {
      const session = await get({ id: options.id })
      if (!session || session.method === 'siwe') return undefined
      Api.checkBound(auth, { accessToken: session.accessToken })
      return Actions.fetch(auth, {
        accessToken: session.accessToken,
        init: options.init,
        url: options.url,
      })
    },
    get,
    async headers(options) {
      const session = await get({ id: options.id, refused: options.refused })
      if (!session || session.method === 'siwe') return undefined
      // Every API refuses a token that another DPoP key binds, so the request goes unsent.
      Api.checkBound(auth, { accessToken: session.accessToken })
      // Only the nonce of a refusal replaces the kept one, since a caller's own copy can be older. A
      // request to Tempo ID names no nonce of an app's API, also at the same origin.
      const { origin } = new URL(options.url)
      if (options.nonce !== undefined && options.refusedNonce)
        nonces.set(origin, options.nonce)
      return Api.tokenHeaders(auth, {
        accessToken: session.accessToken,
        method: options.method,
        nonce:
          options.nonce ?? (options.tempoId ? undefined : nonces.get(origin)),
        tempoId: options.tempoId,
        url: options.url,
      })
    },
    async issue(options) {
      const { expiresAt } = options.challenge
      // A challenge that no one takes stays until its expiry, so a store that expires entries deletes it.
      if (options.name !== undefined) {
        await store.setItem(challengeKey(options), options.challenge, {
          expiresAt,
        })
        return
      }
      // The sign-in lives under the key of its session, or without `update`, a key of its own. An
      // `end` of the ID deletes it, also in another process. The challenge names it, so `take`
      // writes none.
      const challenge: StoredChallenge = { ...options.challenge, signIn: true }
      await starting(() =>
        Promise.all([
          store.setItem(challengeKey(options), challenge, { expiresAt }),
          store.setItem(signInKey(store, options.id), signInEntry, {
            expiresAt,
          }),
        ]),
      )
    },
    async link(options) {
      const { id, sid } = options
      // Each `link` writes a tag of its own, so an `end` removes only the entry that it read before
      // the deletion, and never drops a same-ID replacement's entry.
      const tag = options.tag ?? crypto.randomUUID()
      // A closed index keeps the ID too, so a retry of the logout token finds it until its end
      // succeeds and `unlink` removes it.
      const linked = await updateIndex<link.ReturnType>(sid, (index) => ({
        index: withEntry(index, {
          expiresAt: options.expiresAt,
          id,
          issuedAt: options.issuedAt,
          tag,
        }),
        result: {
          closed:
            !!index.closed && !issuedAfter(options.issuedAt, index.closedAt),
        },
      }))
      if (linked.closed) return linked
      // The read follows the write of the entry, so a `close` of another process that missed the
      // entry wrote its key first. An earlier release writes no issue of the token.
      const [logout, closedAt] = await Promise.all([
        store.getItem(logoutKey(sid)),
        store.getItem(logoutIssuedAtKey(sid)),
      ])
      return {
        closed:
          logout === true &&
          !issuedAfter(
            options.issuedAt,
            typeof closedAt === 'number' ? closedAt : undefined,
          ),
      }
    },
    async save(options) {
      const id = options.id ?? Base64.fromBytes(Bytes.random(32), base64url)
      checkId(id)

      // An end that started earlier finishes first. Each takes the other's promise before its first
      // await, so a save and an end never wait for each other.
      const completed = completing.get(id)
      const ended = ending.get(id)
      const previous = saving.get(id)
      const refreshing = refreshes.get(id)
      const saved = (async () => {
        // A callback, a refresh, an end, or an earlier save in progress writes or deletes the session
        // that it read, so the save waits for it, and then replaces that session. A callback that
        // starts after this save waits for it instead.
        await previous?.catch(() => undefined)
        await completed?.catch(() => undefined)
        await refreshing?.catch(() => undefined)
        await ended?.catch(() => undefined)
        // The save revokes no replaced refresh token. Nothing holds that token any more, and Tempo ID
        // reads a second revocation of a token as reuse, which revokes the user's other sessions.
        const { session } = options
        if (!siwe(session)) {
          const stored = { ...tagged(toStored(session), options.tag), owner }
          await store.setItem(sessionKey(id), stored, lifetime(stored))
          return stored.sid
        }
        // A SIWE session replaces its sign-in in progress, which an `end` of the ID deletes, such as
        // a sign-out. With `update`, the check and the write form one step, so an `end` of another
        // process lands before the check or deletes the session. Without it, they are two calls.
        const stored = { ...session, owner: { clientId: owner.clientId } }
        const update = store.update?.bind(store)
        // A custom store's `update` can throw before it returns a promise, so the call runs in one.
        if (update)
          await Promise.resolve().then(() =>
            update(sessionKey(id), (value) => {
              if (!signingIn(value)) throw new PendingNotFoundError()
              return { ...lifetime(stored), result: undefined, value: stored }
            }),
          )
        else {
          const value = await store.getItem(signInKey(store, id))
          if (!signingIn(value)) throw new PendingNotFoundError()
          await store.setItem(sessionKey(id), stored, lifetime(stored))
        }
        return undefined
      })().finally(() => {
        // A later save of the ID holds the entry, and `end` waits for that one.
        if (saving.get(id) === saved) saving.delete(id)
      })
      saving.set(id, saved)
      const sid = await saved
      return { id, ...(sid ? { sid } : {}) }
    },
    unlink(options) {
      const ids = new Set(options.ids)
      // An entry that a sign-in linked again under its ID after the logout token stays.
      return updateIndex(options.sid, (index) => ({
        index: {
          ...index,
          entries: index.entries.filter((entry) =>
            options.tag === undefined
              ? !ids.has(entry.id) ||
                issuedAfter(entry.issuedAt, options.issuedAt)
              : !ids.has(entry.id) || entry.tag !== options.tag,
          ),
        },
        result: undefined,
      }))
    },
    take(options) {
      const key = challengeKey(options)
      // Only the first of concurrent calls reads the challenge, so each challenge verifies once. If
      // that read fails, each call fails, since the store can still hold the challenge.
      if (taking.has(key)) return taking.get(key)!.then(() => undefined)
      const taken = (async () => {
        // The challenge is spent before any check, so a failed check spends it too. A store with
        // `takeItem` spends it in one step, so processes that share the store take it once.
        const stored = (await (async () => {
          if (store.takeItem) return store.takeItem(key)
          const value = await store.getItem(key)
          if (value !== undefined) await store.removeItem(key)
          return value
        })()) as StoredChallenge | undefined
        if (!stored || stored.expiresAt <= Date.now()) return undefined
        const { signIn: issued, ...challenge } = stored
        // A challenge of an earlier release has no sign-in in progress, so the take writes it, under a
        // key that `save` does not write without `update`. An `end` of the ID before this write does
        // not end the sign-in.
        if (options.name === undefined && !issued)
          await store.setItem(signInKey(store, options.id), signInEntry, {
            expiresAt: challenge.expiresAt,
          })
        return challenge
      })().finally(() => taking.delete(key))
      taking.set(key, taken)
      return taken
    },
    async start(options = {}) {
      const id = options.id ?? Base64.fromBytes(Bytes.random(32), base64url)
      checkId(id)

      // The start precedes the request, so an `end` during it ends the sign-in too.
      const createdAt = Date.now()
      const { pending, url } = await authorizeUrl(auth, {
        accessKey: options.accessKey,
        display: options.display,
        funding: options.funding,
        // No backend sign-in starts a guest session, so none offers one.
        guest: false,
        loginHint: options.loginHint,
        organization: options.organization,
        par: options.par,
        prompt: options.prompt,
        redirectUri: options.redirectUri,
        resource: options.resource,
      })
      // A funding page can hold the code for 10 minutes after the approval, so the redirect waits
      // that much longer.
      const lifetime = options.funding
        ? pendingLifetime + fundingLifetime
        : pendingLifetime
      const stored: StoredPending = { createdAt, lifetime, pending }
      // A redirect that never returns leaves this entry, so a store that expires entries deletes it.
      await starting(() =>
        store.setItem(pendingKey(id), stored, {
          expiresAt: createdAt + lifetime,
        }),
      )
      return { id, ...(options.prompt ? { prompt: options.prompt } : {}), url }
    },
  }
  return sessions
}

/** The operations that coordinate one session owner. */
type ReturnTypeOfOperations = ReturnType<typeof operations>

export declare namespace create {
  type Options = {
    /**
     * Whether `store` holds the index of each Tempo ID session `sid`, from which `end` drops the
     * session's ID if `store` has `lock` or `update`. Defaults to `true`. A Durable Object's
     * session object passes `false`, since each index lives in another object.
     */
    indexes?: boolean | undefined
    /** Shared only by instances with the same store and session owner. */
    operations?: ReturnTypeOfOperations | undefined
    /**
     * Whether other processes can share `store` and refresh a session at the same time. If so, a
     * refresh that Tempo ID refuses with `invalid_grant` goes once more after one second, which
     * receives the other refresh's tokens. An overlapping refresh that takes longer still ends the
     * session, so replicas keep session affinity. Defaults to `false`, as in a Durable Object.
     */
    shared?: boolean | undefined
    /**
     * Where the sessions and the redirects in progress live, unserialized, such as a Durable
     * Object's storage. Each value holds an access key's private key and a refresh token. Each
     * session expires one day after its access key's expiry, and each redirect after 10 minutes,
     * or 20 with `funding`.
     */
    store: Store
  }

  type ReturnType = {
    /**
     * Closes the index of the Tempo ID session `sid` at its logout token, and returns the session
     * IDs that `link` added to it, each with its expiry. The index keeps them until `unlink`
     * removes each that ended, so a retry of the token finds the rest, and a later `link` of the
     * `sid` finds it closed. With `issuedAt`, a later `link` of a session whose tokens Tempo ID
     * issued after the token, such as a sign-in after the app's disconnection, which keeps the Tempo
     * ID session, finds the index open. The caller passes `issuedAt` to `end`, which keeps such a session. Returns none for a `sid` without an index. The close also writes a key
     * of its own for 20 minutes, which no `link` rewrites, so a `link` of another process that
     * shares the store never reopens it.
     */
    close: (options: close.Options) => Promise<readonly Entry[]>
    /**
     * Redeems the callback of `start` for the session `id`, and stores its tokens and access key. Throws
     * {@link PendingNotFoundError} without a redirect in progress, and `Accounts.RequestError` for a
     * forged `state` or a refused code. A failed store read before the sign-in is spent throws
     * `Accounts.RequestError` `temporarily_unavailable` with status 503, and the sign-in stays in
     * progress. A failed write that spends it, which can commit before it rejects, or a later
     * failure, such as of the session's write, rethrows the store's error. Throws
     * {@link PendingNotFoundError}, deletes the new session, and revokes its refresh token if an
     * `end` of `id` ran after the start, also in another process. If that `end` had `revoke: false`,
     * no revocation goes out. If that `end` runs in this process and waits for the callback, it does
     * both itself, and throws for a failed revocation. Otherwise the callback revokes the token, and a
     * failed revocation leaves a token that nothing holds.
     */
    complete: (options: complete.Options) => Promise<BackendSession>
    /**
     * Revokes the session's refresh token at Tempo ID, then deletes the session. Throws
     * `Accounts.RequestError` and keeps the session if the revocation fails. With `revoke: false`,
     * deletes the session without a request. Without `sid`, then drops the session's ID from the
     * index of its `sid` if `store` has `lock` or `update`. A failed write of the index keeps the
     * entry, and the end resolves. Without `sid`, also ends the SIWE sign-in in progress under `id`,
     * so its `save` stores no session. Without `sid` and `issuedAt`, also ends the redirect sign-in
     * in progress under `id`, so its callback stores no session, also in another process. The times of
     * the start and the end order them, so processes that share the store keep their clocks in sync.
     * If `store` has `lock`, the calls of each process that revoke a session run in turn, so Tempo ID
     * receives one revocation. Without it, two calls that run at once on different processes can each
     * send one, which Tempo ID reads as reuse. Without `update`, the earlier of two ends at once can
     * stay recorded, and an `end` can delete a sign-in that starts under `id` at the same time.
     */
    end: (options: end.Options) => Promise<void>
    /**
     * Ends the session as `end` does, and returns the `sid` of the deleted session for a store
     * without `indexes`, so the caller drops the session's ID from the index that it keeps elsewhere,
     * and then throws the error of any `failure`.
     */
    end_unlink: (options: end.Options) => Promise<end.ReturnType>
    /**
     * Sends a request with the session's access token, as `Actions.fetch` does, after a refresh if
     * necessary. Returns `undefined` without a session.
     */
    fetch: (options: fetch.Options) => Promise<Response | undefined>
    /**
     * Returns the session, after a refresh if its access token expires within 30 seconds. A SIWE
     * session returns until its expiry, without a refresh. Instances on a store with `lock` refresh
     * one at a time through it, so they send one refresh. With `shared` on a non-private store, a
     * waiter returns the session once another instance refreshed it, without a hold of its own. On
     * Cloudflare Workers, a call that waits 40 seconds for another refresh throws
     * `temporarily_unavailable` with status 408, and keeps the session. With
     * `shared`, a refresh that Tempo ID refuses with `invalid_grant` goes once more after one second,
     * since another process can refresh the same token at once. A session whose access key
     * expired ends without a refresh, and returns `undefined`. With `keySet.defer`, it
     * returns before Tempo ID answers the revocation of its refresh token. If `clientAssertion`
     * or the DPoP proof fails before Tempo ID may have rotated the token, the call rejects with its
     * error and keeps the session. An `Accounts.RequestError` of it becomes the `cause` of a plain
     * error, except one with status 408 or 429. A refresh
     * without a response, or with a server error, goes again after one and three more seconds, since
     * Tempo ID replays the tokens of a rotation for 30 seconds. If none is answered, the session ends
     * and the call throws, since a later send would revoke the app's refresh tokens. Without `shared`,
     * the store records when a refresh sends the token. If the process restarts before the answer, a
     * refresh within 20 seconds sends a refused token again after one and three more seconds. With `shared` and
     * a store without `lock`, the session ends without a resend, since another process can have
     * rotated the token earlier.
     */
    get: (options: get.Options) => Promise<get.ReturnType>
    /**
     * Returns the headers that send the session's access token to `url` with `method`, after a
     * refresh if necessary: a `DPoP` proof with the key that bound the token, or a Bearer token.
     * The sessions keep the last `nonce` that a call with `refusedNonce` passed for each origin in
     * memory, for the proofs of later calls to an app's API.
     * Returns `undefined` without a session, and for a SIWE session, which holds no access token.
     */
    headers: (
      options: headers.Options,
    ) => Promise<Record<string, string> | undefined>
    /**
     * Stores a challenge of the session `id`, with an `expiresAt` of the challenge's expiry: the
     * challenge of a SIWE sign-in, or with `name`, an approval of the session. A SIWE sign-in also
     * stores the sign-in in progress under `id` until the same expiry: under the key of the session,
     * which `save` replaces, or if `store` has no `update`, under a key of its own, so `save`
     * writes the session's key once. A failed write of a SIWE sign-in throws `Accounts.RequestError`
     * `temporarily_unavailable` with status 503.
     */
    issue: (options: issue.Options) => Promise<void>
    /**
     * Adds the session `id` to the index of the Tempo ID session `sid`, which `close` reads at a
     * logout token. Returns `closed: true` when a logout token already closed the index, also
     * through another process that shares the store, unless Tempo ID issued the session's tokens,
     * `issuedAt`, after that token. The caller then ends the session, and then
     * removes it with `unlink`. The index expires with its longest session. Writes to one index run
     * in turn in this process. If the store has `lock` or `update`, writes of processes that share
     * it keep each entry. Without either, processes that link one index at once can lose an entry.
     * That session then ends at its next refresh, since Tempo ID revoked its refresh token.
     */
    link: (options: link.Options) => Promise<link.ReturnType>
    /**
     * Stores a session from a sign-in without a redirect, such as an emailed code on the backend, or
     * a SIWE sign-in, under `id` or a new session ID, and returns the ID. Throws
     * `Accounts.RequestError` with `invalid_request` and the `field` `id`, and stores nothing, for an
     * `id` that is no session ID. Throws {@link PendingNotFoundError}, and stores nothing, for a SIWE
     * session without its sign-in in progress under `id`: an `end` of `id` ended it, such as at a
     * sign-out, or its challenge expired. If `store` has `update`, the check and the write form one
     * step. Otherwise an `end` of another process between them keeps the session.
     */
    save: (options: save.Options) => Promise<save.ReturnType>
    /**
     * Starts a redirect sign-in, and stores its pending state with an `expiresAt` 10 minutes later,
     * which `complete` also checks. Returns the session ID to set in the browser's cookie, and the
     * URL to redirect to. Throws `Accounts.RequestError` with `invalid_request` and the `field` `id`,
     * before any request, for an `id` that is no session ID, and with `temporarily_unavailable` and
     * status 503 for a failed write of the sign-in.
     */
    start: (options?: start.Options) => Promise<start.ReturnType>
    /**
     * Deletes the challenge that `issue` stored, and returns it. Returns `undefined` if the challenge
     * never existed, expired, or another call took it. A concurrent call shares the outcome of the
     * first call's read: `undefined`, or its error. For a SIWE challenge that an earlier release
     * issued, also stores the sign-in in progress under `id`, as `issue` does.
     */
    take: (options: take.Options) => Promise<Challenge | undefined>
    /**
     * Removes the session IDs `ids` from the index of the Tempo ID session `sid`, once each ended. A
     * closed index stays closed.
     */
    unlink: (options: unlink.Options) => Promise<void>
  }
}

/** A session ID of the index of a `sid`, with the expiry that `link` received. */
export type Entry = {
  /** When the session expires, in milliseconds. Absent, it never expires. */
  expiresAt?: number | undefined
  /** The session ID. */
  id: string
  /**
   * When Tempo ID issued the session's tokens, in milliseconds, as {@link issuedAt} returns it.
   * Absent, a logout token of the `sid` ends the session whenever Tempo ID issued it.
   */
  issuedAt?: number | undefined
}

export declare namespace close {
  type Options = {
    /**
     * When Tempo ID issued the logout token, in milliseconds, as `LogoutToken` returns it. A
     * session whose tokens Tempo ID issued later stays. Absent, every session of the `sid` ends.
     */
    issuedAt?: number | undefined
    /** The ended Tempo ID session, which a logout token names as `sid`. */
    sid: string
  }
}

export declare namespace link {
  type ReturnType = {
    /** Whether a logout token closed the index of the `sid`, so the session must end. */
    closed: boolean
  }

  type Options = {
    /**
     * When the session expires, in milliseconds, as {@link expiresAt} returns it. Absent, it never
     * expires.
     */
    expiresAt?: number | undefined
    /** The session ID. */
    id: string
    /**
     * When Tempo ID issued the session's tokens, in milliseconds, as {@link issuedAt} returns it. A
     * logout token that Tempo ID issued earlier leaves the session. Absent, any logout token of the
     * `sid` in the last 20 minutes closes it.
     */
    issuedAt?: number | undefined
    /** The Tempo ID session that signed the user in, as the ID token's `sid`. */
    sid: string
    /**
     * The tag of the entry, which an `unlink` with `tag` matches. A `link` again of the ID replaces
     * it. Defaults to a random UUID.
     */
    tag?: string | undefined
  }
}

export declare namespace unlink {
  type Options = {
    /** The session IDs that ended. */
    ids: readonly string[]
    /**
     * When Tempo ID issued the logout token that ended the sessions, in milliseconds. An entry
     * whose tokens Tempo ID issued later stays. Absent, every entry of `ids` goes.
     */
    issuedAt?: number | undefined
    /** The ended Tempo ID session, which a logout token names as `sid`. */
    sid: string
    /**
     * The tag that the `link` of the ended session wrote. Present, only an entry of `ids` that
     * holds it goes, whatever its `issuedAt`, so a session that a `link` adds again under its ID
     * stays.
     */
    tag?: string | undefined
  }
}

/**
 * Returns whether `error` is the refusal of `complete` for a failed store call before the sign-in
 * is spent, which keeps the sign-in in progress, or of `start` or `issue` for a failed write of the
 * sign-in, which starts none.
 *
 * @example
 * ```ts
 * BackendSessions.unspent(error) // true for a store that failed before the sign-in was spent
 * ```
 */
export function unspent(error: unknown): error is RequestError {
  return (
    error instanceof RequestError &&
    error.code === 'temporarily_unavailable' &&
    error.status === 503 &&
    !error.signedIn
  )
}

/**
 * Returns `promise`, whose rejection, of a store call before a sign-in is spent, becomes the
 * refusal that {@link unspent} reads.
 */
function spending<value>(promise: Promise<value>): Promise<value> {
  return promise.catch((error: unknown) => {
    throw unavailable(error)
  })
}

/**
 * Runs `write`, the store's write of a sign-in that starts. Its failure, also a synchronous throw,
 * becomes the refusal that {@link unspent} reads, since no sign-in is in progress to spend.
 */
async function starting(write: () => Promise<unknown>) {
  try {
    await write()
  } catch (error) {
    throw unavailable(error, {
      message:
        'Store unavailable: the store kept no sign-in. Start the sign-in again later.',
    })
  }
}

/**
 * Returns the refusal of a failed store call before a sign-in is spent: `temporarily_unavailable`
 * with status 503. Tempo ID's refusals of a callback have status 0, and those of its code exchange
 * sign in, so the status and `signedIn` set it apart. `message` defaults to the failure of a callback.
 */
function unavailable(
  error: unknown,
  options: { message?: string | undefined } = {},
) {
  return new RequestError({
    cause: error,
    code: 'temporarily_unavailable',
    message:
      options.message ??
      'Store unavailable: the store failed before the sign-in was spent. Retry the callback.',
    status: 503,
  })
}

export declare namespace complete {
  type Options = {
    /** The session ID that `start` returned. */
    id: string
    /**
     * The redirect's state, which the caller opened from a sealed cookie and checked for expiry.
     * Absent, the store holds it.
     */
    pending?: Pending.WithoutAccessKey | undefined
    /**
     * When the sign-in of `pending` started, in milliseconds. An `end` of the ID at that time or
     * later ends the sign-in. Absent, as from a caller of an earlier release, any `end` of the ID in
     * the last 30 minutes ends it.
     */
    startedAt?: number | undefined
    /**
     * The tag of the session's entry in the index of its `sid`, which the stored session keeps and
     * `end_unlink` returns, for a store without `indexes` that keeps the index elsewhere.
     */
    tag?: string | undefined
    /** The callback URL that Tempo ID redirected to. */
    url: string | URL
  }
}

export declare namespace end {
  type Options = {
    /** The session ID. */
    id: string
    /**
     * When Tempo ID issued the logout token that ends the session, in milliseconds. A session whose
     * tokens Tempo ID issued later stays. Absent, `end` ends the session whenever Tempo ID issued it.
     */
    issuedAt?: number | undefined
    /**
     * Whether `end` revokes the session's refresh token. `false` for a session that Tempo ID ended,
     * such as one that a logout token names: Tempo ID revoked its refresh token, and reads a second
     * revocation as reuse, which revokes the user's other sessions of the app. It applies to the
     * session of a callback in progress too. Defaults to `true`.
     */
    revoke?: boolean | undefined
    /**
     * The Tempo ID session that the session must name, as a logout token's `sid`. A session of
     * another `sid`, or none, stays. Absent, `end` ends the session of any `sid`.
     */
    sid?: string | undefined
  }

  /**
   * The `sid` of the session that `end_unlink` deleted. Present only for a store without
   * `indexes`, so the caller removes the session ID from the index of the `sid` that it keeps
   * elsewhere. A logout token's `logout` drops the IDs of its `sid` itself.
   */
  type ReturnType =
    | {
        /** The store's error, if it failed to end the sign-in in progress. Absent without one. */
        failure?: { error: unknown } | undefined
        /** The Tempo ID session that the session named. */
        sid: string
        /** The tag that the save or the callback of the session stored with it. */
        tag?: string | undefined
      }
    | undefined
}

export declare namespace fetch {
  type Options = {
    /** The session ID. */
    id: string
    /** The request's other options, such as `method` and `body`. Its `Authorization` and `DPoP` headers are replaced. */
    init?: RequestInit | undefined
    /** The request's URL. */
    url: string | URL
  }
}

export declare namespace get {
  type Options = {
    /** The session ID. */
    id: string
    /**
     * An access token that an API refused. If the session still holds it, the read refreshes the
     * session, also while the token is fresh. Absent, only a token that expires within 30 seconds
     * refreshes.
     */
    refused?: string | undefined
  }

  /**
   * The session, or `undefined` if it never existed, ended, its refresh token was refused, its
   * access key expired, or, for a SIWE session, it expired. Under a value that is no session ID,
   * such as a crafted cookie's, only a session that an earlier release stored reads, and the store
   * keeps any other entry of its key.
   */
  type ReturnType = BackendSession | SiweSession | undefined
}

export declare namespace headers {
  type Options = Pick<get.Options, 'refused'> & {
    /** The session ID. */
    id: string
    /** The request's method, which the DPoP proof names. */
    method: string
    /**
     * The API's nonce, from the `DPoP-Nonce` header of its `use_dpop_nonce` refusal (RFC 9449
     * §9), which the DPoP proof names. Absent, the proof names the nonce that the sessions keep for
     * the origin of `url`, or none. A proof for `tempoId` names no kept nonce.
     */
    nonce?: string | undefined
    /**
     * Whether `nonce` comes from a refusal or a redirect of the API that the call answers, so the
     * sessions keep it for later calls. Absent for a nonce that the caller held before, which can be older than the
     * kept one.
     */
    refusedNonce?: true | undefined
    /**
     * The request goes to a route of Tempo ID, such as the one of `backend.disconnect`. The DPoP
     * proof then names the URL's path at Tempo ID's issuer. Absent for an app's own API.
     */
    tempoId?: boolean | undefined
    /** The request's URL, which the DPoP proof names. */
    url: string
  }
}

export declare namespace issue {
  type Options = take.Options & {
    /** The challenge. */
    challenge: Challenge
  }
}

export declare namespace save {
  type Options = {
    /**
     * The session ID: 1 to 128 characters of `A-Z`, `a-z`, `0-9`, `-`, and `_`. Defaults to 32
     * random bytes in URL-safe Base64.
     */
    id?: string | undefined
    /** The session that a sign-in returned, or a SIWE session without its ID. */
    session: Session.TempoIdSession | Omit<SiweSession, 'id'>
    /** The tag of the session's entry in the index of its `sid`, as for `complete`. */
    tag?: string | undefined
  }

  type ReturnType = {
    /** The session ID, for an `HttpOnly` cookie. */
    id: string
    /**
     * The Tempo ID session that signed the user in, as the ID token's `sid`, which a logout token
     * names as `sessionId`. Absent for a SIWE session, and when the ID token holds no `sid`.
     */
    sid?: string | undefined
  }
}

export declare namespace take {
  type Options = {
    /** The session ID: of the session that a sign-in starts, or of the session that approves. */
    id: string
    /** The ID of an approval of the session. Absent for the challenge of a sign-in. */
    name?: string | undefined
  }
}

export declare namespace start {
  type Options = {
    /** What the access key may do, which requests it. Without it, the sign-in authorizes none. */
    accessKey?: Permissions | undefined
    /** `popup` requests the compact screens of a popup, for a sign-in in the dialog. */
    display?: 'popup' | undefined
    /**
     * The amount that the app needs in the user's Tempo Account. After the approval, an account that
     * holds less opens Tempo ID's funding page before the callback. Absent, no funding page opens.
     */
    funding?: Funding.Funding | undefined
    /**
     * The session ID: 1 to 128 characters of `A-Z`, `a-z`, `0-9`, `-`, and `_`. Defaults to 32
     * random bytes in URL-safe Base64.
     */
    id?: string | undefined
    /** The address that Tempo ID's sign-in page fills in its email field, as `login_hint`. */
    loginHint?: string | undefined
    /** The organization ID whose member signs in. Needs the `openid` scope. Absent, none. */
    organization?: string | undefined
    /** Whether the request goes to `/oauth2/par` first. Defaults to the instance's `par`. */
    par?: boolean | undefined
    /**
     * `login` requests a new sign-in of a user whom the browser holds signed in. `none` shows no page,
     * and returns `login_required` without a Tempo ID session.
     */
    prompt?: 'login' | 'none' | undefined
    /** Defaults to the instance's `redirectUri`. */
    redirectUri?: string | undefined
    /** The registered resources that the tokens are for. Defaults to the instance's `resource`. */
    resource?: Config['resource']
  }

  type ReturnType = {
    /** The session ID, for an `HttpOnly` cookie. */
    id: string
    /**
     * The `prompt` that the request carries. A store of an earlier release, such as a Durable Object
     * that a rollout has not reached, drops `prompt` and returns none.
     */
    prompt?: 'login' | 'none' | undefined
    /** Where to send the browser. */
    url: string
  }
}

/** Unpadded URL-safe Base64 for session IDs. */
const base64url = { pad: false, url: true } as const

/**
 * How long a request in workerd waits for the refresh of another request, in milliseconds. It is
 * longer than `refreshTimeout` in `Api.ts` and the lease of a crashed replica's lock in a database.
 */
const lockTimeout = 40_000

/** Maximum comparisons before a session expiry defers to a later request. */
const expiryAttempts = 3

/** The time before each of the first reads of a call that waits for the refresh lock, in milliseconds. */
const waitInterval = 50

/** The longest time between two reads of a call that waits for the refresh lock, in milliseconds. */
const waitIntervalLimit = 1_000

/** The count of reads of a call that waits for the refresh lock before the time between them grows. */
const waitReads = 4

/**
 * The waits before each resend of a refresh that Tempo ID did not answer, in milliseconds, all within
 * the 30 seconds in which a rotated token returns the same tokens. The first also precedes the resend
 * of a refusal on a store that processes share. `undefined` ends the resends.
 */
const resendDelays = [1_000, 3_000, undefined] as const

/**
 * A session ID: 1 to 128 characters of URL-safe Base64's alphabet. The name of an instance's own
 * session follows the prefix of {@link sessionKey} too, and starts with `[`. No session ID
 * therefore names an entry of an instance that shares the store. An earlier release stored a
 * session under any `id`, so a read under another value returns only what {@link holdsSession}
 * accepts, and `save` and `start` store nothing under it.
 */
const sessionIdPattern = /^[\w-]{1,128}$/

/** How long before its expiry an access token refreshes, in milliseconds. */
const margin = 30_000

/** How long a redirect in progress waits for its callback, in milliseconds. */
const pendingLifetime = 10 * 60 * 1000

/**
 * How long a session stays in the store after its access key's expiry, in milliseconds, so a read
 * in that time revokes its refresh token.
 */
const revocationGrace = 24 * 60 * 60 * 1000

/** How long a funding page holds the code after the approval, in milliseconds. */
const fundingLifetime = 10 * 60 * 1000

/**
 * How long the store keeps the record of an `end`, in milliseconds: as long as a sign-in waits for
 * its callback, and 10 minutes for the callback itself. Its code exchange ends `exchangeTimeout` of
 * `Api.ts` after its fetch, and a refresh that it waits for frees its lock within two minutes.
 */
const endedLifetime = pendingLifetime + fundingLifetime + 10 * 60 * 1000

/** The time between two writes of a key that Workers KV accepts, in milliseconds. */
const writeInterval = 1_000

/** A session as `store` holds it: a Tempo ID sign-in's, or a SIWE sign-in's. */
type Stored = StoredTempoId | StoredSiwe

/**
 * The app and the Tempo ID deployment of an instance, which each session that it stores records.
 * The stored entry holds them apart from the session's own properties, so a property that an app
 * added to a session of an earlier release, such as `clientId`, decides nothing.
 */
type Owner = {
  /** The `clientId` of the instance. */
  clientId: string
  /**
   * The origin of the Tempo ID deployment that issued the tokens, as the instance's `url` names
   * it.
   */
  issuer: string
}

/**
 * A SIWE session as `store` holds it, with the app that stored it. An entry of an earlier release
 * holds no `owner`.
 */
type StoredSiwe = Omit<SiweSession, 'id'> & {
  /**
   * The app of the instance that stored the session. A SIWE session holds no tokens of a Tempo ID
   * deployment, so it records none. Absent in an entry of an earlier release.
   */
  owner?: Pick<Owner, 'clientId'> | undefined
}

/**
 * A Tempo ID session as `store` holds it: with its refresh token, without its ID token, which holds
 * the user's personal data, and with its account as `TempoAccount.serialize` writes it, since a store
 * such as a Durable Object's clones each value. An entry of an earlier release holds no `method`.
 */
type StoredTempoId = Omit<BackendSession, 'account' | 'id' | 'method'> & {
  /** The user's Tempo Account, serialized. */
  account?: TempoAccount.Serialized | undefined
  /** Absent: the entry holds a Tempo ID session. */
  method?: undefined
  /**
   * The app and the Tempo ID deployment of the instance that stored the session. Absent in an
   * entry of an earlier release.
   */
  owner?: Owner | undefined
  /** Exchanges for new tokens, and rotates on each refresh. Absent without `offline_access`. */
  refreshToken?: string | undefined
  /**
   * When a refresh first sent the refresh token, in milliseconds. A refresh writes it before the
   * send, and the outcome drops it, so it stays only after a send without a recorded outcome.
   * Absent before the first refresh, and in a store that other processes share.
   */
  refreshSentAt?: number | undefined
  /**
   * Whether a refresh for an access token that an API refused issued the access token. An API that
   * refuses it too refuses it for another reason, such as its audience, so its refusal starts no
   * refresh. Absent after a sign-in or a refresh at expiry.
   */
  renewed?: true | undefined
  /**
   * The tag of the session's entry in the index of its `sid`, which a store without `indexes`
   * keeps elsewhere. A refresh keeps it, and the deletion of the session drops it. Absent without
   * a `sid`, and in an entry of an earlier release.
   */
  tag?: string | undefined
}

/** Returns `stored` with `tag`, which only a session with a `sid` keeps. */
function tagged(stored: StoredTempoId, tag: string | undefined): StoredTempoId {
  return tag !== undefined && stored.sid ? { ...stored, tag } : stored
}

/** Returns whether `session` is a SIWE session, whose stored form is itself. */
function siwe(
  session: save.Options['session'],
): session is Omit<SiweSession, 'id'> {
  return (session as { method?: unknown }).method === 'siwe'
}

/**
 * Returns the stored form of a session or a redirect's authorization. A session that `get` returned
 * leaves its `id` and `method`, which the read derives. The result of `email.signIn` leaves its
 * `accounts`, whose accounts sign, so a store that clones each value refuses them.
 */
function toStored(
  session: Session.TempoIdSession & {
    accounts?: unknown
    id?: unknown
    method?: unknown
    signer?: unknown
  },
): StoredTempoId {
  const {
    account,
    accounts: _,
    id: __,
    idToken,
    method: ___,
    signer: ____,
    ...rest
  } = session
  const sid = sessionId(idToken)
  return {
    ...rest,
    ...(account ? { account: TempoAccount.serialize(account) } : {}),
    ...(sid ? { sid } : {}),
  }
}

/** A redirect in progress, as `store` holds it. */
type StoredPending = {
  /** When `start` began, in milliseconds. */
  createdAt: number
  /**
   * How long the callback may arrive after `createdAt`, in milliseconds. Absent in an entry of an
   * earlier release, which waits `pendingLifetime`.
   */
  lifetime?: number | undefined
  /**
   * The state, the PKCE verifier, any access key's material, and the organization that the callback
   * checks.
   */
  pending: Pending.Addressed | Pending.Pending | Pending.WithoutAccessKey
}

/**
 * Returns the write options of a session: an `expiresAt` one {@link revocationGrace} after its
 * access key's expiry. A `get` within the grace still finds the session, ends it, and revokes its
 * refresh token. After the grace, a store that expires entries deletes an abandoned session with
 * its access key and refresh token. A session without an access key, or with one that never
 * expires, has no expiry.
 */
function lifetime(stored: Stored): Parameters<Store['setItem']>[2] {
  const at = expiresAt(stored)
  return at === undefined ? {} : { expiresAt: at }
}

/**
 * Returns when the store deletes a session, in milliseconds: a SIWE session's expiry, or one
 * {@link revocationGrace} after its access key's expiry. Returns `undefined` for a session without an
 * access key, or with one that never expires, which the store keeps.
 *
 * @example
 * ```ts
 * const expiresAt = BackendSessions.expiresAt(session)
 * ```
 */
export function expiresAt(session: expiresAt.Session): number | undefined {
  // A SIWE session holds nothing to revoke, so the store deletes it at its expiry.
  if (session.method === 'siwe') return session.expiresAt
  if (!session.accessKey) return undefined
  const { expiry } = KeyAuthorization.fromRpc(
    session.accessKey.keyAuthorization,
  )
  return expiry ? expiry * 1000 + revocationGrace : undefined
}

export declare namespace expiresAt {
  /** The parts of a session that its expiry reads: a SIWE session's expiry, or the access key. */
  type Session =
    | Pick<SiweSession, 'expiresAt' | 'method'>
    | {
        /** The session's access key. Absent for a session without one. */
        accessKey?: BackendSession['accessKey'] | undefined
        /** How the user signed in. Absent for a sign-in's session that no store holds yet. */
        method?: 'tempo-id' | undefined
      }
}

/** Returns whether the session's access token stays valid for more than the margin. */
function fresh(stored: StoredTempoId) {
  return stored.expiresAt - margin > Date.now()
}

/**
 * Returns whether the session serves without a refresh: a SIWE session before its expiry, or a
 * session whose access key holds and whose access token is fresh. A session without a refresh token
 * never refreshes, so it serves until its access token expires, without the store's `lock`.
 */
/** Returns whether `stored` holds a refresh token that renews it. */
function renewable(stored: Stored) {
  return stored.method !== 'siwe' && Boolean(stored.refreshToken)
}

/**
 * Returns whether `stored`, which cannot refresh, still serves: its access token and access key
 * have not expired. A SIWE session serves until its expiry.
 */
function serves(stored: Stored) {
  if (stored.method === 'siwe') return stored.expiresAt > Date.now()
  return (
    stored.expiresAt > Date.now() &&
    !(stored.accessKey && AccessKey.expired(stored.accessKey))
  )
}

function usable(stored: Stored) {
  if (stored.method === 'siwe') return stored.expiresAt > Date.now()
  if (stored.accessKey && AccessKey.expired(stored.accessKey)) return false
  if (!stored.refreshToken) return stored.expiresAt > Date.now()
  return fresh(stored)
}

/**
 * Returns whether a stored value is a session: a SIWE session, or one with an access token. No
 * entry of an instance is one: its session sits in an envelope of `state` and `version`, and its
 * other entries hold a number, a boolean, a string, or a list.
 */
function holdsSession(value: unknown): value is Stored {
  if (typeof value !== 'object' || value === null) return false
  const entry = value as { accessToken?: unknown; method?: unknown }
  return entry.method === 'siwe' || typeof entry.accessToken === 'string'
}

/**
 * Returns whether `stored` belongs to `owner`, the app and the Tempo ID deployment of an instance.
 * An entry of an earlier release records no `owner`, so the `client_id` claim of its access token
 * names its app. Its `iss` claim can differ from the origin of the instance's `url`, so it decides
 * nothing. An entry of an earlier release without that claim, or of a SIWE session, belongs to each
 * instance.
 */
function owns(owner: Owner, stored: Stored) {
  // An app can add an `owner` property to a session of an earlier release, so only the shape that
  // `save` writes counts as the record of the instance.
  const recorded: unknown = stored.owner
  if (
    typeof recorded === 'object' &&
    recorded !== null &&
    typeof (recorded as Owner).clientId === 'string'
  )
    return (
      (recorded as Owner).clientId === owner.clientId &&
      (stored.method === 'siwe' || (recorded as Owner).issuer === owner.issuer)
    )
  if (stored.method === 'siwe') return true
  const { client_id } = claims(stored.accessToken) ?? {}
  return typeof client_id !== 'string' || client_id === owner.clientId
}

/** Reads the claims of a JSON Web Token, or `undefined` for a value that is none. */
function claims(token: string | undefined) {
  const payload = token?.split('.')[1] ?? ''
  // The decode strips padding in quadratic time on a long run of `=`, so a payload that is no
  // unpadded base64url (RFC 7515 §2) holds no claims, and no decode runs.
  if (!/^[\w-]*$/.test(payload)) return undefined
  try {
    const value: unknown = JSON.parse(Base64.toString(payload))
    return typeof value === 'object' && value !== null
      ? (value as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

/** Returns the refresh token of a stored session, or `undefined` for a SIWE session or none. */
function refreshTokenOf(stored: Stored | undefined) {
  return stored?.method === 'siwe' ? undefined : stored?.refreshToken
}

/**
 * Reads the `sid` claim of an ID token, or `undefined`.
 *
 * @example
 * ```ts
 * const sid = BackendSessions.sessionId(session.idToken)
 * ```
 */
export function sessionId(idToken: string | undefined) {
  const { sid } = claims(idToken) ?? {}
  return typeof sid === 'string' ? sid : undefined
}

/**
 * Returns when Tempo ID issued an access token, in milliseconds, from its `iat` claim, or
 * `undefined` for a token without one.
 *
 * @example
 * ```ts
 * const issuedAt = BackendSessions.issuedAt(session.accessToken)
 * ```
 */
export function issuedAt(accessToken: string | undefined) {
  const { iat } = claims(accessToken) ?? {}
  return typeof iat === 'number' ? iat * 1000 : undefined
}

/** Returns the session `id` without its refresh token. */
function view(stored: Stored, id: string): BackendSession | SiweSession {
  if (stored.method !== 'siwe') return viewTempoId(stored, id)
  const { owner: _, ...session } = stored
  return { ...session, id }
}

/**
 * Returns the session that a redirect's `authorization` signs in under the session ID `id`, without
 * its refresh token, as `complete` returns it.
 */
export function viewSession(
  authorization: Session.TempoIdSession,
  id: string,
): BackendSession {
  return viewTempoId(toStored(authorization), id)
}

/** Returns the Tempo ID session `id` without its refresh token. */
function viewTempoId(stored: StoredTempoId, id: string): BackendSession {
  const {
    account,
    method: _,
    owner: __,
    refreshSentAt: ___,
    refreshToken: ____,
    renewed: _____,
    tag: ______,
    ...session
  } = stored
  return {
    ...session,
    ...(account ? { account: TempoAccount.deserialize(account) } : {}),
    id,
    method: 'tempo-id',
  }
}

/**
 * Returns whether a session stays after its refresh throws `error`: a refusal with a 4xx status, or a
 * refused redirect, which sent no refresh token on. Without a response, or after a 5xx status, Tempo
 * ID may have rotated the refresh token, so the refresh ends the session once its resends fail too.
 * A session that replaced it during the refresh stays, and the read returns it without an error.
 *
 * @example
 * ```ts
 * if (!BackendSessions.keeps(error)) return Response.json({ session: null })
 * ```
 */
export function keeps(error: RequestError) {
  return (
    Api.redirectRefused(error) || (error.status >= 400 && error.status < 500)
  )
}

/**
 * Returns whether a refusal of a session's read can pass at a later read: no response, a request
 * timeout, a rate limit, or a server error. A proxy can answer 408 or 429 without a `reason` of the
 * issuer. A refusal that {@link keeps} the session and is not transient, such as
 * `invalid_dpop_proof`, repeats at each read.
 *
 * @example
 * ```ts
 * if (BackendSessions.keeps(error) && BackendSessions.transient(error)) return unavailable()
 * ```
 */
export function transient(error: RequestError) {
  return (
    error.status === 0 ||
    error.status === 408 ||
    error.status === 429 ||
    error.status >= 500
  )
}

/**
 * Throws for a value that is no session ID, as {@link sessionIdPattern} holds one, so `save` and
 * `start` store nothing under it. The `backend` plugin also checks before it calls any `sessions`,
 * so an adapter that reaches its sessions over a network sends no request for such a value.
 * @throws {Accounts.RequestError} With `invalid_request` and the `field` `id`, for a value that is
 *   not 1 to 128 characters of `A-Z`, `a-z`, `0-9`, `-`, and `_`.
 *
 * @example
 * ```ts
 * BackendSessions.checkId(id)
 * ```
 */
export function checkId(id: string) {
  if (validId(id)) return
  // The message quotes no ID, since a session ID is as secret as a session.
  throw new RequestError({
    code: 'invalid_request',
    field: 'id',
    message:
      'Invalid session ID: it is not 1 to 128 characters of `A-Z`, `a-z`, `0-9`, `-`, and `_`. Leave out `id`, or pass an ID of those characters.',
    status: 400,
  })
}

/**
 * Returns whether `id` is a valid session ID: 1 to 128 characters of `A-Z`, `a-z`, `0-9`, `-`,
 * and `_`.
 *
 * @example
 * ```ts
 * BackendSessions.validId(id)
 * ```
 */
export function validId(id: string): boolean {
  return sessionIdPattern.test(id)
}

/** The key of the session `id` in the store. */
function sessionKey(id: string) {
  return `tempo-id:session:${id}`
}

/** The key of the index of the Tempo ID session `sid` in the store, which lists its session IDs. */
function indexKey(sid: string) {
  return `tempo-id:sid:${sid}`
}

/** The key of the store's `lock` that orders the refreshes of the session `id`. */
function refreshKey(id: string) {
  return `tempo-id:refresh:${id}`
}

/**
 * The key of the logout of the Tempo ID session `sid` in the store, which `close` writes and `link`
 * reads.
 */
function logoutKey(sid: string) {
  return `tempo-id:logout:${sid}`
}

/**
 * The key of when Tempo ID issued the logout token of the Tempo ID session `sid`, in milliseconds,
 * which `close` writes beside {@link logoutKey} and `link` reads.
 */
function logoutIssuedAtKey(sid: string) {
  return `tempo-id:logout-issued-at:${sid}`
}

/** An {@link Entry} as the index holds it, with a tag that each `link` replaces. */
type StoredEntry = Entry & {
  /** Identifies the `link` that wrote the entry, so an `end` removes only the entry it read. */
  tag?: string | undefined
}

/**
 * The index of a Tempo ID session: each session ID that it signed in, with its expiry, and whether
 * a logout token closed it, as an earlier release stored it.
 */
type Index = {
  closed?: true | undefined
  /**
   * When Tempo ID issued the latest logout token that closed the index, in milliseconds. Absent for
   * a closed index, every session of the `sid` ends, as an earlier release stored it.
   */
  closedAt?: number | undefined
  /**
   * When the close ends, in milliseconds, 20 minutes after the latest logout token. A later
   * `link` finds the index open. Absent, as an earlier release stored it, the close ends with the index.
   */
  closedUntil?: number | undefined
  entries: readonly StoredEntry[]
}

/**
 * Returns whether Tempo ID issued a session's tokens at `issuedAt` after the logout token of
 * `closedAt`, both in milliseconds. Each counts seconds, so tokens of the same second count as
 * earlier. Either absent, the session counts as earlier.
 */
function issuedAfter(
  issuedAt: number | undefined,
  closedAt: number | undefined,
) {
  return issuedAt !== undefined && closedAt !== undefined && issuedAt > closedAt
}

/**
 * Returns `index` with the entry of the session `entry.id`. Saves of one ID can link out of order,
 * so the entry keeps the later expiry, and none beside a session without one, and the later issue.
 * An entry without an issue drops it, so any logout token of the `sid` ends the session.
 */
function withEntry(index: Index, entry: StoredEntry): Index {
  const previous = index.entries.find((value) => value.id === entry.id)
  const expiresAt =
    entry.expiresAt === undefined ||
    (previous && previous.expiresAt === undefined)
      ? undefined
      : Math.max(previous?.expiresAt ?? 0, entry.expiresAt)
  const issued =
    entry.issuedAt === undefined
      ? undefined
      : Math.max(previous?.issuedAt ?? 0, entry.issuedAt)
  return {
    ...index,
    entries: [
      ...index.entries.filter((value) => value.id !== entry.id),
      {
        expiresAt,
        id: entry.id,
        ...(issued === undefined ? {} : { issuedAt: issued }),
        ...(entry.tag === undefined ? {} : { tag: entry.tag }),
      },
    ],
  }
}

/** The key of the store's `lock` that orders the calls which revoke and delete the session `id`. */
function endKey(id: string) {
  return `tempo-id:end:${id}`
}

/** The key of the {@link StoredEnd} of the ID `id` in the store. */
function endedKey(id: string) {
  return `tempo-id:ended:${id}`
}

/**
 * When `end` last ended an ID, as `store` holds it under {@link endedKey}. A callback whose sign-in
 * started no later than `endedAt` keeps no session. It revokes its refresh token, unless the sign-in
 * started no later than `unrevokedAt`: as for calls that share one `end`, `revoke: false` wins.
 */
type StoredEnd = {
  /** When the latest `end` started, in milliseconds. */
  endedAt: number
  /** When the latest `end` with `revoke: false` started, in milliseconds. Absent without one. */
  unrevokedAt?: number | undefined
}

/** The end of the redirect sign-in of an ID whose `end` is in progress. */
type SignInEnd = {
  /** When the `end` started, in milliseconds. */
  endedAt: number
  /** Resolves once the store holds the record, or with the error of its failed write. */
  recorded: Promise<{ error: unknown } | undefined>
  /** Whether no call of the `end` had `revoke: false`. */
  revoke: boolean
}

/** The key of a redirect in progress in the store. */
function pendingKey(id: string) {
  return `tempo-id:pending:${id}`
}

/** Returns the store key of the record that a sealed sign-in of `state` redeemed. */
function spentKey(state: string) {
  return `tempo-id:spent:${state}`
}

/**
 * The key of a challenge in progress in the store: a SIWE sign-in's, or a session's approval. The
 * prefixes differ, so no session ID that a cookie names reaches an approval as a sign-in.
 */
function challengeKey(options: take.Options) {
  const { id, name } = options
  return name === undefined
    ? `tempo-id:challenge:${id}`
    : `tempo-id:approval:${id}:${name}`
}

/** A challenge in progress, as `store` holds it. */
type StoredChallenge = Challenge & {
  /**
   * Whether `issue` stored the sign-in in progress under the key of the session. Absent for an
   * approval, and in a challenge of an earlier release.
   */
  signIn?: true | undefined
}

/**
 * A SIWE sign-in in progress, as `store` holds it under {@link signInKey}, from `issue` until `save`
 * replaces it or it expires. A release that reads it as a session reads an ended session, since
 * `expiresAt` is 0.
 */
type StoredSignIn = {
  /** Always 0. */
  expiresAt: 0
  /** Marks the entry as a sign-in in progress. */
  signIn: true
}

/** The entry of each SIWE sign-in in progress. */
const signInEntry: StoredSignIn = { expiresAt: 0, signIn: true }

/**
 * The key of the SIWE sign-in in progress of the session `id` in `store`: the key of the session,
 * which `save` replaces through `update` in one step. Without `update`, `save` writes the session in
 * a call of its own, and Workers KV refuses a second write of a key within a second, such as a
 * verification within a second of its challenge. So the sign-in has a key of its own, and `save`
 * writes the session's key once, and leaves the sign-in to expire with its challenge.
 */
function signInKey(store: Store, id: string) {
  return store.update ? sessionKey(id) : `tempo-id:siwe:${id}`
}

/** Returns whether `value`, the store's entry under {@link signInKey}, is a sign-in in progress. */
function signingIn(value: unknown): value is StoredSignIn {
  return (value as { signIn?: unknown } | null | undefined)?.signIn === true
}

export namespace machines {
  /**
   * The machine of one call that waits for the lock of a refresh. While it waits on a shared store,
   * it reads the session each 50 ms four times, since most refreshes end by then. It then doubles the
   * time before each later read up to one second, so a long wait, such as for the lock of a crashed
   * process, sends few reads.
   *
   * | State       | Meaning                                                                  |
   * | ----------- | ------------------------------------------------------------------------ |
   * | `waiting`   | The call waits for the lock, and the interval of the next read runs.     |
   * | `reading`   | The call waits for the lock, and a read of the session runs.             |
   * | `refreshed` | Another instance refreshed the session, so the call leaves the wait.     |
   * | `held`      | The call holds the lock, and reads and refreshes the session itself.     |
   */
  export const wait = setup({
    actions: {
      /** Holds the session that another instance refreshed. */
      adopt: assign((_args, params: { session: Stored | undefined }) => ({
        session: params.session,
      })),
      /** Counts a read. */
      count: assign((args) => ({ reads: args.context.reads + 1 })),
      /** Ends the wait for the lock. `create` provides it. */
      leave: () => {},
    },
    actors: {
      /** Reads the session, and returns it once another instance refreshed it. `create` provides it. */
      read: fromPromise<Stored | undefined>(() => Promise.resolve(undefined)),
    },
    delays: {
      /** The time before the next read. */
      interval: (args) =>
        Math.min(
          waitInterval * 2 ** Math.max(args.context.reads - waitReads + 1, 0),
          waitIntervalLimit,
        ),
    },
    guards: {
      /** Whether the read returned a session that another instance refreshed. */
      refreshed: (_args, params: { session: Stored | undefined }) =>
        params.session !== undefined,
      /** Whether other instances can refresh the session. */
      shared: (args) => args.context.shared,
    },
    types: {
      context: {} as wait.Context,
      events: {} as wait.Event,
      input: {} as wait.Input,
    },
  }).createMachine({
    context: (args) => ({
      reads: 0,
      session: undefined,
      shared: args.input.shared,
    }),
    id: 'wait',
    initial: 'waiting',
    states: {
      held: {},
      reading: {
        entry: 'count',
        invoke: {
          id: 'read',
          onDone: [
            {
              actions: [
                {
                  params: (args) => ({ session: args.event.output }),
                  type: 'adopt',
                },
                'leave',
              ],
              guard: {
                params: (args) => ({ session: args.event.output }),
                type: 'refreshed',
              },
              target: 'refreshed',
            },
            { target: 'waiting' },
          ],
          // The call keeps waiting for the lock, whose hold reports the error of its own read.
          onError: { target: 'waiting' },
          src: 'read',
        },
        on: { 'hold.start': { target: 'held' } },
      },
      // A store that ignores the signal can still run the hold.
      refreshed: { on: { 'hold.start': { target: 'held' } } },
      waiting: {
        after: { interval: { guard: 'shared', target: 'reading' } },
        on: { 'hold.start': { target: 'held' } },
      },
    },
  })

  export declare namespace wait {
    /** The machine's context. */
    type Context = {
      /** The count of reads that started. */
      reads: number
      /** The session that another instance refreshed. Absent until a read returns it. */
      session: Stored | undefined
      /** Whether other instances can refresh the session. */
      shared: boolean
    }

    /** An event of a wait. */
    type Event = {
      /** The store took the lock for the call, and runs its refresh. */
      type: 'hold.start'
    }

    /** The input of the machine. */
    type Input = {
      /** Whether other instances can refresh the session. */
      shared: boolean
    }

    /** A running machine. */
    type Actor = ActorRefFrom<typeof wait>

    /** A snapshot of the machine. */
    type Snapshot = SnapshotFrom<typeof wait>
  }
}
