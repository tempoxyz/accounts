/**
 * The session of an instance: an XState actor of `machines.session` that holds the session, its
 * status, and the race guard of its changes, and saves the session to the instance's `Store` in the
 * order of its writes.
 * @module
 */
import { Address, Bytes, Hash } from 'ox'
import {
  type Actor as XStateActor,
  assertEvent,
  assign,
  createActor,
  setup,
  waitFor,
} from 'xstate'
import { RequestError, SupersededError } from '../Accounts.js'
import * as Session from '../Session.js'
import type { Store } from '../Store.js'
import * as AccessKeyMeta from './AccessKeyMeta.js'
import * as Api from './Api.js'
import * as Clock from './Clock.js'
import * as Lock from './Lock.js'
import * as SiteStorage from './SiteStorage.js'
import * as StoreValue from './StoreValue.js'
import type * as TempoAccount from './TempoAccount.js'

/** Thrown by the check of a hold after a run of another process skipped the store's lock. */
export class LockBypassedError extends Error {
  override readonly name = 'Session.LockBypassedError'
}

/** How a change yields to others. A sign-out overtakes every change that started before it. */
export type ChangeOptions = {
  /**
   * The chain that the change's request names, such as a prepared passkey sign-in's. Defaults to the
   * instance's chain when the change starts.
   */
  chainId?: number | undefined
  /**
   * Whether the change is a sign-in to a new session that follows the sign-outs here that run as it
   * starts, such as a switch of accounts in one click handler. It applies to sign-outs without
   * `everywhere`. Their emptying of the session then overtakes no such change. The follow ends,
   * and those sign-outs overtake the change as without it, once a sign-out joins them or starts
   * here, or a message of another tab's sign-in or sign-out arrives while they run. Defaults to
   * `false`.
   */
  followsSignOut?: boolean | undefined
  /**
   * The lock hold of an enclosing `exclusive` run. When present, `commit` defers `onSignIn` hooks
   * until after the lock releases so hooks that call other instances sharing the lock do not
   * deadlock waiting for it.
   */
  hold?: Hold | undefined
  /**
   * The read of the stored chain selection that the request waits for. Once it settles, the change
   * starts on the instance's chain then, not at the call.
   */
  loading?: Promise<unknown> | undefined
  /**
   * Whether only the instance holds the session's account, such as an account of another chain than
   * the store's selection. No write of the session holds that account, also a later write, such as
   * a refresh's. Defaults to `false`.
   */
  localAccount?: boolean | undefined
  /**
   * Whether the caller holds `exclusive`, so an expired update's bookkeeping runs without taking the
   * lock again. Defaults to `false`.
   */
  locked?: boolean | undefined
  /**
   * Runs once the store holds the session that `commit` set, before the `onSignIn` hooks. Another
   * instance on the store that waits for the session then waits for no hook that calls it. An error
   * that it throws is ignored. Never runs for a change that fails, that another change overtakes, or
   * whose save fails.
   */
  onSaved?: (() => void) | undefined
  /**
   * Runs synchronously right before `commit` sets a non-empty session in the actor, so subscribers
   * observe any side effect it performs. Any returned promise is awaited beside the commit's store
   * writes, and its rejection is ignored. Runs only when the change is not overtaken.
   */
  onSet?: ((session: Session.Any) => Promise<void> | void) | undefined
  /**
   * Whether the change restores the session of the browser's Tempo ID session, such as
   * `authorize`, which a sign-in that completes first overtakes too.
   */
  restore?: boolean | undefined
  /**
   * The read of the store's refresh token rotations, which the session's `rotations` started beside
   * the read of `sent`. Absent, a change with `sent` starts the read itself.
   */
  rotations?: Promise<readonly Rotation[] | undefined> | undefined
  /**
   * The refresh token that the change sent, which Tempo ID rotates. When a sign-out overtakes the
   * change, the sign-out revokes the change's new tokens, and never this token again.
   */
  sent?: string | undefined
  /**
   * Whether the change is a sign-in that stays in progress until it commits or fails, such as the
   * polls of a device grant. Another context's sign-out that overtakes it runs the sign-out hooks
   * also where the instance holds no session, so a plugin ends the sign-in. Defaults to `false`.
   */
  signIn?: boolean | undefined
  /**
   * Whether the store holds the session that an update commits, such as tokens that a refresh read
   * from the store. The commit of an update then writes nothing, and posts no message. A change
   * without `update`, such as a sign-in, always writes. After a failed write, the commit writes too.
   * Defaults to `false`.
   */
  stored?: boolean | undefined
  /** Native passkey sign-in sets no browser session. Defaults to web. */
  transport?: 'native' | 'web' | undefined
  /**
   * Whether the change updates the current session's tokens, such as a refresh, which any other
   * change overtakes, so an update never writes an earlier user's tokens.
   */
  update?: boolean | undefined
}

/** The locks that a run of `exclusive` holds. */
export type Hold = {
  /**
   * Throws once another process took the store's `lock` over, as the lock file of `Store.file` does
   * after it goes stale. It also throws for a minute after a run of another process whose `lock`
   * rejected, such as after a timeout, since that run sends without the lock. Absent for a store
   * whose `lock` passes no check, such as `Store.redis`. On `Store.file`, a takeover runs the
   * `exclusive` callback again under a new lock file, so the callback repeats its steps before the
   * check, as on `Store.postgres` after another replica took the lease. Its error after a run
   * without the lock runs the callback no second time.
   */
  check?: (() => Promise<void>) | undefined
  /**
   * Whether the run holds the store's own `lock`, which spans every process on a shared store, such
   * as the lock file of `Store.file`. `false` for a store without one, and when it rejected before the run.
   */
  store: boolean
}

/** One refresh token rotation that the store records. */
export type Rotation = {
  /** When the refresh saved the new refresh token, in milliseconds since the epoch. */
  at: number
  /**
   * When the access token of the new refresh token expires, in milliseconds since the epoch. Absent
   * without `to`, and in entries of earlier versions.
   */
  expiresAt?: number | undefined
  /** The SHA-256 digest of the refresh token that the refresh sent. */
  from: string
  /**
   * A random identifier of the record of a pending rotation, so the refresh that wrote it finds it
   * again. Absent with `to`, in the mark of a revoked token, and in entries of earlier versions.
   */
  id?: string | undefined
  /**
   * When the replay window of the sent token started, in milliseconds since the epoch on the clock
   * of the context that recorded it: the record of the first fetch that sent the token, which a
   * refresh that joins the window keeps. Absent with `to`, for a token that no refresh sent, after
   * a refresh that Tempo ID refused with a client error, and in entries of earlier versions.
   */
  sentAt?: number | undefined
  /**
   * The refresh token that replaced it. Absent while the refresh waits for its answer, after a
   * refresh without one, and for a token that a sign-in revoked or a sign-in overtook the refresh of,
   * so no context revokes it again.
   */
  to?: string | undefined
  /** Whether earlier rotations can be missing, since the read before the write failed. */
  truncated?: boolean | undefined
}

/** A replaced session whose revocation has not finished. */
type Replacement = {
  /** Whether a disconnection revoked the refresh token of `session` with the user's others. */
  disconnected: boolean
  /** The replaced session. */
  session: Session.Any
  /** The refresh tokens of the session, and of each later session of the same user here. */
  tokens: Set<string>
}

/** The message that a tab posts to the instance's other tabs after it saves the session. */
type Message = {
  /**
   * Whether Tempo ID answered the sender's logout, which ended the Tempo ID session, in the message
   * that reports its end. Absent after a logout without an answer, which can leave the Tempo ID
   * session, and from tabs of earlier versions, so other tabs keep the signed-out mark then.
   */
  answered?: boolean | undefined
  /**
   * When the tab posted the message, after its save, in milliseconds since the epoch. A sign-in
   * after it in another tab follows the sign-out. Absent from a message that states no time.
   */
  at?: number | undefined
  /** Whether an ordinary sign-out can leave another tab's grant live. */
  cleanup?: boolean | undefined
  /**
   * Whether the sign-out ends the Tempo ID session, whose logout revokes every tab's restore. The
   * logout starts after the message, and Tempo ID can refuse it, so the message ends no session that
   * the store cannot empty, such as another tab's in `Store.memory`.
   */
  everywhere?: boolean | undefined
  /**
   * The ID of the sender's sign-out with `everywhere`, which each of its messages names. Another tab
   * counts its logout once, also when the sign-out empties the store again and names it twice.
   */
  id?: string | undefined
  /**
   * Whether the message reports the end of the sender's logout, which succeeded or received no
   * answer, so it can have revoked every token of the Tempo ID session. Its `at` is the time before
   * the logout.
   */
  logout?: boolean | undefined
  /**
   * The ID of the message, on a page where the sender's store has a `connect`. The instances on that
   * store hear the message through it first, so they skip its copy through the page's channel, and
   * read it as from their own store. The instances on other stores, such as another tab's, receive
   * only that copy.
   */
  nonce?: string | undefined
  /**
   * Whether the message reports that the sender's sign-out with `everywhere` revoked no token of the
   * Tempo ID session: Tempo ID refused its logout, or the sender sent none. Until this message or
   * the end of the logout arrives, other tabs count the logout as one that can have revoked their
   * tokens, since a tab that closes during its logout reports nothing.
   */
  refused?: boolean | undefined
  /** Whether a sign-out saved the session, which other tabs count as a sign-out. */
  signOut: boolean
  /**
   * Whether an update of the sender's session saved it, such as a refresh, which signs no one in or
   * out. Absent from tabs of earlier versions.
   */
  update?: boolean | undefined
}

/** How a change failed. */
export type FailOptions = {
  /**
   * Whether an earlier attempt of the change went unanswered, so Tempo ID may have rotated the
   * refresh token that it sent, whatever the last attempt's error.
   */
  unanswered?: boolean | undefined
  /**
   * Whether the sign-in failed before it sent Tempo ID anything that can start a Tempo ID session,
   * such as at a passkey prompt. An overtaken one then sends no logout, which would end a Tempo ID
   * session that another app started since.
   */
  unsent?: boolean | undefined
}

/**
 * The error of a change that empties the session, such as a refresh that Tempo ID refused after an
 * unanswered attempt. An overtaken change records it as a failure does.
 */
export type Failure = FailOptions & {
  /** The error that ended the change. */
  error: unknown
}

/** The condition of a change's save. */
export type CommitOptions = {
  /**
   * The session that the caller last read from the store. If another context saved another session or
   * emptied the store since, the commit leaves the store as it is, sets that context's session, and
   * throws {@link SupersededError}. Only a store with `update` checks it. Absent, the commit always
   * writes.
   */
  expected?: { session: Session.Any | undefined } | undefined
}

/** What `prepare` decides to write for a pending rotation after reading the store again. */
export type PrepareJoin = {
  /** Whether the replay window already passed, so `prepare` skips the write and aborts the send. */
  abort: boolean
  /** The replay window start on this context's clock, when this refresh joins a window. */
  earlier?: number | undefined
  /** The `sentAt` timestamp to keep in the store, or `undefined` to start a new window now. */
  sentAt?: number | undefined
}

/** Returned by `prepare` when `join` finds the replay window already passed and skips the write. */
export type PrepareAborted = {
  /** Always `true`, indicating `prepare` wrote nothing. */
  aborted: true
  /** The replay window start on this context's clock discovered by `join`, if any. */
  earlier?: number | undefined
}

/** What `prepare` recorded for a refresh's first fetch. */
export type PrepareResult = {
  /**
   * Whether another context can send the same token beside the change: the store held a pending
   * rotation of it at the write, or the record landed in no conditional write.
   */
  contested: boolean
  /** The replay window start on this context's clock discovered by `join`, if any. */
  earlier?: number | undefined
  /** The record, whose `id` names it. */
  entry: Rotation
  /** When this refresh opened its own replay window, in milliseconds since the epoch. */
  openedAt?: number | undefined
}

/**
 * A change to the session. A sign-out overtakes every change that started before it. Any other
 * change overtakes an update, such as a refresh, so an update never writes an earlier user's tokens.
 * Of two sign-ins, the one that commits last wins, as the server's session cookie does.
 */
export type Change = {
  /** Throws {@link SupersededError} if a change that overtakes this one completed, and changes nothing. */
  check: () => Promise<void>
  /**
   * Sets the session, or empties it for `undefined`, and saves it. Throws {@link SupersededError}
   * for a session that a newer change overtook.
   */
  commit: (
    session: Session.Any | undefined,
    failure?: Failure,
    options?: CommitOptions,
  ) => Promise<void>
  /**
   * Rethrows a sign-in's error. A refusal marked `signedIn` empties the session, and revokes its
   * refresh token beside the rejection. An arrow function, which `catch` takes unbound.
   */
  fail: (error: unknown, options?: FailOptions) => Promise<never>
  /** Returns whether a change that overtakes this one completed, without a side effect. */
  overtaken: () => boolean
  /**
   * Ends the registration of a change with `signIn`, such as at an abort of the app's `signal`, so a
   * later sign-out of another context runs no hooks for it. A commit and a failure end it too.
   */
  release: () => void
  /**
   * Returns whether a refusal marked `signedIn` in this instance emptied the session since the change
   * started, without a side effect.
   */
  refused: () => boolean
  /**
   * Records the pending rotation of the refresh token that a change with `sent` sends, at its first
   * fetch, after the client assertion and the DPoP proof, so the replay window starts at the send.
   * Resolves the record, or `undefined` when it wrote none, such as without a store or after
   * another context rotated the token. Rejects when the store cannot record it, so the change sends
   * no request.
   */
  prepare: {
    (options: {
      /**
       * Whether the record lands in a conditional write of the store's `update`, so it never drops
       * a record that another context wrote since the read of the rotations. Defaults to `false`.
       */
      atomic?: boolean | undefined
      /**
       * Decides what the record keeps from the pending rotation of the token that the store holds.
       * Must have no side effects because conditional updates can run it more than once. Present
       * where another context can send or rotate the token without the lock, such as another
       * process on a store without one. The record then reads the rotations again, since that
       * context can record its send or rotation during the client assertion. Takes the place of
       * `sentAt`.
       */
      join: (entry: Rotation | undefined) => PrepareJoin
    }): Promise<PrepareAborted | PrepareResult | undefined>
    (options?: {
      /**
       * Whether the record lands in a conditional write of the store's `update`, so it never drops
       * a record that another context wrote since the read of the rotations. Defaults to `false`.
       */
      atomic?: boolean | undefined
      /**
       * The start of the replay window that another refresh's sends of the token opened, as the
       * store holds it, which the record keeps. Absent, the record starts its own window now.
       */
      sentAt?: number | undefined
    }): Promise<PrepareResult | undefined>
  }
  /**
   * Removes the start of the replay window from the pending rotation that `prepare` recorded, after
   * a refresh whose attempts rotated nothing, since Tempo ID refused each with a client error. A
   * later refresh of the token then starts its own window. Rejects when the write fails.
   */
  unsent: () => Promise<void>
  /**
   * Removes the record of `prepare` while the store holds it, for a change that sends no request:
   * in a conditional write when the store exposes `update`, or directly on a local store or a
   * browser store serialized by Web Locks. The record stays on other stores without `update`, when
   * `prepare` replaced another context's pending record, and after a failed write. Never rejects.
   */
  withdraw: () => Promise<void>
}

/**
 * Creates the session of an instance. Without `enabled`, the session holds nothing, and each change
 * only runs its checks. With a `store`, the session saves to it, under `name`.
 */
export function create(options: create.Options): create.ReturnType {
  const {
    chainId,
    enabled,
    loadChain,
    name,
    onEmptied,
    onMoved,
    onSignIn,
    onSignOut,
    onUnanswered,
    signOut,
    store,
  } = options

  // The accounts that a change with `localAccount` committed, which no write holds. A later change
  // that keeps the same account, such as a refresh, keeps it out of the store too.
  const localAccounts = new WeakSet<object>()
  const writes = store
    ? queue(store, {
        get getFn() {
          return options.getFn
        },
        guest: options.guest === true,
        local: localAccounts,
      })
    : undefined
  // The lock of `exclusive` without Web Locks, for a store without a `lock` of its own.
  // The store's `lock` runs with the store as its receiver, as its other members do.
  const lock: NonNullable<Store['lock']> = store?.lock
    ? (name, fn) => store.lock!(name, fn)
    : Lock.create()
  // The lock in memory of `exclusive` without Web Locks, for a store with a `lock` of its own. It
  // orders the runs of the instance first, and holds a run alone if the store's lock rejects.
  const fallback = store?.lock ? Lock.create() : undefined
  // A browser's tabs and workers share the store, so each saved change tells the instance's other
  // tabs and workers, which read the store again. Another tab's sign-out then empties this one's
  // session at once, and its access key stops signing. A worker has no `document`, and the default
  // store, IndexedDB, has no `connect`, so a worker hears a sign-out only through the channel.
  const channel =
    enabled &&
    writes &&
    (typeof document !== 'undefined' || 'WorkerGlobalScope' in globalThis) &&
    typeof BroadcastChannel !== 'undefined'
      ? new BroadcastChannel(`${name}:session`)
      : undefined
  // The other tabs' logouts that counted, by ID: whether their end arrived, whether their refusal
  // counted, and the count of other tabs' logouts once each started.
  const remotes = new Map<
    string,
    { ended: boolean; refused: boolean; remote: number }
  >()
  // The IDs of the messages that the store's `connect` delivered on a page, whose copies the page's
  // channel delivers in a later task. Each copy drops its ID.
  const heard = new Set<string>()
  /**
   * Adopts the session of the sign-in that a sign-out here deferred, once that sign-out ended and
   * the outcome of each logout since allows it.
   */
  function adoptDeferred() {
    if (!actor) return
    const deferred = machines.deferredSignIn(actor.getSnapshot(), {
      starts: [...remotes.values()],
    })
    if (!deferred) return
    if (deferred.settled) actor.send({ type: 'signIn.settle' })
    // As for an immediate adoption, a store failure leaves the session unchanged.
    void exclusive(() => adopt({ revoked: deferred.revoked, signOut: false }), {
      local: true,
    })
      .then((hooks) => hooks?.())
      .catch(() => undefined)
  }
  // A sign-out applies at once, since the tab that signs out holds the lock through its logout
  // request, unless this instance runs a refresh. The refresh then reads the sign-out from the
  // store, and revokes its new tokens. Any other change waits for the lock. It then follows a
  // sign-out that asked for the lock first.
  const receive = (data: unknown, connected?: boolean) => {
    const message = data as Message | undefined
    // The store's `connect` delivers in a microtask, before the page's channel delivers its copy.
    const nonce = message?.nonce
    if (connected && nonce !== undefined) heard.add(nonce)
    else if (nonce !== undefined && heard.delete(nonce)) return
    // An end whose start never arrived, such as before this instance existed, ends no other logout.
    const ending = message?.logout ? remotes.get(message.id ?? '') : undefined
    if (ending) ending.ended = true
    /** Returns whether the start or the refusal of the message's logout counts, and records it. */
    const tally = (refused: boolean) => {
      const id = message?.id
      const entry = id === undefined ? undefined : remotes.get(id)
      const counts = machines.tallies({ id, refused, seen: entry?.refused })
      // A start counts as the next logout of other tabs, which the event after the call counts.
      const remote = (actor?.getSnapshot().context.logouts.remote ?? 0) + 1
      if (counts && id !== undefined)
        remotes.set(id, {
          ended: entry?.ended ?? false,
          refused,
          remote: entry?.remote ?? remote,
        })
      return counts
    }
    // A refusal changes no session, so it needs no read of the store.
    if (message?.refused) {
      if (tally(true)) actor?.send({ type: 'logout.remote_refuse' })
      adoptDeferred()
      return
    }
    const options = {
      answered: message?.answered === true,
      at: message?.at,
      cleanup: message?.cleanup === true,
      connected,
      everywhere: message?.everywhere === true,
      logout: message?.logout === true,
      signOut: message?.signOut === true,
    }
    const update = message?.update === true && !options.signOut
    const signIn = !options.signOut && !options.logout && !update
    // A sign-out here skips the adoption of the message, and reads the store again itself. The
    // message still ends the follow of the sign-ins that started during that sign-out.
    const signingOut = actor?.getSnapshot().context.signingOut !== undefined
    if (
      signingOut &&
      machines.interrupts({
        connected,
        connects: post !== undefined,
        everywhere: options.everywhere,
        local: store?.local,
        logout: options.logout,
        update,
      })
    ) {
      actor?.send({ type: 'signOut.interrupt' })
      // Another context can save its sign-in after the sign-out here read the store, so the adoption
      // of that sign-in waits for the end of the sign-out.
      if (signIn) actor?.send({ type: 'signIn.defer' })
    }
    // Another tab's logout revokes the tokens of this tab's restore, as this tab's own does. Its end
    // or its refusal follows in a later message.
    if (options.logout) {
      actor?.send({ type: 'logout.remote_end' })
      adoptDeferred()
    } else if (options.everywhere && tally(false))
      actor?.send({ type: 'logout.remote' })
    if (signIn) {
      if (signingOut) return
      // The adoption below reads the store's latest session, so it serves a deferred one too.
      actor?.send({ type: 'signIn.settle' })
    }
    // The plugins' hooks run after the lock releases, since a hook that takes the lock, such as
    // through `exclusive`, would otherwise wait for itself.
    void (async () => {
      // An adoption sends no request, and the message came from a context that the Web Lock spans,
      // so it waits for no lock of other processes, such as the lock of `Store.postgres`.
      const hooks = await ((options.signOut || options.logout) &&
      (actor?.getSnapshot().context.exclusives ?? 0) === 0
        ? adopt(options)
        : exclusive(() => adopt(options), { local: true }))
      await hooks?.()
    })().catch(() => undefined)
  }
  // The instance keeps its listener alive through the connection. The browser keeps the channel
  // alive while it has a listener, so the channel must not hold the connection back.
  const connection = channel && { channel, receive }
  if (connection) {
    if (typeof WeakRef === 'function')
      listen(connection.channel, { ref: new WeakRef(connection) })
    else
      connection.channel.onmessage = (event: MessageEvent<Message>) =>
        receive(event.data)
  }
  // Other instances in the process on the same store hear each saved change directly, so one
  // instance's sign-out empties the others' sessions at once, as across tabs. On a page, they skip
  // the copy of the page's channel, so they tell a message of their own store from another tab's,
  // whose store can hold only that tab's session, such as `Store.memory`. The store holds `receive`
  // weakly, and the `post` that it returns holds `receive` while the instance lives.
  const post = enabled
    ? store?.connect?.(name, (data) => receive(data, true))
    : undefined
  /** Posts `message` to the instance's other tabs, and to the other instances on the store. */
  const broadcast = (message: Message) => {
    // A page outside a secure context, such as one on `http:`, has no `randomUUID`.
    const sent =
      connection && post
        ? {
            ...message,
            nonce: crypto.randomUUID?.() ?? Bytes.toHex(Bytes.random(16)),
          }
        : message
    connection?.channel.postMessage(sent)
    post?.(sent)
  }
  const actor = enabled
    ? createActor(
        machines.session.provide({
          actions: {
            // Runs after the last tracked read settles without loading the session, so a
            // subscription that deferred its initial load never stays on `pending`.
            resume: () => {
              void load({ expired: 'show' }).catch(() => undefined)
            },
            // The write enqueues during the event, so a `flush` right after it awaits the write.
            // The message names a sign-out, which other tabs count as one. Another empty write,
            // such as a renewal of an expired session, empties their session as `set` does.
            save: (args) => {
              const signOut = args.event.type.startsWith('signOut')
              // Only a sign-out's save names its logout. Another save during it, such as a sign-in's,
              // ends no Tempo ID session.
              const everywhere = signOut && args.context.signingOut?.everywhere
              const id =
                everywhere &&
                (args.event.type === 'signOut' ||
                  args.event.type === 'signOut.empty')
                  ? args.event.logout
                  : undefined
              const update =
                args.event.type === 'set' &&
                args.event.update === true &&
                !!args.context.session
              const expected =
                args.event.type === 'set' ? args.event.expected : undefined
              writes
                ?.save(name, args.context.session, args.context.grant.id, {
                  expected,
                })
                .then((landed) => {
                  // The context whose save the store keeps posts its own message.
                  if (!landed) return
                  const cleanup =
                    (args.event.type === 'signOut' ||
                      args.event.type === 'signOut.empty') &&
                    args.event.cleanup
                  broadcast({
                    at: Date.now(),
                    cleanup,
                    everywhere,
                    id,
                    signOut,
                    update,
                  })
                })
                .catch(() => undefined)
            },
          },
          delays: {
            // `signedIn` holds a session, so the fallback never applies.
            expiry: (args) =>
              args.context.session
                ? Math.max(
                    machines.expiresAt(args.context.session) - Date.now(),
                    0,
                  )
                : Infinity,
          },
        }),
        { clock },
      ).start()
    : undefined

  // When the instance's session last changed, such as at a read of the store, in milliseconds since
  // the epoch. A sign-in's revocation of the session that it replaces reads it.
  let obtained = 0
  // When a sign-in last committed a session, in milliseconds since the epoch. A refresh and a restore
  // keep it, since another tab's logout that starts after either still revokes their tokens.
  let signedIn = 0
  // The count of other tabs' logouts when the instance's session last changed. A later logout ended
  // the Tempo ID session of that session, and revoked its tokens.
  let obtainedLogouts = 0
  // The count of the ends of other tabs' logouts when the instance's session last changed.
  let obtainedEnded = 0
  // The ends of other tabs' logouts that signed the instance out: when each logout started, and the
  // count of sign-outs with it. A sign-in that started after such a logout follows it, so that
  // sign-out overtakes no such sign-in.
  const remoteEnds: { at: number; signOuts: number }[] = []
  // The replaced sessions whose revocation has not finished. Each entry holds the refresh tokens of
  // the session's user since then, so a disconnection of any of them marks the entry.
  const replacements = new Set<Replacement>()
  // The revocations of replaced sessions that wait for the next sign-out, by refresh token. Each found
  // a stored session that another context may not adopt, or an empty store with no sign-out here yet,
  // which can be a stale read.
  const undecided = new Map<string, () => Promise<void>>()
  let signOuts = actor?.getSnapshot().context.signOuts
  actor?.subscribe((snapshot) => {
    // A sign-out here takes the lock first, so it waits for none of these revocations.
    if (snapshot.context.signingOut) return
    if (snapshot.context.signOuts === signOuts) return
    signOuts = snapshot.context.signOuts
    const runs = [...undecided.values()]
    undecided.clear()
    // Each run waits for the lock, and rejects nothing.
    for (const run of runs) void run()
  })
  let held = actor?.getSnapshot().context.session
  actor?.subscribe((snapshot) => {
    if (snapshot.context.session === held) return
    held = snapshot.context.session
    obtained = Date.now()
    obtainedLogouts = snapshot.context.logouts.remote
    obtainedEnded = snapshot.context.logouts.ended
    for (const replacement of replacements)
      if (held?.refreshToken && Session.same(held, replacement.session))
        replacement.tokens.add(held.refreshToken)
  })

  /** Returns the machine's context. */
  const context = () => actor!.getSnapshot().context

  /** Runs `onSignIn` hooks while tracking active runs in the session machine. */
  async function runSignIn(session: Session.Any) {
    if (!onSignIn) return
    actor?.send({ type: 'signInHooks.start' })
    try {
      await onSignIn(session)
    } finally {
      actor?.send({ type: 'signInHooks.end' })
    }
  }

  /**
   * Returns the `load` event, with whether the held session's access key holds, read from the clock
   * here, since the machine reads no clock.
   */
  function loadedEvent() {
    const held = context().session
    return {
      type: 'load',
      valid: !!held && !Session.expired(held),
    } as const
  }

  // The read of `replaceLapsed` in progress, and the version it started at, which a load at the same
  // version shares.
  let lapsed: { run: Promise<void>; version: number } | undefined
  // When the latest read of the store that the instance took in started, by `performance.now()`, so a
  // `reload` after a read of the same call reads nothing more. Other reads, such as a revocation's,
  // only compare the stored session, so they leave it.
  let reconciled = Number.NEGATIVE_INFINITY
  // The run of `load` in progress that empties an expired session under the lock, and that session,
  // which an overlapping load of the same session shares.
  let emptying: { run: Promise<unknown>; session: Session.Any } | undefined
  // Deferred `onSignIn` hooks collected per active `exclusive` hold, run once the lock releases.
  const deferred = new WeakMap<Hold, Array<() => Promise<void>>>()
  // The write of the signed-out mark in progress, which the next one waits for.
  let markWrite: Promise<void> | undefined
  // The read of `signedOut` in progress for a marked instance, which overlapping calls share.
  let marking: Promise<void> | undefined
  // The last mark of a run without the store's lock that a hold read, and when this instance first
  // read it, in milliseconds since the epoch.
  let observed: { at: number; value: unknown } | undefined
  /**
   * Reads the store while the instance holds no session and keeps an expired session for the next
   * authorization. A valid stored session becomes the session. An expired one that another context
   * saved since replaces the kept session, and its refresh token is revoked in the background. The
   * read takes no lock, so a renewal waits for no revocation, and a change during the read stays.
   * A load that a read in progress at the same version, or an authorization that read the store
   * already, covers reads nothing more, as {`link machines.checked} decides.
   */
  async function replaceLapsed() {
    if (!actor) return
    const started = context().version
    if (lapsed?.version === started) return await lapsed.run
    if (machines.checked(context())) return
    const run = replace(started).finally(() => {
      if (lapsed?.run === run) lapsed = undefined
    })
    lapsed = { run, version: started }
    return await run
  }

  /** Runs the read of {`link replaceLapsed} that started at version `started`. */
  async function replace(started: number) {
    const at = Clock.now()
    let read: 'failed' | 'succeeded' = 'succeeded'
    const record = await readRecord({
      onError() {
        read = 'failed'
      },
    })
    const stored = record?.session
    // Another user's session, or the same user's for another Tempo Account, valid or expired, is a
    // sign-in, which overtakes a restore that started before it, as in another tab's message.
    const signIn = machines.switches({ current: context().renewing, stored })
    if (context().version !== started) return
    if (read === 'succeeded') reconciled = Math.max(reconciled, at)
    // The authorizations in progress read the store, so their later loads read it no more.
    actor!.send({ type: 'lapsed.checked' })
    if (!writes || !stored) return
    // A valid stored session becomes the session from this read, as `reload` adopts one, with no
    // second read of the store.
    if (!Session.expired(stored)) {
      // After a failed write, the store can hold this instance's earlier copy, so only a session
      // newer than the kept one becomes the session, as `reload` decides.
      const failed = writes.failed()
      if (
        machines.replaces({
          current: failed ? context().renewing : undefined,
          failed,
          stored,
        })
      ) {
        actor!.send({
          grantId: record?.grantId,
          session: stored,
          signIn,
          type: 'adopt',
        })
        // The plugins' hooks run for a session that the instance adopts in place of none, as for
        // another tab's message. They run beside the load, since a caller of the load can hold the
        // lock that a hook takes.
        void runSignIn(stored).catch(() => undefined)
      }
      return
    }
    // After a failed write, the store can hold this instance's earlier copy, whose refresh token
    // rotated since, so only a newer session than the kept one replaces it, as `reload` decides.
    if (
      stored.accessToken === context().renewing?.accessToken ||
      !machines.replaces({
        current: context().renewing,
        failed: writes.failed(),
        stored,
      })
    )
      return
    // The store already holds it, so the instance adopts it without a write.
    actor!.send({
      grantId: record?.grantId,
      renewing: stored,
      session: undefined,
      signIn,
      type: 'adopt',
    })
    actor!.send({ type: 'lapsed.checked' })
    // The revocation reads the store under the lock, and skips a token that another context rotated.
    void revokeExpired(stored)
  }

  /** Sets the session, and counts the change. */
  function set(
    session: Session.Any | undefined,
    options: {
      expected?: CommitOptions['expected']
      grant?: machines.session.Context['grant'] | undefined
      renewing?: Session.Any | undefined
      saved?: boolean | undefined
      signIn?: boolean
      update?: boolean | undefined
    } = {},
  ) {
    actor?.send({
      expected: options.expected,
      grant: options.grant,
      renewing: options.renewing,
      saved: options.saved,
      session,
      signIn: options.signIn,
      type: 'set',
      update: options.update,
    })
  }

  // The read of the stored session, which every `load` shares, until one succeeds. `'read'` once one
  // succeeded.
  let hydrating:
    | Promise<Awaited<ReturnType<typeof readRecord>>>
    | 'read'
    | undefined
  // The record of the latest read of `hydrating`, and whether the chain selection loaded. It settles
  // before the load of the module that rebuilds the session's account, and `expiring` reads the
  // expiry at its call.
  let lapsing:
    | Promise<{ loaded: boolean; record: Saved | null | undefined } | undefined>
    | undefined
  // The failed read of a `preload` that no `hydrate` took, such as after a restore hook threw. The
  // next `preload` reads again in its place.
  let unclaimed: Promise<Awaited<ReturnType<typeof readRecord>>> | undefined
  // The run of the latest sign-out, which a call that joins it returns, and the next one follows.
  // The machine's `signingOut` decides whether a sign-out runs. This holds only its promise, which
  // resolves with the sign-in page of its logout.
  let latest: Promise<string | undefined> | undefined
  // The page that the latest sign-out's sign-in page returns to.
  let latestReturnTo: string | undefined
  // The signed-out mark of an instance without a session, which runs no machine and holds no store.
  // An instance with a session holds the mark in the machine's `marked`.
  let markedLocal = false
  // The sign-ins in progress, by the check of whether a sign-out overtook each. Another context's
  // sign-out that overtakes one runs the hooks also where the instance holds no session, so a plugin
  // ends its sign-in, such as the polls of a device grant.
  const signIns = new Set<() => boolean>()

  /** Returns whether this instance holds the signed-out mark, in its machine or without one. */
  function holdsMark() {
    return actor ? context().marked : markedLocal
  }

  /**
   * Resolves whether the stored chain selection loaded, which a selection of the session's access
   * key needs. Once it loaded, the shared read sends nothing more. A failed read resolves `false`.
   */
  function chainLoaded() {
    return (loadChain?.() ?? Promise.resolve()).then(
      () => true,
      () => false,
    )
  }

  /**
   * Starts the read of {@link hydrate}, or returns the one in progress. A failed read stays until a
   * `hydrate` or the next `preload` takes it, so a `preload` beside a restore makes the restore's
   * `load` read nothing more, and a later read tries again. Resolves with the stored session and its
   * grant, before the selection of the instance's chain.
   */
  function startHydrate(
    actor: machines.session.Actor,
    writes: ReturnType<typeof queue>,
    onRead?: () => void,
  ): Promise<Awaited<ReturnType<typeof readRecord>>> {
    if (hydrating === 'read') return Promise.resolve(undefined)
    if (hydrating) return hydrating
    // After a change, such as a sign-in, `hydrate` keeps the instance's newer session, so a read
    // that starts then sets nothing, and none runs.
    if (actor.getSnapshot().context.version > 0) {
      hydrating = 'read'
      return Promise.resolve(undefined)
    }
    hydrating = (async () => {
      const at = Clock.now()
      // The stored chain selection loads beside the session, so the session selects the access
      // key of the instance's chain. After a failed read of the selection, the chain can still
      // change, so the session stays as the store holds it.
      const reading = writes.storage.read(name)
      const selecting = chainLoaded()
      lapsing = Promise.all([reading, selecting])
        .then(([record, loaded]) => ({ loaded, record }))
        .catch(() => undefined)
      const [read, loaded] = await Promise.all([
        reading.then(
          (value) => ({ value }),
          (error: unknown) => {
            // An entry without valid JSON, such as after a partial write, fails at each read, and
            // only the next save replaces it.
            if (error instanceof StoreValue.InvalidValueError) return undefined
            throw error
          },
        ),
        selecting,
      ])
      // A failed load of the account's module says nothing about the record, so it rejects as a
      // failed read of the store does. A record that the library cannot decode holds no session, as
      // before any save, and the next read tries again.
      const module = await writes.storage.load(read?.value)
      const stored = (() => {
        if (!read) return 'undecodable' as const
        try {
          return writes.storage.decode(read.value, module)
        } catch {
          return 'undecodable' as const
        }
      })()
      if (stored === 'undecodable') {
        hydrating = undefined
        return undefined
      }
      const session = loaded
        ? selected(stored?.session, { chainId: chainId() })
        : stored?.session
      const expired = session !== undefined && Session.expired(session)
      actor.send({
        expired,
        grantId: stored?.grantId,
        session,
        type: 'hydrate',
      })
      // A change since the start, such as a sign-in, kept the read out.
      if (context().version === 0) reconciled = Math.max(reconciled, at)
      hydrating = 'read'
      return stored
    })()
    onRead?.()
    return hydrating
  }

  /**
   * Reads the stored session once. Every read of the session before a change awaits it. A failed
   * read leaves the session unread, so the next read of the session tries again. It rejects with
   * the store's error before any change sets a session, and resolves `undefined` after one. Returns
   * the stored session and its grant when the call awaited the read, which then holds the store's
   * latest copy, or `undefined` otherwise.
   */
  async function hydrate(onRead?: () => void): Promise<
    | {
        grantId: string | undefined
        stored: Session.Any | undefined
      }
    | undefined
  > {
    if (!actor) return undefined
    if (!writes) return undefined
    if (hydrating === 'read') return undefined
    const attempt = startHydrate(actor, writes, onRead)
    return await attempt.then(
      (record) => ({ grantId: record?.grantId, stored: record?.session }),
      (error: unknown) => {
        if (hydrating === attempt) hydrating = undefined
        if (unclaimed === attempt) unclaimed = undefined
        // A change since the start, such as a sign-in, set the session that the read would set.
        if (context().version > 0) return undefined
        throw error
      },
    )
  }

  /**
   * Runs `fn` while no other run of the session's `exclusive` does. A browser's tabs share the
   * session through its store, so their Web Lock spans them. A shared store with a `lock` of its
   * own, such as `Store.redis`, spans other processes too, so the run also holds that lock. `fn`
   * receives whether it holds the store's own lock, and the lock's check. A run without `counted` saves no
   * session, so another tab's sign-out applies at once beside it. A run with `local` holds only the Web
   * Lock, where Web Locks exist.
   */
  function exclusive<value>(
    fn: (hold: Hold) => Promise<value>,
    options: {
      counted?: boolean | undefined
      local?: boolean | undefined
    } = {},
  ): Promise<value> {
    const locks = SiteStorage.locks()
    const counts = options.counted !== false
    let hooks: Array<() => Promise<void>> | undefined
    let entered = false
    /** Returns the run of `fn` that holds `hold`. */
    const counted = (hold: Hold) => async () => {
      const collected: Array<() => Promise<void>> = []
      deferred.set(hold, collected)
      if (counts) {
        entered = true
        actor?.send({ type: 'exclusive.start' })
      }
      try {
        const result = await fn(hold)
        if (collected.length > 0) hooks = collected
        return result
      } finally {
        deferred.delete(hold)
        if (entered && !hooks) {
          entered = false
          actor?.send({ type: 'exclusive.end' })
        }
      }
    }
    /** Runs deferred `onSignIn` hooks after the lock releases, keeping `exclusives` active on this instance. */
    async function finish(pending: Promise<value>): Promise<value> {
      try {
        const result = await pending
        if (hooks) for (const hook of hooks) await hook().catch(() => undefined)
        return result
      } finally {
        if (entered) {
          entered = false
          actor?.send({ type: 'exclusive.end' })
        }
      }
    }
    const unheld = counted({ store: false })
    // A run whose store lock rejected, such as after a timeout, can send the refresh token beside
    // the lock's holder. It marks the store first, so the holder's check throws for
    // `bypassWindow`, and the holder's refusal of the token is not final.
    const marker = `${name}:bypassed`
    // A failed mark keeps the run. A refresh records its pending rotation before its send, and that
    // record keeps the holder's refusal open without the mark.
    const bypass = async () => {
      const at = Date.now()
      await store
        ?.setItem(
          marker,
          at + crypto.getRandomValues(new Uint32Array(1))[0]! / 2 ** 32,
          { expiresAt: at + markLife },
        )
        .catch(() => undefined)
      return await unheld()
    }
    /**
     * Runs `fn` under the store's lock, whose check also throws after a `bypass` since the hold
     * started, or within `bypassWindow` after this instance first read the mark.
     */
    const held = (check?: () => Promise<void>) => {
      // Each mark is a unique value: its writer's time plus a random fraction of a millisecond, which
      // the check of an earlier release reads as a time too. The check measures its age on this
      // instance's clock only,
      // from the first read of the value. The read runs beside `fn`, so it adds no round trip, and
      // a mark written after the lease but before the read is new to the instance. A failed read
      // makes the check throw.
      const started =
        check &&
        Promise.resolve(store?.getItem(marker)).then(
          (value) => {
            if (value !== undefined && observed?.value !== value)
              observed = { at: Date.now(), value }
            return { value }
          },
          () => undefined,
        )
      return counted({
        check:
          check &&
          (async () => {
            // The reads of the mark run beside the check of the lock, so the check takes one round
            // trip. The error of the lock's check comes first, so its lock can run `fn` again.
            const reads = Promise.all([started, store?.getItem(marker)]).then(
              (values) => ({ values }),
              (error: unknown) => ({ error }),
            )
            await check()
            const read = await reads
            if ('error' in read) throw read.error
            const [initial, value] = read.values
            if (initial === undefined || initial.value !== value)
              throw new LockBypassedError()
            if (
              value !== undefined &&
              (observed?.value !== value ||
                Date.now() - observed.at < bypassWindow)
            )
              throw new LockBypassedError()
          }),
        store: true,
      })()
    }
    // The store's lock takes a name apart from the Web Lock's, so a store that locks with Web Locks
    // never waits for the lock that its caller holds.
    const key = `${name}:store`
    // Without Web Locks, such as in React Native, the store's lock serializes the runs of every
    // instance on the store, so two instances rotate its refresh token once. If the store's lock
    // rejects before the run, such as a folder that refuses the lock file, the run holds the lock
    // in memory alone, so a sign-out still revokes its tokens. An error of `fn` rejects.
    if (!locks && fallback)
      return finish(
        fallback(key, async () => {
          let started = false
          const run = (check?: () => Promise<void>) => {
            started = true
            return held(check)
          }
          return await lock(key, run).catch((error: unknown) => {
            if (started) throw error
            return bypass()
          })
        }),
      )
    // Without a `lock` of the store's own, the lock in memory orders only this process's runs.
    if (!locks) return finish(lock(key, unheld))
    // A local store's lock orders callers across a change in the page's access to Web Locks.
    if (!store?.lock || (options.local && !store.local))
      return finish(locks.request(`${name}:exclusive`, unheld))
    // Web Locks span one browser or one Node process only, so a shared store's own lock, such as
    // `Store.redis`'s, also serializes the runs of other processes, which then rotate its refresh
    // token once. The Web Lock orders the runs within the process first, so they wait in order.
    // If the store's lock rejects before the run, such as a Redis that refuses writes, the run
    // holds the Web Lock alone, so a sign-out still revokes its tokens. An error of `fn` rejects.
    return finish(
      locks.request(`${name}:exclusive`, async () => {
        let started = false
        const run = (check?: () => Promise<void>) => {
          started = true
          return held(check)
        }
        return await lock(key, run).catch((error: unknown) => {
          if (started) throw error
          return bypass()
        })
      }),
    )
  }

  /**
   * Reads the stored session again, and sets it when it is newer than the instance's: another tab's
   * sign-out, another user's sign-in, or the same user's later tokens. An earlier copy, such as one
   * that a failed save left behind, never replaces the session. It writes nothing to the store.
   * With `options.hooks`, an adoption that `machines.signsIn` counts runs the plugins' hooks. An
   * adoption revokes the refresh token that it drops, as {@link revokeDropped} describes. A read
   * that the instance took in, and that started since `options.since`, covers the reload.
   */
  async function reload(
    options: {
      hooks?: boolean | ((session: Session.Any) => boolean) | undefined
      onStored?: ((session: Session.Any | undefined) => void) | undefined
      rotations?: Promise<readonly Rotation[] | undefined> | undefined
      since?: number | undefined
    } = {},
  ) {
    if (!actor) return undefined
    if (options.since !== undefined && reconciled > options.since)
      return context().session
    // The first read of the store, such as a page's preload beside its restore, holds the store's
    // latest copy, so the reload reads nothing more. A change before it keeps the second read.
    const hydrated = await hydrate().catch(() => undefined)
    if (hydrated && context().version === 0) {
      options.onStored?.(hydrated.stored)
      return context().session
    }
    if (!writes) return context().session
    // A failed write fails only its own change. The store then holds an earlier copy, or a newer
    // one that another tab saved since, so only the same user's later tokens replace the session.
    // A sign-out here during the wait empties the session before its empty write reaches the store,
    // so the reload waits for that write too. The read then never returns the ended session.
    const started = await flushed()
    const at = Clock.now()
    const [read, loaded] = await Promise.all([
      writes.storage.getItem(name),
      chainLoaded(),
    ])
    const stored = read?.session
    options.onStored?.(stored)
    const current = context().session
    // A change in this instance during the read, such as a sign-in, is newer than what it read. A
    // sign-out in progress here reads the store again under the lock, and ends a session that
    // another context saved after it, such as another tab's refresh of the session that ends.
    if (!machines.reloadable({ current: context(), version: started }))
      return current
    reconciled = Math.max(reconciled, at)
    const adopt = (() => {
      // The store keeps a session that a refusal ended until the end takes the lock, so a reload
      // before it never sets the session again.
      if (machines.refusing({ context: context(), stored })) return false
      // A stored session whose access key expired never replaces a session whose access key holds,
      // or none, such as after a read that failed first. `load` adopts one only in place of an
      // expired session, and empties it.
      if (
        stored &&
        Session.expired(stored) &&
        !(current && Session.expired(current))
      )
        return false
      return machines.replaces({
        current,
        failed: writes.failed(),
        stored,
      })
    })()
    // Another context's sign-in of another user, or of another Tempo Account, overtakes a restore,
    // as a sign-in here does. A session where this instance holds none can be another tab's restore
    // of the same user. The store holds the session already, so the instance writes nothing, which
    // would overwrite a later refresh in another tab with its rotated token.
    if (!adopt) return current
    const since = obtained
    const logouts = { ended: obtainedEnded, remote: obtainedLogouts }
    const grantId = context().grant.id
    // A lapsed session showed no sign-in here, so a session that replaces it runs the hooks.
    const hidden = machines.lapsed(actor.getSnapshot())
    const session_ = machines.arranged({
      chainId: loaded ? chainId() : undefined,
      current,
      stored,
    })
    actor.send({
      grantId: read?.grantId,
      renewing: machines.renews({
        current,
        expired: !!current && Session.expired(current),
        stored,
      }),
      session: session_,
      signIn: machines.switches({ current, stored: session_ }),
      type: 'adopt',
    })
    revokeDropped(current, {
      grantId,
      obtained: logouts,
      read: options.rotations,
      since,
    })
    // The plugins' hooks run as for another tab's message, only for a caller that commits no session
    // after the reload, since a commit runs them too. They run beside the reload, since a caller of
    // the reload can hold the lock that a hook takes.
    const session = context().session
    // A session whose access key expired is no sign-in, as `adopt` decides, so the lapsed session
    // that it replaces still counts as the same user's.
    const revived = hidden && !!session && !Session.expired(session)
    const hooks =
      typeof options.hooks === 'function'
        ? !!session && options.hooks(session)
        : options.hooks
    if (
      hooks &&
      machines.signsIn({ current: revived ? undefined : current, session })
    )
      void runSignIn(session!).catch(() => undefined)
    // Another context's sign-out emptied the session. Its message then finds no session here, so the
    // reload runs the sign-out hooks. An expired session that the reload keeps for its renewal is no
    // sign-out.
    if (
      machines.endsOnReload({
        current,
        renewing: context().renewing,
        session,
      })
    )
      void (async () => onSignOut?.())().catch(() => undefined)
    return session
  }

  /**
   * Sets the session that another tab saved, without a write, since the store already holds it. A
   * failed read, an expired copy, or a change in this instance during the read changes nothing.
   * Another tab's sign-out overtakes every change that started before it, as a sign-out here does,
   * also a restore that holds no session yet. The plugins' hooks run for another tab's sign-out, and
   * for its sign-in where this instance held no session or another user's. Returns the run of those
   * hooks, which the caller starts once it holds no lock. An adoption revokes the refresh token that
   * it drops, as {@link revokeDropped} describes.
   */
  async function adopt(options: {
    /**
     * Whether Tempo ID answered the logout whose end the message reports, which ended the Tempo ID
     * session, so the sign-out leaves no mark.
     */
    answered?: boolean | undefined
    /** When the other tab posted its message, in milliseconds since the epoch. */
    at?: number | undefined
    /** Whether the sender requests cleanup of a grant that its sign-out missed. */
    cleanup?: boolean | undefined
    /**
     * Whether the message came through the store's `connect`, from an instance on the same store. The
     * store then holds that instance's values too, so it counts as shared, not local.
     */
    connected?: boolean | undefined
    /**
     * Whether another tab's sign-out ends the Tempo ID session too. Without it, the sign-out marks
     * the store signed out, so this instance holds the mark too.
     */
    everywhere?: boolean | undefined
    /**
     * Whether the message reports the end of another tab's logout, which succeeded or received no
     * answer. It saved no session, so it ends at most this instance's session.
     */
    logout?: boolean | undefined
    /**
     * Whether a stored signed-out mark, or the mark of a logout in progress, keeps the stored
     * session out, as for a read of `signedOut`. Another context's sign-out sets its mark before it
     * empties the session.
     */
    marked?: boolean | undefined
    /**
     * Whether a logout can have revoked the tokens of the stored session, so only a session without
     * tokens, such as the `local` plugin's, replaces the instance's.
     */
    revoked?: boolean | undefined
    signOut: boolean
  }): Promise<(() => Promise<void>) | undefined> {
    // A sign-out in progress here reads the store again under the lock. The message of a sign-in,
    // which can save after that read, waits for the end of the sign-out before it reaches here.
    if (!actor || !writes || context().signingOut) return undefined
    // The first read of the store that the message starts follows the save that the message
    // reports, so it holds the store's latest copy, and the adoption reads nothing more. A read that
    // started before the message can predate that save, so the adoption reads the store again, as
    // after a change here.
    const joined = hydrating !== undefined
    const hydrated = await hydrate().catch(() => undefined)
    const first = joined ? undefined : hydrated
    await writes.flush().catch(() => undefined)
    const started = context().version
    // Another context's refresh rotates the held refresh token into the session that it saved. The
    // rotations, read beside the session, show that the drop revokes nothing, so the adoption takes
    // no lock and reads nothing more. A sign-out drops no token, and an instance without a refresh
    // token has none to drop.
    const listed =
      !options.signOut && !options.logout && context().session?.refreshToken
        ? rotations.read()
        : undefined
    const [read, loaded, marked] = await Promise.all([
      first && started === 0
        ? first
        : (async () => writes.storage.getItem(name))().then(
            (value) => ({ grantId: value?.grantId, stored: value?.session }),
            () => undefined,
          ),
      chainLoaded(),
      options.marked
        ? Promise.all(
            [`${name}:signed-out`, `${name}:signed-out:logout`].map((key) =>
              (async () => store?.getItem(key))().then(
                (value) => value === true || typeof value === 'string',
                () => true,
              ),
            ),
          ).then((marks) => marks.includes(true))
        : undefined,
    ])
    const current = context().session
    if (!machines.adoptable({ current: context(), version: started }))
      return undefined
    if (marked) return undefined
    // Another tab's sign-out ends this session also when the store cannot show it, after a failed
    // read or a failed write here. A sign-in that followed it holds the store, and its own message
    // then sets its session.
    // A renewal of an expired session still shows its user, so its end is a sign-out too.
    if (
      machines.signsOut({
        at: options.at,
        connected: options.connected,
        connects: post !== undefined,
        everywhere: options.everywhere,
        local: store?.local,
        logout: options.logout,
        signedIn,
        signOut: options.signOut,
        // After a failed read, or a failed write here, the store's copy tells nothing, so the end of
        // a logout reads the instance's session in its place, as a sign-out does.
        stored: read?.stored ?? (options.logout ? current : undefined),
      })
    ) {
      const { session: shown } = machines.status(actor.getSnapshot())
      let signingIn = false
      for (const overtaken of signIns)
        if (overtaken()) signIns.delete(overtaken)
        else signingIn = true
      const since = obtained
      const logouts = { ended: obtainedEnded, remote: obtainedLogouts }
      const local = machines.localGrant(actor.getSnapshot())
      // A logout that ended the Tempo ID session leaves no mark, as a sign-out with `everywhere` does.
      // One without an answer can leave the Tempo ID session, so it marks the instance as a sign-out
      // without `everywhere` does.
      actor.send({
        marked: !options.everywhere && !(options.logout && options.answered),
        type: 'signOut.remote',
      })
      // An empty read alone cannot distinguish a sign-out from a stale replica.
      if (local && options.cleanup)
        revokeErased(current, { obtained: logouts, since })
      if (options.logout && options.at !== undefined)
        remoteEnds.push({ at: options.at, signOuts: context().signOuts })
      // A local store still holds the session that the logout revoked, so the write empties it, and
      // no later read of the store sets it again.
      if (read?.stored) actor.send({ type: 'save' })
      return machines.signOutHooks({
        current: !!current,
        shown: !!shown,
        signingIn,
      })
        ? async () => onSignOut?.()
        : undefined
    }
    if (options.logout || !read) return undefined
    const { stored } = read
    if (options.revoked && stored && Session.tempoId(stored)) return undefined
    // A message that waited for the lock before a refusal reads the session that the refusal ended,
    // which the store keeps until the end of the refusal takes the lock after it.
    if (machines.refusing({ context: context(), stored })) return undefined
    // Before a load, the session that the first read of the store set shows no status, so another
    // context's save of a session is a sign-in here, as where the instance holds none. An empty
    // store still replaces that read copy, as on a loaded instance.
    const held = context().loaded || !stored ? current : undefined
    // After a failed write, the store can hold this instance's earlier copy, such as the session
    // that a sign-out here failed to empty, so only the same user's later tokens replace it.
    // Without a session, the kept expired session stands for it, so the same user's later session
    // replaces it, as in a read of the store for it.
    const failed = writes.failed()
    const adopted = machines.replaces({
      current: held ?? (failed ? context().renewing : undefined),
      failed,
      stored,
    })
    if (!adopted) return undefined
    if (stored && Session.expired(stored)) return undefined
    // The hooks receive the session that the instance holds, with its own chain's access key.
    const session = machines.arranged({
      chainId: loaded ? chainId() : undefined,
      current: held,
      stored,
    })
    const since = obtained
    const logouts = { ended: obtainedEnded, remote: obtainedLogouts }
    const grantId = context().grant.id
    // A lapsed session showed no sign-in here, so a session that replaces it runs the hooks.
    const hidden = machines.lapsed(actor.getSnapshot())
    actor.send({
      grantId: read.grantId,
      renewing: machines.renews({
        current: held,
        expired: !!held && Session.expired(held),
        stored,
      }),
      session,
      signIn: machines.switches({ current, stored: session }),
      type: 'adopt',
    })
    // A session that the first read set came from the store too, so its drop revokes it as before.
    revokeDropped(current, { grantId, obtained: logouts, read: listed, since })
    return machines.signsIn({ current: hidden ? undefined : held, session })
      ? () => runSignIn(session!)
      : undefined
  }

  /**
   * The refresh tokens of sign-outs whose revocation received no answer, such as on a device that was
   * offline. The sign-out empties the saved session, so only this entry holds them until the next
   * sign-out revokes them. Outside a page, the entry also holds the token of a revocation in
   * progress, since the process can end before the answer. Reads and writes run under the lock. A
   * read returns `undefined` when it fails, so the sign-out never replaces an entry that it could
   * not read. A failed write keeps nothing, so the instance retains the tokens that no store holds
   * then.
   */
  const unanswered = {
    async read(options?: {
      onError?: ((error: unknown) => void) | undefined
    }): Promise<readonly string[] | undefined> {
      const result = await (async () => ({
        value: await store?.getItem(`${name}:unanswered`),
      }))().catch((error) => {
        options?.onError?.(error)
        return undefined
      })
      if (!result) return undefined
      return Array.isArray(result.value)
        ? result.value.filter(
            (entry): entry is string => typeof entry === 'string',
          )
        : []
    },
    /**
     * Returns the tokens that the entry holds once the store took the write, at most the latest 16,
     * or `undefined` when the store refused it.
     */
    async write(
      tokens: readonly string[],
    ): Promise<readonly string[] | undefined> {
      const key = `${name}:unanswered`
      const held = tokens.slice(-unansweredLimit)
      return (async () => {
        await (held.length === 0
          ? store?.removeItem(key)
          : store?.setItem(key, held))
        return held
      })().catch(() => undefined)
    },
  }

  /**
   * The refresh tokens that a context revoked, such as another tab, as SHA-256 digests. A second
   * revocation of a rotated token counts as a reuse, which can revoke the app's tokens on the user's
   * other devices. One of a token that no refresh rotated ends nothing more. Reads and writes run
   * under the lock, so a run of the lock reads the digests once, and writes them once. A failed read
   * returns none. A failed write marks nothing.
   */
  const revoked = {
    /** Returns whether `digests` hold the refresh token of `session`. */
    has(
      digests: readonly string[],
      session: Pick<Session.Any, 'refreshToken'> | undefined,
    ) {
      if (!session?.refreshToken) return false
      return digests.includes(digest(session.refreshToken))
    },
    /** Reads the digests, or none when the read fails. */
    async read(): Promise<readonly string[]> {
      return revoked.checked().catch(() => [])
    },
    /** Rejects on a failed read so another tab never repeats an unknown revocation. */
    async checked(): Promise<readonly string[]> {
      const value = await store?.getItem(`${name}:revoked`)
      return Array.isArray(value) ? value : []
    },
    // ponytail: the 32 latest digests, enough for a sign-out's own token, the 16 pending tokens of
    // the unanswered entry, and the sessions that one store's contexts hold. A digest that the list
    // holds moves to its end.
    /**
     * Writes `digests` with the digest of each token of `tokens` at the end, in order. Without
     * tokens, it writes only when `always`, such as to remove a mark that `mark` wrote ahead.
     */
    async write(
      digests: readonly string[],
      tokens: readonly string[],
      options: { always?: boolean | undefined } = {},
    ): Promise<void> {
      await revoked.mark(digests, tokens, options)
    },
    /** Writes as `write` does, and returns whether no store misses the digests. */
    async mark(
      digests: readonly string[],
      tokens: readonly string[],
      options: { always?: boolean | undefined } = {},
    ): Promise<boolean> {
      if (!store) return true
      if (tokens.length === 0 && !options.always) return true
      const added = tokens.map((token): string => digest(token))
      const next = [
        ...digests.filter((entry) => !added.includes(entry)),
        ...added.filter((entry, index) => added.lastIndexOf(entry) === index),
      ].slice(-32)
      return (async () => {
        await store.setItem(`${name}:revoked`, next)
        return true
      })().catch(() => false)
    },
  }

  /**
   * The latest refresh token rotations of the store's contexts, such as another tab's refresh, as
   * the SHA-256 digest of the sent token and the refresh token that replaced it. A sign-in in a
   * context that still holds a rotated token revokes its successor instead, since a revocation of a
   * rotated token counts as a reuse. A failed read returns `undefined`. A failed write records
   * nothing.
   */
  const rotations = {
    /** Reads the rotations, or `undefined` when the read fails. */
    async read(options?: {
      onError?: ((error: unknown) => void) | undefined
    }): Promise<readonly Rotation[] | undefined> {
      const result = await (async () => ({
        value: await store?.getItem(`${name}:rotated`),
      }))().catch((error) => {
        options?.onError?.(error)
        return undefined
      })
      if (!result) return undefined
      return Array.isArray(result.value) ? result.value : []
    },
    /**
     * Returns the latest refresh token of the lineage of `refreshToken`, which `entries` follow from
     * it, or `refreshToken` itself. Returns `undefined` for a lineage whose last rotation is unknown.
     */
    successor(entries: readonly Rotation[], refreshToken: string) {
      let token: string | undefined = refreshToken
      for (const _ of entries) {
        const entry = entries.find((entry) => entry.from === digest(token!))
        if (!entry) break
        token = entry.to
        if (token === undefined) break
      }
      return token
    },
    /**
     * Returns the last refresh token that `entries` record for the lineage of `refreshToken`, also
     * when its own rotation is pending or ended, or `refreshToken` itself without a completed one.
     */
    last(entries: readonly Rotation[], refreshToken: string) {
      let token = refreshToken
      for (const _ of entries) {
        const from = digest(token)
        const next = entries.find((entry) => entry.from === from)?.to
        if (next === undefined) break
        token = next
      }
      return token
    },
    /**
     * Reads the rotations in a conditional write of the list that it read, so the read returns the
     * list that the latest write left, also from a client that reads from a standby. Returns
     * `undefined` for a store without `update`, and when the read or the write fails.
     */
    async latest(): Promise<readonly Rotation[] | undefined> {
      if (!store?.update) return undefined
      return await store
        .update(`${name}:rotated`, (value) => ({
          result: Array.isArray(value) ? (value as readonly Rotation[]) : [],
          value,
        }))
        .catch(() => undefined)
    },
    /**
     * Returns `entries` with the rotation of `from` to `to` at the end, in place of an earlier entry
     * of `from`. Without `entries`, after a failed read, the rotation starts a list that marks
     * earlier rotations as unknown. Without `to`, the rotation is pending or ended, and holds
     * `sentAt` and `id` if provided.
     */
    next(
      entries: readonly Rotation[] | undefined,
      options: {
        expiresAt?: number | undefined
        from: string
        id?: string | undefined
        sentAt?: number | undefined
        to?: string | undefined
      },
    ): readonly Rotation[] {
      const { expiresAt, from, id, sentAt, to } = options
      const key = digest(from)
      const [first, ...rest] = [
        ...(entries ?? []).filter((entry) => entry.from !== key),
        {
          at: Date.now(),
          ...(to && expiresAt ? { expiresAt } : {}),
          from: key,
          ...(!to && id ? { id } : {}),
          ...(!to && sentAt !== undefined ? { sentAt } : {}),
          ...(to ? { to } : {}),
        },
      ].slice(-rotationLimit)
      // A list that lacks earlier rotations keeps its mark on its first entry, also after the entry
      // that carried it moves or leaves, until the list fills.
      const truncated = !entries || entries.some((entry) => entry.truncated)
      return [{ ...first!, ...(truncated ? { truncated: true } : {}) }, ...rest]
    },
    /**
     * Writes the list that {@link rotations.next} returns, and returns it. Rejects when the write
     * fails.
     */
    async write(
      entries: readonly Rotation[] | undefined,
      options: {
        expiresAt?: number | undefined
        from: string
        id?: string | undefined
        sentAt?: number | undefined
        to?: string | undefined
      },
    ): Promise<readonly Rotation[]> {
      const next = rotations.next(entries, options)
      await store?.setItem(`${name}:rotated`, next)
      return next
    },
  }

  /**
   * Revokes the refresh token of `session`, whose access key expired, under the lock, unless another
   * context revoked it or rotated it. It saves no session, so another tab's sign-out applies at
   * once beside it. It ends no Tempo ID session. A revocation without an answer enters the
   * unanswered entry, or the instance's retained tokens when the store refuses the entry, so the
   * next sign-out sends it again. With `options.recorded`, the entry holds the token already, and
   * every other outcome removes it.
   */
  async function revokeExpired(
    session: Session.Any,
    options: {
      /** Whether the unanswered entry took the token before the call. Defaults to `false`. */
      recorded?: boolean | undefined
      /** Whether no store ever held the session. Defaults to `false`. */
      unsaved?: boolean | undefined
    } = {},
  ) {
    const { refreshToken } = session
    if (!refreshToken) return
    await exclusive(
      async (hold) => {
        // A run whose store lock rejected runs beside other processes, and a write of the entry can
        // then erase their tokens. The digest alone keeps the next sign-out from sending this one.
        const removes =
          options.recorded && (hold.store || store?.local === true)
        // A refresh that took the lock after the empty write rotated the token, and saved its
        // successor. A revocation of a rotated token counts as a reuse, which revokes the app's
        // tokens on the user's other devices, so a later `load` ends the successor instead. No
        // store ever held an unsaved session, so no refresh rotated its token.
        const [stored, digests] = await Promise.all([read(), revoked.read()])
        const replaced =
          !options.unsaved &&
          !!stored?.refreshToken &&
          stored.refreshToken !== refreshToken
        if (replaced || revoked.has(digests, session)) {
          if (removes) await dropUnanswered(refreshToken)
          else if (options.recorded)
            await revoked.write(digests, [refreshToken])
          return
        }
        // The store no longer holds the session, so only the unanswered entry keeps a token whose
        // revocation received no answer, such as on a device that is offline. The next sign-out
        // sends it again.
        const failed = await signOut(session, {
          logout: false,
          onRevoked: async () => {
            await Promise.all([
              revoked.write(digests, [refreshToken]),
              removes ? dropUnanswered(refreshToken) : undefined,
            ])
          },
        }).then(
          () => false,
          () => true,
        )
        if (failed) await retain(refreshToken, { logouts: obtainedLogouts })
      },
      { counted: false },
    ).catch(() => undefined)
  }

  /**
   * Keeps `refreshToken`, which no store holds and whose revocation received no answer, for the next
   * sign-out to send again: in the unanswered entry, or in the instance's retained tokens when the
   * store refuses the entry. Runs under the lock. Rejects nothing.
   */
  async function retain(
    refreshToken: string,
    options: {
      /**
       * The count of other tabs' logouts when the token was last known live. A later logout ended
       * the Tempo ID session that issued it, so the next sign-out then sends no revocation.
       */
      logouts: number
    },
  ) {
    // The entry is read after the revocation, so a token that another context added during the
    // request stays.
    const current = await unanswered.read()
    const persisted = current
      ? await unanswered.write([
          ...current.filter((token) => token !== refreshToken),
          refreshToken,
        ])
      : undefined
    // A store that refuses the entry leaves the token in this instance, so its next sign-out sends it.
    const kept = machines.retains({
      live: [refreshToken],
      logouts: options.logouts,
      persisted,
      retained,
      unsaved: [refreshToken],
    })
    for (const [token, remote] of kept) retained.set(token, remote)
  }

  /**
   * Ends the session that a refusal marked `signedIn` emptied in this instance, under the lock. It
   * empties the store, and revokes the refresh token that the store holds then, such as another tab's
   * successor of the ended session. A refresh that took the lock first marks the token that it
   * rotated in the revoked digests, so the revocation skips it. It ends no Tempo ID session, and
   * rejects nothing. A failed revocation leaves the token live.
   */
  async function endRefused(
    ended: Session.Any,
    refused: machines.session.Context,
  ) {
    // Only the end tracks the user, so a refusal without an end, such as a failed save's, keeps no
    // user out of a later reload.
    actor?.send({ type: 'refusal.start', userId: Session.subject(ended) })
    await exclusive(async () => {
      const [stored, digests] = await Promise.all([read(), revoked.read()])
      const { empty, session: ending } = machines.refusal({
        current: context(),
        ended,
        refused,
        stored,
      })
      if (empty) {
        set(undefined)
        await writes?.flush()
      }

      const { refreshToken } = ending
      if (!refreshToken) return
      if (revoked.has(digests, ending)) return
      await signOut(ending, {
        logout: false,
        onRevoked: () => revoked.write(digests, [refreshToken]),
      })
    })
      .catch(() => undefined)
      .finally(() => {
        actor?.send({ type: 'refusal.end', userId: Session.subject(ended) })
      })
  }

  /**
   * Revokes the refresh token of `current`, which an adoption of another context's session dropped,
   * in the background. Two contexts that sign in at once can each save before the other's read, so
   * the later save overwrites a session that no sign-in revokes, and no store holds it. The
   * revocation skips a token that another context rotated into the stored session, or still keeps.
   * It ignores an adopted sign-out, whose missed token {@link revokeErased} ends.
   */
  function revokeDropped(
    current: Session.Any | undefined,
    options: {
      /** The grant of `current`, or `undefined` when unknown. */
      grantId: string | undefined
      /** The counts of other tabs' logouts when the instance obtained `current`. */
      obtained: machines.covered.Options['obtained']
      /**
       * The rotations that the caller read beside the store, such as a refresh that waited for
       * another context's refresh. Absent, the revocation reads them under the lock.
       */
      read?: Promise<readonly Rotation[] | undefined> | undefined
      /** When the instance obtained `current`, in milliseconds since the epoch. */
      since: number
    },
  ) {
    const { grantId, obtained, read, since } = options
    const refreshToken = current?.refreshToken
    if (!refreshToken) return
    const session = context().session
    if (refreshToken === session?.refreshToken) return
    // An earlier drop of the token waits for the next sign-out already.
    if (!session && undecided.has(refreshToken)) return
    // A disconnection of the user's later session revoked the dropped token too, so it marks the entry.
    const replacement: Replacement = {
      disconnected: false,
      session: current,
      tokens: new Set([
        refreshToken,
        ...(session?.refreshToken && Session.same(session, current)
          ? [session.refreshToken]
          : []),
      ]),
    }
    replacements.add(replacement)
    // A sign-out after the adoption can empty the store before the revocation reads it.
    const commit = {
      context: context(),
      grantId,
      obtained,
      replacement,
      successorGrantId: context().grant.id,
    }
    // Without a stored session, `machines.adopts` keeps every token, so the revocation would only
    // take the lock and read the store. The sign-out that emptied the store can have erased the
    // session without a read of it, so the revocation runs once that sign-out counts here.
    if (!session) {
      undecided.set(refreshToken, () =>
        revokeReplaced(current, { commit, since }),
      )
      return
    }
    // A pending rotation names no successor, which matches a session without a refresh token, and its
    // refresh can withdraw it unsent. So a drop for such a session reads the rotations under the lock.
    if (!read || !session.refreshToken)
      return void revokeReplaced(current, { commit, since })
    // Another context rotated the dropped token into the adopted session, so `revokeReplaced`
    // revokes nothing. The instance holds that session now, and a later drop of it revokes it.
    // A failed read reads them under the lock.
    void (async () => {
      const entries = await read.catch(() => undefined)
      if (
        entries &&
        rotations.successor(entries, refreshToken) === session.refreshToken
      ) {
        replacements.delete(replacement)
        return
      }
      await revokeReplaced(current, { commit, since })
    })()
  }

  /**
   * Revokes the refresh token of `current`, a session that a sign-in here saved and another
   * context's sign-out emptied, in the background, unless that sign-out ended it. A sign-out reads
   * the store, then empties it without the lock, so it can erase a session that it never read. The
   * check waits for the lock, which that sign-out holds while it revokes its own token.
   */
  function revokeErased(
    current: Session.Any | undefined,
    options: {
      /** The counts of other tabs' logouts when the instance obtained `current`. */
      obtained: machines.covered.Options['obtained']
      /** When the instance obtained `current`, in milliseconds since the epoch. */
      since: number
    },
  ) {
    const { obtained, since } = options
    if (!current?.refreshToken) return
    void revokeReplaced(current, {
      commit: {
        context: context(),
        erased: true,
        obtained,
        replacement: undefined,
      },
      since,
    })
  }

  /**
   * Revokes the refresh token of `session`, which a sign-in or a restore replaced, under the lock,
   * unless a refresh rotated it or a context revoked it. It ends no Tempo ID session. A failed
   * revocation leaves the token live.
   *
   * A sign-out since the replacement can empty the store before the revocation reads it, and it
   * revokes only the later session, so the replaced token still ends here, as
   * `machines.abandoned` decides. If another context can still hold the token, or the store
   * is empty and no sign-out counts here yet, the revocation runs again at the next one.
   */
  async function revokeReplaced(
    session: Session.Any,
    options: {
      /** The commit of the sign-in or the restore that replaced the session. */
      commit?:
        | (NonNullable<machines.abandoned.Options['commit']> & {
            /** The grant of the replaced session, or `undefined` when unknown. */
            grantId?: string | undefined
            /** The entry of the replaced session, which a disconnection marks. */
            replacement: Replacement | undefined
            /** The grant of the session that replaced it, or `undefined` when unknown. */
            successorGrantId?: string | undefined
          })
        | undefined
      /** When the instance obtained the session, in milliseconds since the epoch. */
      since: number
    },
  ) {
    const { commit, since } = options
    const { refreshToken } = session
    if (!refreshToken) return
    await exclusive(
      async (hold) => {
        if (rotated.has(refreshToken)) return
        // Only a shared lock orders the digest read after the other tab's revocation.
        if (commit?.erased && !hold.store && !SiteStorage.locks()) return
        const [digests, entries, record, earlier] = await Promise.all([
          commit?.erased ? revoked.checked() : revoked.read(),
          rotations.read(),
          // A failed read resolves with undefined, unlike a read of an empty store.
          (async () => {
            const stored = await writes?.storage.getItem(name)
            return { grantId: stored?.grantId, session: stored?.session }
          })().catch(() => undefined),
          unanswered.read(),
        ])
        // A refresh in another context, such as another tab, can have rotated the token before the
        // sign-in, so the revocation ends the token that replaced it, unless the store holds it.
        // Without the rotations, another context's rotation of the token is unknown.
        if (!entries) return
        const stored = record?.session
        const live = rotations.successor(entries, refreshToken)
        if (live === undefined) return
        // A rotation of the token follows the instance's read of it. A full or truncated list that starts
        // after that read can lack the rotation, so the token stays live, as a reuse is worse.
        if (live === refreshToken && machines.lacks({ entries, since })) return
        if (live === stored?.refreshToken) return
        if (revoked.has(digests, { refreshToken: live })) return
        // The sign-out that emptied the session received no answer, so the next one sends the token.
        if ((commit?.erased || !stored) && earlier?.includes(live)) return
        // Another context can still hold the token, or the successor that it rotated the token to. It
        // adopts the stored session only as `newer` decides. Otherwise it keeps the token, and a
        // revocation of it counts as a reuse at its next refresh. After a sign-out, the store holds no
        // session to adopt, and no context keeps the token.
        if (
          !machines.abandoned({
            commit,
            current: context(),
            disconnected: commit?.replacement?.disconnected === true,
            emptied: !!record && !stored,
            starts: [...remotes.values()],
          }) &&
          !machines.adopts({
            entries,
            held: session,
            refreshToken: live,
            stored,
          })
        ) {
          // Another context's sign-out empties the store before its message arrives here, and it ends
          // only the sessions that it read. A context that keeps the token drops it at a sign-out too.
          // So the revocation runs again once a later sign-out counts here.
          if (
            machines.waits({
              commit,
              current: context(),
              record: record && { grantId: record.grantId, session: stored },
            })
          )
            undecided.set(refreshToken, () => revokeReplaced(session, options))
          return
        }
        // The list marks the token before its revocation, so another context that still holds it, such
        // as a tab that never read the sign-in, never revokes it again, also after the revoked digests
        // drop it. A failed write leaves the token live.
        const marked = await rotations.write(entries, { from: live }).then(
          () => true,
          () => false,
        )
        if (!marked) return
        // Only a revocation without an answer enters the unanswered entry, so the next sign-out sends
        // it again. A revocation that an unload aborts can have reached Tempo ID, so it stays out, as
        // a second revocation counts as a reuse.
        let answered = false
        const failed = await signOut(
          { ...session, refreshToken: live },
          {
            logout: false,
            onRevoked: () => {
              answered = true
              return Promise.resolve()
            },
          },
        ).then(
          () => false,
          () => true,
        )
        if (answered) {
          await revoked.write(digests, [live])
          return
        }
        // The sign-out that erased the session holds no copy of the token, so a store that refuses the
        // entry leaves it in this instance.
        if (failed && commit?.erased)
          return await retain(live, { logouts: commit.obtained.remote })
        if (failed && earlier)
          await unanswered.write([
            ...earlier.filter((token) => token !== live),
            live,
          ])
      },
      { counted: false },
    ).catch(() => undefined)
    // A disconnection still marks the entry of a revocation that runs again.
    if (commit?.replacement && !undecided.has(refreshToken))
      replacements.delete(commit.replacement)
  }

  /**
   * Saves `overwritten`, the session of another context's sign-in that this instance's sign-in of
   * `kept` replaced in the store, and holds it, and then revokes the refresh token of `kept`, unless
   * `machines.revokesKept` is false. The other context keeps `overwritten`, as `machines.yields`
   * decides, so both hold one session. Where `machines.revokesKept` is false, a context of an
   * earlier release can still hold `kept`, so its refresh token stays live out of the store. Under the lock, a change since the save of `kept`, here
   * or in the store, keeps everything as it is. If a context rotated the refresh token of
   * `overwritten` since `since`, or the rotations are unknown, {@link revokeReplaced} decides in
   * place of the yield. The session takes the instance's chain, as a sign-in's commit does. A failed
   * save revokes nothing. Rejects nothing.
   */
  async function yieldTo(
    overwritten: Session.Any,
    options: {
      /** The grant of the overwritten session. */
      grantId?: string | undefined
      /** The session that the sign-in saved. */
      kept: Session.Any
      /** The session that the instance held before the sign-in. */
      replaced: Session.Any | undefined
      /** When the sign-in read the store, in milliseconds since the epoch. */
      since: number
    },
  ) {
    const { kept, replaced, since } = options
    const refreshToken = overwritten.refreshToken!
    // A session without a refresh token matches an emptied store, so only a session with one yields.
    if (!kept.refreshToken) return await revokeReplaced(overwritten, { since })
    const result = await exclusive(async () => {
      if (rotated.has(refreshToken)) return 'rotated' as const
      const [digests, earlier, entries, loaded, stored] = await Promise.all([
        revoked.read(),
        unanswered.read(),
        rotations.read(),
        chainLoaded(),
        read(),
      ])
      const decision = machines.handoff({
        held: context().session?.refreshToken === kept.refreshToken,
        kept: {
          ended: rotated.has(kept.refreshToken!) || revoked.has(digests, kept),
          successor: entries
            ? rotations.successor(entries, kept.refreshToken!)
            : undefined,
          token: kept.refreshToken!,
        },
        lacks: !entries || machines.lacks({ entries, since }),
        overwritten: {
          ended:
            revoked.has(digests, overwritten) ||
            !!earlier?.includes(refreshToken),
          successor: entries
            ? rotations.successor(entries, refreshToken)
            : undefined,
          token: refreshToken,
        },
        refreshed:
          !!entries &&
          !!replaced?.refreshToken &&
          rotations.successor(entries, replaced.refreshToken) === refreshToken,
        stored: stored?.refreshToken === kept.refreshToken,
      })
      if (decision !== 'yield') return decision
      const next = loaded
        ? selected(overwritten, { chainId: chainId() })
        : overwritten
      // A session whose access key expired cannot act, so a usable `kept` stays.
      if (!next || Session.expired(next)) return 'kept' as const
      const current = context()
      set(next, { grant: machines.storedGrant(current, options.grantId, true) })
      // A failed save rejects its change, so the instance holds `kept` again, as the store does.
      const saved = await (writes?.flush() ?? Promise.resolve()).then(
        () => true,
        () => false,
      )
      // A failed save rejects its change, unless a later sign-in replaced it.
      if (!saved) {
        if (context().session === next) set(kept, { grant: current.grant })
        return 'kept' as const
      }
      // A context of an earlier release that holds `kept` can reject `overwritten`, so `kept`
      // stays live, as `machines.revokesKept` decides.
      if (!machines.revokesKept({ kept, overwritten }))
        return 'yielded' as const
      // The list marks the token before its revocation, so a context that still holds it never
      // revokes it again, also if the revoked digests fail. A failed write leaves the token live.
      const marked = await rotations
        .write(entries, { from: kept.refreshToken! })
        .then(
          () => true,
          () => false,
        )
      if (!marked) return 'yielded' as const
      // The revocation runs in the same lock as the save, so no other yield restores `kept` between
      // them. A failed revocation keeps the token for the next sign-out.
      const failed = await signOut(kept, {
        logout: false,
        onRevoked: () => revoked.write(digests, [kept.refreshToken!]),
      }).then(
        () => false,
        () => true,
      )
      if (failed) await retain(kept.refreshToken!, { logouts: obtainedLogouts })
      return 'yielded' as const
    }).catch(() => 'kept' as const)
    if (result === 'rotated' || result === 'declined')
      await revokeReplaced(overwritten, { since })
  }

  /**
   * Revokes the refresh token of `session`, a sign-in's whose save the store refused or that a
   * caller discards, under the lock, unless a logout since `started`, the commit that received it,
   * can have revoked it, or a context revoked it. It ends no Tempo ID session. While the store holds
   * the mark of a logout, the token enters the unanswered entry, or the instance's retained tokens
   * when the store refuses the entry, so the next sign-out sends it, unless another tab's logout
   * started or ended since. So does a revocation without an answer.
   */
  async function revokeUnsaved(
    session: Session.Any,
    started: machines.session.Context,
  ) {
    const { refreshToken } = session
    if (!actor || !refreshToken) return
    while (true) {
      // A revocation beside a logout in progress can arrive after it, and count as a reuse, so the
      // revocation waits for the outcome. The sign-out counts as in progress before it takes the
      // lock, so the wait runs outside the lock.
      await waitFor(
        actor,
        (snapshot) =>
          machines.restored({
            current: snapshot.context,
            started,
            starts: [...remotes.values()],
          }) !== undefined,
      )
      const settled = await exclusive(
        async () => {
          const current = context()
          const restored = machines.restored({
            current,
            started,
            starts: [...remotes.values()],
          })
          // A sign-out with `everywhere` that started since waits for the lock, so the revocation
          // frees it, and waits for that logout's outcome.
          if (restored === undefined) return false
          // A logout ended the Tempo ID session that issued the token, and a second revocation of
          // the token counts as a reuse.
          if (restored) return true
          const [digests, logout] = await Promise.all([
            revoked.read(),
            (async () => store?.getItem(`${name}:signed-out:logout`))().catch(
              () => undefined,
            ),
          ])
          if (revoked.has(digests, session)) return true
          // The mark of a logout, such as another tab's, which started before this instance heard
          // of it, can stay after a logout that ended nothing, such as one that Tempo ID refused, or
          // of a tab that closed during it. The token then waits for the next sign-out, which sends
          // no revocation once this instance hears of a logout that ended it.
          if (typeof logout === 'string') {
            marked.set(refreshToken, {
              ended: current.logouts.ended,
              remote: current.logouts.remote,
            })
            await retain(refreshToken, { logouts: current.logouts.remote })
            return true
          }
          // No store holds the token, so a revocation without an answer keeps it for the next
          // sign-out.
          await signOut(session, {
            logout: false,
            onRevoked: () => revoked.write(digests, [refreshToken]),
          }).catch(() =>
            retain(refreshToken, { logouts: current.logouts.remote }),
          )
          return true
        },
        { counted: false },
      ).catch(() => true)
      if (settled) return
    }
  }

  /**
   * Removes `refreshToken` from the instance's deferred and retained tokens and the store's
   * unanswered entry. Runs under the lock. Rejects nothing.
   */
  async function dropUnanswered(
    refreshToken: string,
    current?: readonly string[],
  ) {
    deferredSuccessors.delete(refreshToken)
    retained.delete(refreshToken)
    marked.delete(refreshToken)
    if (!store) return
    const tokens = current ?? (await unanswered.read())
    if (!tokens?.includes(refreshToken)) return
    await unanswered.write(tokens.filter((token) => token !== refreshToken))
  }

  /**
   * Revokes the refresh token of `session`, an expired update's that `commit` dropped, under the
   * lock, unless a logout since `started` can have revoked it, another context saved or shares it,
   * or a context revoked it. It ends no Tempo ID session. A revocation without an answer enters the
   * unanswered entry, or the instance's retained tokens when the store refuses the entry, so the
   * next sign-out sends it again.
   */
  async function revokeExpiredUpdate(
    session: Session.Any,
    started: machines.session.Context,
    options: {
      queued: 'deferred' | 'retained' | 'store' | undefined
      rotated: boolean
      since: number
    },
  ): Promise<{ error: unknown } | undefined> {
    const { refreshToken } = session
    if (!actor || !refreshToken) return
    while (true) {
      // A revocation beside a logout in progress can arrive after it, and count as a reuse, so the
      // revocation waits for the outcome. The sign-out counts as in progress before it takes the
      // lock, so the wait runs outside the lock.
      await waitFor(
        actor,
        (snapshot) =>
          machines.restored({
            current: snapshot.context,
            started,
            starts: [...remotes.values()],
          }) !== undefined,
      )
      const result = await exclusive(
        async () => {
          const current = context()
          const restored = machines.restored({
            current,
            started,
            starts: [...remotes.values()],
          })
          // A sign-out with `everywhere` that started since waits for the lock, so the revocation
          // frees it, and waits for that logout's outcome.
          if (restored === undefined)
            return { failed: undefined, settled: false }
          // A logout ended the Tempo ID session that issued the token, and a second revocation of
          // the token counts as a reuse.
          if (restored) {
            await dropUnanswered(refreshToken)
            return { failed: undefined, settled: true }
          }
          let readError: unknown
          const onError = (error: unknown) => {
            readError ??= error
          }
          const [stored, digests, entries, pending] = await Promise.all([
            read(),
            revoked.read(),
            rotations.read({ onError }),
            options.queued ? unanswered.read({ onError }) : undefined,
          ])
          const spansContexts =
            typeof indexedDB !== 'undefined' && !!SiteStorage.locks()
          const decision = machines.revokesExpired({
            digest: digest(refreshToken),
            digests,
            entries,
            queued: options.queued,
            received: refreshToken,
            retained:
              deferredSuccessors.has(refreshToken) ||
              retained.has(refreshToken),
            rotated: options.rotated,
            rotatedLocally: rotated.has(refreshToken),
            since: options.since,
            spansContexts,
            stored: stored?.refreshToken,
            unanswered: pending,
          })
          if (decision !== 'revoke') {
            if (decision === 'drop') {
              await dropUnanswered(refreshToken, pending)
              return { failed: undefined, settled: true }
            }
            return {
              failed: {
                error:
                  readError ??
                  new RequestError({
                    code: 'server_error',
                    message:
                      'Revocation failed: could not read session store to verify expired refresh token. Sign out again once storage recovers.',
                    status: 0,
                  }),
              },
              settled: true,
            }
          }
          deferredSuccessors.delete(refreshToken)
          // No store holds the token, so a revocation without an answer keeps it for the next
          // sign-out.
          let dropped = false
          const failed = await signOut(session, {
            logout: false,
            onRevoked: async () => {
              dropped = true
              await Promise.all([
                revoked.write(digests, [refreshToken]),
                dropUnanswered(refreshToken),
              ])
            },
          }).then(
            async () => {
              if (!dropped) await dropUnanswered(refreshToken)
              return undefined
            },
            async (error: unknown) => {
              await retain(refreshToken, { logouts: current.logouts.remote })
              return { error }
            },
          )
          return { failed, settled: true }
        },
        { counted: false },
      ).catch((error: unknown) => ({ failed: { error }, settled: true }))
      if (result.settled) return result.failed
    }
  }

  /**
   * Revokes the refresh token of `session`, a restore's that a sign-out overtook, under the lock,
   * unless a logout since `started` can have revoked it, a later change followed the sign-out, or a
   * context revoked it. It ends no Tempo ID session. A revocation without an answer rejects, and
   * enters the unanswered entry, or the instance's retained tokens when the store refuses the entry,
   * so the next sign-out sends it again.
   */
  async function revokeRestored(
    session: Session.Any,
    started: machines.session.Context,
  ) {
    const { refreshToken } = session
    if (!actor || !refreshToken) return
    while (true) {
      // A revocation beside a logout in progress can arrive after it, and count as a reuse, so the
      // restore waits for the outcome. The sign-out counts as in progress before it takes the lock,
      // so the wait runs outside the lock.
      await waitFor(
        actor,
        (snapshot) =>
          machines.restored({
            current: snapshot.context,
            started,
            starts: [...remotes.values()],
          }) !== undefined,
      )
      // The lock holds a later sign-out's logout until the revocation's answer.
      const settled = await exclusive(
        async () => {
          const current = context()
          const restored = machines.restored({
            current,
            started,
            starts: [...remotes.values()],
          })
          // A sign-out with `everywhere` that started since waits for the lock, so the restore
          // frees it, and waits for that logout's outcome.
          if (restored === undefined) return false
          if (current.signedOut !== current.version) return true
          // The mark keeps a caller that discards the session after a later sign-in, such as a
          // retry's renewal, from a second revocation.
          const digests = await revoked.read()
          if (revoked.has(digests, session)) return true
          // No store holds the restore's token, so a revocation without an answer keeps it for the
          // next sign-out.
          await signOut(session, {
            logout: false,
            onRevoked: () => revoked.write(digests, [refreshToken]),
            restored,
          }).catch(async (error: unknown) => {
            // The instance never held the restore's session, so the count of its last change is
            // an earlier one. No logout started since the restore did, as `restored` tells.
            await retain(refreshToken, { logouts: current.logouts.remote })
            throw error
          })
          return true
        },
        { counted: false },
      )
      if (settled) return
    }
  }

  /** Returns the SHA-256 digest of `token`. React Native has no `crypto.subtle`, so ox hashes it. */
  function digest(token: string) {
    return Hash.sha256(Bytes.fromString(token), { as: 'Hex' })
  }

  /**
   * Writes the signed-out mark to the store, or deletes it with the mark of any logout in progress,
   * such as at a sign-in. The caller sets the instance's own copy at once, before the write. A
   * failed write fails nothing. A store can apply two pending writes in either order, so each write
   * waits for the one before it.
   */
  async function mark(value: boolean) {
    const key = `${name}:signed-out`
    const previous = markWrite
    const write = (async () => {
      if (previous) await previous
      await (value ? store?.setItem(key, true) : store?.removeItem(key))
    })()
      .catch(() => undefined)
      .finally(() => {
        if (markWrite === write) markWrite = undefined
      })
    markWrite = write
    await Promise.all([write, value ? undefined : unmark()])
  }

  /**
   * Writes the mark of the logout `id` in progress, under a key of its own, so its end deletes no
   * signed-out mark that another context writes meanwhile. In a browser, the same write deletes the
   * signed-out mark, since the logout sends the browser's cookies and ends its Tempo ID session.
   * Elsewhere, it writes `id` as the signed-out mark, since the logout sends no cookie of a system
   * browser, whose Tempo ID session stays. A failed write fails nothing.
   */
  async function markLogout(id: string, options: { browser: boolean }) {
    const key = `${name}:signed-out`
    await Promise.all([
      (async () => store?.setItem(`${key}:logout`, id))().catch(
        () => undefined,
      ),
      (async () =>
        options.browser
          ? store?.removeItem(key)
          : store?.setItem(key, id))().catch(() => undefined),
    ])
  }

  /**
   * Deletes the mark of the logout `id` that ended outside a browser, where the signed-out mark of
   * {@link markLogout} stays. Another context's sign-in deletes both marks at its commit, and that
   * write can land before the writes of {@link markLogout}. The logout emptied the session, and a
   * failed erase rejects it. So a session in the store is a sign-in's that committed since, whose
   * state wins, and the signed-out mark clears. A guest session starts no Tempo ID session, and its
   * commit keeps the mark, so the mark stays. It clears only while it holds `id`, in the
   * conditional write of the store's `update`, so the mark of a newer sign-out stays. A store
   * without `update` keeps the mark until the next sign-in. A failed read or write fails nothing.
   *
   * The sign-in's deletion of the mark and its save of the session are two writes. If the deletion
   * lands before {@link markLogout} writes the mark, and the save lands after the read here, the mark
   * stays beside the session until the next sign-in. A later sign-in of the `redirect` plugin then
   * requests `prompt=login`.
   */
  async function unmarkLogout(id: string) {
    const key = `${name}:signed-out`
    await (async () => {
      // The session is read beside the mark of the logout, so the check adds no round trip. It
      // follows the logout's answer, so it shows a sign-in that saved its session meanwhile. A store
      // without `update` keeps the mark, so it reads no session.
      const [logout, session] = await Promise.all([
        store?.getItem(`${key}:logout`),
        store?.update ? read() : undefined,
      ])
      await Promise.all([
        // Another logout that started since holds the mark of its own, and ends it itself.
        logout === id ? store?.removeItem(`${key}:logout`) : undefined,
        session && !Session.guest(session)
          ? store?.update?.(key, (value) => ({
              result: undefined,
              value: value === id ? undefined : value,
            }))
          : undefined,
      ])
    })().catch(() => undefined)
  }

  /**
   * Deletes the mark of the logout `id`, unless another logout replaced it, or the mark of any
   * logout without `id`. A failed read or write fails nothing.
   */
  async function unmark(id?: string) {
    const key = `${name}:signed-out:logout`
    await (async () => {
      if (id !== undefined && (await store?.getItem(key)) !== id) return
      await store?.removeItem(key)
    })().catch(() => undefined)
  }

  /** Reads the stored session, or `undefined` when the read fails. */
  async function read(options: { onError?: () => void } = {}) {
    return (await readRecord(options))?.session
  }

  /** Reads the session and its grant together. */
  async function readRecord(options: { onError?: () => void } = {}) {
    if (!writes) return undefined
    try {
      return await writes.storage.getItem(name)
    } catch {
      options.onError?.()
      return undefined
    }
  }

  /**
   * Resolves once every write of the session completed, also one that a change in this instance
   * enqueued during the wait, such as a sign-out's empty write. Returns the `version` then, or `0`
   * without a context.
   */
  async function flushed(): Promise<number> {
    const started = actor ? context().version : 0
    await writes?.flush().catch(() => undefined)
    if (actor && context().version !== started) return flushed()
    return started
  }

  // The last status that `status` returned, which an unchanged status returns again, so a render
  // that reads it does not repeat.
  let shown: Session.Status<Session.Any> = signedOut_status

  /** Returns the status, or the last one that it returned while the status is unchanged. */
  function getStatus() {
    if (!actor) return signedOut_status
    const next = machines.status(actor.getSnapshot())
    if (next.status !== shown.status || next.session !== shown.session)
      shown = next
    return shown
  }

  /** Calls `listener` with each new status and the one before it. Returns the unsubscribe. */
  function subscribeStatus(
    listener: (
      status: Session.Status<Session.Any>,
      previous: Session.Status<Session.Any>,
    ) => void,
  ) {
    if (!actor) return () => {}
    let previous = getStatus()
    const subscription = actor.subscribe(() => {
      const status = getStatus()
      if (status === previous) return
      const before = previous
      previous = status
      listener(status, before)
    })
    return () => subscription.unsubscribe()
  }

  // The refresh tokens that an update, such as a refresh, sent before a sign-out overtook it. The
  // update ends its own new session, and a revocation of a rotated token counts as a reuse. An
  // unanswered update holds its error, since its new session, if any, stays unrevoked.
  const rotated = new Map<string, { error: unknown } | undefined>()
  // The refresh tokens whose revocation received no answer, while the store refuses the unanswered
  // entry: those of unsaved sessions, and a sign-out's own, whose session the store holds no more.
  // No store holds them, so only this instance can revoke them, and its next sign-out sends them
  // again.
  // Each token maps to the count of other tabs' logouts when it entered, since a later logout ends
  // it, and a second revocation counts as a reuse.
  const retained = new Map<string, number>()
  // The refresh tokens that entered the unanswered entry, or the retained tokens, while the store
  // held the mark of a logout, each with the counts of other tabs' logouts then. That logout can
  // still run, and its end revokes them, so a sign-out after it sends them no more.
  const marked = new Map<string, machines.outlived.Counts>()
  // The refresh tokens of expired updates whose rotation check could not run because the rotations
  // read failed, keyed by refresh token. They stay out of `unanswered` and `retained` until a later
  // rotations read confirms they are unshared and unrotated, so no sign-out revokes a rotated token.
  const deferredSuccessors = new Map<
    string,
    {
      /** Whether the expired update rotated an earlier refresh token into this token. */
      rotated: boolean
      /** Epoch time, in milliseconds, when this instance obtained its session. */
      since: number
      /**
       * The context when the expired update started, so a logout since then drops the token.
       */
      started: machines.session.Context
    }
  >()

  // The authorizations that run now, each settled to `undefined`, which `settled` waits for, with
  // its ID in the machine. One whose `before` runs has no ID yet.
  const authorizations = new Map<Promise<void>, symbol | undefined>()
  // The revocations of expired updates that run beside their commits, which an ordinary sign-out
  // awaits before resolving so no successor stays live after sign-out completes.
  const expiredRevocations = new Set<Promise<{ error: unknown } | undefined>>()

  /**
   * Resolves with whether another instance on the store holds or waits for the lock of an
   * authorization, through its Web Lock, such as another tab's restore. It reads no store.
   */
  async function contended() {
    const locks = SiteStorage.locks()
    if (!locks || !writes) return false
    const { held = [], pending = [] } = await locks.query()
    return [...held, ...pending].some(
      (lock) => lock.name === `${name}:authorize`,
    )
  }

  /**
   * Runs `fn`, an authorization, while no authorization of another instance on the store runs, such
   * as another tab's restore of the same Tempo ID session. An authorization that waited reads the
   * store first, so a session that the other one saved returns with no request, and runs the plugins'
   * `afterSignIn` hooks. An instance whose saved session holds waits for no lock, and a wait ends
   * after `authorizeWait`, so a passkey prompt in another tab holds no restore. An uncontended
   * authorization reads nothing more. Without Web Locks, `fn` runs as it is.
   */
  function serialized<value>(
    fn: () => Promise<value>,
    options: { contended?: boolean | undefined } = {},
  ): Promise<value> {
    const locks = SiteStorage.locks()
    if (!locks || !writes) return fn()
    const key = `${name}:authorize`
    return locks.request(key, { ifAvailable: true }, async (held) => {
      if (held) {
        // A preflight saw another authorization hold the lock, which it released before this
        // request, so its session can be saved: read it as after a wait.
        if (options.contended)
          await reload({ hooks: true }).catch(() => undefined)
        return await fn()
      }
      // A saved session that holds needs no authorization, so its read waits for no other one. The
      // read is the store's first, which `fn` reads anyway.
      await hydrate().catch(() => undefined)
      const current = context().session
      if (current && !Session.expired(current)) return await fn()
      // The other authorization can wait for the user, such as at a passkey prompt, so the wait
      // ends after `authorizeWait`, and `fn` then runs beside it. The signal ends only the wait:
      // the request rejects with its reason only before the lock is granted.
      const signal = AbortSignal.timeout(authorizeWait)
      return await locks
        .request(key, { signal }, async () => {
          // The other authorization's session commits nothing here, so its adoption runs the
          // plugins' `afterSignIn` hooks. A failed read leaves the session that `fn` loads.
          await reload({ hooks: true }).catch(() => undefined)
          return await fn()
        })
        .catch((error: unknown) => {
          if (error !== signal.reason) throw error
          return fn()
        })
    })
  }

  async function load(
    options: Parameters<create.ReturnType['load']>[0] = {},
  ): Promise<Session.Any | undefined> {
    if (!actor) return undefined
    // A failed read rejects, so the status stays `pending`. A device's secure store fails while
    // the device is locked, and a returning user never shows as signed out.
    await hydrate(options.onRead)
    const session = context().session
    // Another context can save the user's newer session after `load` emptied an expired one here,
    // and that session can expire too. It then replaces the session that the next authorization renews.
    if (!session && context().renewing) {
      await replaceLapsed()
      actor.send(loadedEvent())
      return context().session
    }
    if (!session || !Session.expired(session)) {
      actor.send(loadedEvent())
      return session
    }
    // A status subscription shows the kept session as signed out, as at an expiry in an open page,
    // so the status leaves `pending` also when the page reads no session.
    if (options.expired === 'show') actor.send({ type: 'lapsed.loaded' })
    if (options.expired === 'keep' || options.expired === 'show')
      return undefined
    // Overlapping loads share one run, so they take the store's lock once, not one after another. A
    // failed run, or a later sign-in whose access key expired, leaves an expired session. The next
    // load empties it.
    if (!options.locked && emptying?.session === session) {
      await emptying.run.catch(() => undefined)
      const current = context().session
      return current && Session.expired(current) ? load(options) : current
    }
    // The read and the empty write run under the lock, so a refresh in another tab never saves a
    // successor between them, which the write would erase.
    const empty = async (hold?: Hold) => {
      // Another tab can hold a newer session than this instance's expired copy, which stays. Outside
      // a page, the revocation's entry reads beside the session.
      const page = !!Api.page()
      // Without a lock that serializes the store's sign-outs, no entry takes the token.
      const serialized = hold?.store === true || store?.local === true
      const [latest, entry] = await Promise.all([
        reload(),
        !page && serialized && session.refreshToken
          ? unanswered.read()
          : undefined,
      ])
      if (!latest || !Session.expired(latest)) {
        actor.send(loadedEvent())
        return { latest }
      }
      // Outside a page, a process can exit once the load returns no session, such as a CLI that
      // prints that the user is signed out, before the revocation starts. The entry thus takes the
      // token beside the empty write, so the next sign-out sends it.
      const { refreshToken } = latest
      const ahead = machines.ahead({
        entry,
        erased: true,
        page,
        pending: entry?.filter((token) => token !== refreshToken) ?? [],
        serialized,
        token: refreshToken,
      })
      const recorded = ahead && unanswered.write(ahead)
      // The next authorization renews the expired session, and the status shows it while one runs.
      set(undefined, { renewing: latest })
      // Another context can sign in right after the empty write, so the read before it covers no
      // later reload.
      reconciled = Number.NEGATIVE_INFINITY
      // The read covers the authorizations in progress, so their later loads read the store no more.
      actor.send({ type: 'lapsed.checked' })
      const [held] = await Promise.all([recorded, writes?.flush()]).catch(
        async (error) => {
          // The store still holds the session, which the next sign-out ends. A refresh can rotate its
          // token before then, and a revocation of a rotated token counts as a reuse, so the entry
          // gives the token up. A token that an earlier revocation left there stays.
          const tokens = await recorded
          if (tokens && !entry?.some((token) => token === refreshToken))
            await unanswered.write(
              tokens.filter((token) => token !== refreshToken),
            )
          throw error
        },
      )
      return { expired: latest, recorded: held !== undefined }
    }
    const run = options.locked ? empty(options.hold) : exclusive(empty)
    if (!options.locked) emptying = { run, session }
    const result = await run.finally(() => {
      if (emptying?.run === run) emptying = undefined
    })
    if (!result.expired) return result.latest
    // The store no longer holds the refresh token, so no sign-out revokes it. The revocation runs
    // beside a renewal, so the renewal waits for no round trip, and it rejects nothing.
    void revokeExpired(result.expired, { recorded: result.recorded })
    return undefined
  }

  /** Resolves whether the instance or its store holds a signed-out mark. Never rejects. */
  async function signedOut() {
    if (!actor && markedLocal) return true
    // Another context on the store can sign in after the sign-out here, and its message can come
    // late, or never outside a page. An adopted session clears the instance's copy of the mark.
    if (actor && context().marked) {
      // A sign-out here ends the stored session, and its end can need the lock that the caller
      // holds, so the call waits for no sign-out.
      if (context().signingOut) return true
      // Overlapping calls share one read, so the hooks run once for the session that it adopts.
      marking ??= (async () => {
        // The read adopts the stored session as another tab's message does. A sign-out that starts
        // during the read overtakes it, and a failed read keeps the mark, so the call never rejects.
        const hooks = await adopt({ marked: true, signOut: false }).catch(
          () => undefined,
        )
        // The plugins' hooks run beside the call, since a caller can hold the lock that a hook takes.
        void (async () => hooks?.())().catch(() => undefined)
      })().finally(() => {
        marking = undefined
      })
      await marking
      return context().marked
    }
    const marks = await Promise.all(
      [`${name}:signed-out`, `${name}:signed-out:logout`].map((key) =>
        (async () => store?.getItem(key))().then(
          (value) => value === true || typeof value === 'string',
          () => false,
        ),
      ),
    )
    // A logout in progress marks the store with its ID, as does a logout outside a browser after
    // its end.
    return marks.includes(true)
  }

  return {
    actor,
    async authorize(fn, options = {}) {
      const { before, lock = true } = options
      if (!actor) {
        await before?.({ contended: false })
        return await fn({ overtaken: () => false })
      }
      // Only the first authorization of the instance takes the lock. A nested one, or one beside
      // another, runs as it is, since the one that holds the lock can wait for it. One beside an
      // authorization that a sign-out overtook takes no lock either, since it would wait for the
      // answer that nothing needs.
      const first = authorizations.size === 0 && context().delegations === 0
      if (before) {
        // The authorization counts at once, so `settled` and the reads wait for it, also while
        // `before` runs, which holds no status.
        let settle = () => {}
        const entry = new Promise<void>((resolve) => {
          settle = resolve
        })
        authorizations.set(entry, undefined)
        // The machine counts `before` too, so a read without a session, such as of the access
        // token, waits for it, and then for the authorization that follows it.
        actor.send({ type: 'preflight.start' })
        let busy = !first
        try {
          busy = busy || (await contended())
          await before({ contended: busy })
        } catch (error) {
          authorizations.delete(entry)
          actor.send({ type: 'preflight.end' })
          settle()
          throw error
        }
        // The authorization replaces the entry in the same turn, so `settled` waits on. It
        // starts before the preflight ends, so the machine is never idle between them.
        const result = run(busy)
        actor.send({ type: 'preflight.end' })
        authorizations.delete(entry)
        void result.then(settle, settle)
        return await result
      }
      return await run()

      async function run(contended?: boolean) {
        const id = Symbol('authorization')
        actor!.send({ id, type: 'authorize.start' })
        const runFn = () =>
          fn({ overtaken: () => !context().standing.includes(id) })
        const promise =
          first && lock ? serialized(runFn, { contended }) : runFn()
        const entry = promise.then(
          () => undefined,
          () => undefined,
        )
        authorizations.set(entry, id)
        try {
          return await promise
        } finally {
          authorizations.delete(entry)
          actor!.send({ id, type: 'authorize.end' })
        }
      }
    },
    change(options = {}) {
      // An instance without a session, such as a backend's, serves many users at once, so no
      // change of one user's overtakes another's.
      if (!actor)
        return {
          async check() {},
          async commit(session) {
            if (!session) return
            // A sign-in clears the signed-out mark, as `change.commit` clears the machine's.
            if (!options.update) markedLocal = false
            // A throw of `onSet`, synchronous or not, never discards the tokens of the commit.
            await (async () => options.onSet?.(session))().catch(
              () => undefined,
            )
            const queue = options.hold ? deferred.get(options.hold) : undefined
            if (queue) queue.push(() => runSignIn(session))
            else await runSignIn(session)
          },
          fail: (error) => Promise.reject(error),
          overtaken: () => false,
          refused: () => false,
          release() {},
          prepare: () => Promise.resolve(undefined),
          async unsent() {},
          withdraw: () => Promise.resolve(),
        }

      // The context when the change starts, such as whether a sign-out runs, which a restore reads.
      const started = context()
      // When the change started, which orders it after the logouts of other tabs.
      const startedAt = Date.now()
      // The instance's chain when the change starts, which a sign-in requests its access key on. A
      // change that waits for the stored selection starts on the loaded chain. The handler runs
      // before the request's own wait for the same read ends.
      let startedChain = options.chainId ?? chainId()
      void options.loading?.then(() => {
        startedChain = options.chainId ?? chainId()
      })
      // A refresh records its pending rotation before its request, and its new token at the commit.
      let history = options.sent
        ? (options.rotations?.catch(() => undefined) ?? rotations.read())
        : undefined
      // A refresh whose record of the pending rotation fails sends no request, so it rotated nothing.
      let sending: 'possible' | 'refused' = 'possible'
      // The record of the pending rotation that opened its own replay window, if any.
      let opened: Rotation | undefined
      // The `id` of the record of the pending rotation that `prepare` wrote, which `withdraw` removes.
      let recorded: string | undefined
      /** Returns whether a change that overtakes this one completed since it started. */
      const overtaken = () =>
        machines.overtaken({
          current: context(),
          excused: remoteEnds.filter(
            (end) => end.at < startedAt && end.signOuts > started.signOuts,
          ).length,
          followsSignOut: options.followsSignOut,
          restore: options.restore,
          started,
          update: options.update,
        })
      // A sign-in that finishes after sign-out can set a new server session, so it ends that
      // session again, unless a newer change already followed the sign-out.
      const superseded = async (
        session?: Session.Any,
        error?: unknown,
        failure: FailOptions = {},
      ) => {
        // An update that sent no refresh token, such as the account of a session without an access key,
        // holds the tokens that the sign-out ended already.
        if (options.update && !options.sent) return new SupersededError()
        // A refresh that a sign-out or a refusal overtook rotated the token that the sign-out or the
        // refusal holds, so it skips that token, and the refresh revokes its own new one. A refresh sets no
        // Tempo ID session, so it sends no logout, which would end another tab's later sign-in.
        if (options.sent && machines.ended({ current: context(), started })) {
          // Only a refresh that sent no request, or that Tempo ID refused at each attempt, rotated
          // nothing, so the sign-out revokes the token it sent. A refused redirect sent no token on. An unanswered attempt may have rotated it, so the sign-out
          // skips that token.
          const refused =
            sending === 'refused' ||
            (!failure.unanswered &&
              error instanceof RequestError &&
              (Api.redirectRefused(error) ||
                (error.status >= 400 && error.status < 500)))
          if (session) rotated.set(options.sent, undefined)
          else if (!refused) rotated.set(options.sent, { error })
          const marks = (() => {
            // Tempo ID answered with new tokens, so the sent token is rotated. Another tab's
            // sign-out that waits for the lock holds that token, and reads no `rotated` of this
            // instance, so it finds the token in the store's revoked digests.
            if (session) return true
            // A sign-out clears `rotated` before it takes the lock, so the end of a refusal, which
            // waits for the lock, finds the token in the digests too, also after an attempt
            // without an answer.
            return !refused && machines.refused({ current: context(), started })
          })()
          const { sent } = options
          // Only this instance holds the new token, and the sign-out skips the sent one. A
          // revocation without an answer keeps the new token for the next sign-out, and rejects.
          const received = session?.refreshToken
          // The revocation reads no digest, so it runs beside their write. The write completes
          // before the lock releases, also after a revocation without an answer.
          const [, unrevoked] = await Promise.all([
            marks
              ? revoked.read().then((digests) => revoked.write(digests, [sent]))
              : undefined,
            session
              ? settle(
                  signOut(session, { logout: false }).catch(
                    async (error: unknown) => {
                      if (received)
                        await retain(received, {
                          logouts: obtainedLogouts,
                        })
                      throw error
                    },
                  ),
                )
              : undefined,
          ])
          if (unrevoked) throw unrevoked.error
          return new SupersededError()
        }
        // For 30 seconds after a rotation, Tempo ID returns the same tokens for the rotated token. A
        // context that holds no shared lock, such as another process on the same store, can save
        // those tokens first, and the instance adopts them. They are the live session, so the refresh
        // revokes nothing.
        // The refresh still records its rotation, so a context that holds the sent token skips it.
        if (
          session?.refreshToken &&
          session.refreshToken === context().session?.refreshToken
        ) {
          // The other context can have recorded later rotations since this refresh read the list, so
          // the write starts from a new read. A failed read marks earlier rotations as unknown.
          if (options.sent && history)
            await rotations
              .write(await rotations.read(), {
                expiresAt: session.expiresAt,
                from: options.sent,
                to: session.refreshToken,
              })
              .catch(() => undefined)
          return new SupersededError()
        }
        // A native sign-in can leave an issued token but never a browser session.
        // Revoking a late token must not sign out another user in the browser.
        if (options.transport === 'native') {
          if (session) await signOut(session, { logout: false })
          return new SupersededError()
        }
        // A refresh that a sign-in overtook rotated the token of the session that the sign-in
        // replaced. The refresh revokes its own new token, and marks both tokens revoked under the
        // lock, so the sign-in's revocation of the rotated token, which counts as a reuse, never runs.
        // A refresh whose session a read of the store emptied, such as after another context's
        // sign-out, revokes its new token the same way, since no store holds it.
        // An empty session follows the sign-out below.
        if (options.sent && session) {
          const sent = options.sent
          rotated.set(sent, undefined)
          // The sent token is marked as revoked and ended before the revocation, which can receive no
          // answer. Only this instance holds the new token, so a sign-in in another context that holds
          // the sent token skips it, also after a failed write of the revoked digests.
          // The rotations are read again, since a context without a shared lock, such as another
          // process, can have recorded rotations since the refresh read them.
          const [digests, entries] = await Promise.all([
            revoked.read(),
            rotations.read(),
          ])
          // Such a context can receive the same new token through the rotation grace period, and
          // hold it or send it. A revocation of that token counts as a reuse, so it stays live. Its
          // record of the rotation also stays.
          const received = session.refreshToken!
          const known = entries?.find((entry) => entry.from === digest(sent))
          // A browser's Web Locks span every context on the store, and the refresh holds them, so
          // no other context received the new token, also after a failed read of the rotations.
          const spansContexts =
            typeof indexedDB !== 'undefined' && !!SiteStorage.locks()
          const shared = machines.shares({
            digest: digest(received),
            digests,
            entries,
            received,
            spansContexts,
          })
          await Promise.all([
            revoked.write(digests, [sent]),
            known?.to
              ? undefined
              : rotations.write(entries, { from: sent }).catch(() => undefined),
          ])
          if (shared) return new SupersededError()
          // Only a revocation without an answer enters the unanswered entry, so the next sign-out
          // sends it again.
          const failed = await signOut(session, {
            logout: false,
            onRevoked: () =>
              revoked.write(digests, [sent, session.refreshToken!]),
          }).then(
            () => false,
            () => true,
          )
          // No store holds the new token, so a failed write of the entry keeps it in the instance.
          if (failed) await retain(received, { logouts: obtainedLogouts })
          return new SupersededError()
        }
        // A refresh that a sign-in overtook, and that received no answer, may have rotated the
        // replaced token, so the sign-in's revocation skips that token. Only a refresh that sent no
        // request, or that Tempo ID refused at each attempt, rotated nothing.
        if (options.sent && !session && context().session) {
          const refused =
            sending === 'refused' ||
            (!failure.unanswered &&
              error instanceof RequestError &&
              (Api.redirectRefused(error) ||
                (error.status >= 400 && error.status < 500)))
          if (!refused) rotated.set(options.sent, { error })
        }
        // A restore, such as `authorize`, reads a Tempo ID session and sets none, so it sends no
        // logout, which would end a Tempo ID session that another tab started since. Only a sign-out
        // with `everywhere` logs out. A logout that succeeds revokes the restore's tokens, so the
        // restore revokes them only after a logout that Tempo ID refused.
        if (options.restore) {
          if (session) await revokeRestored(session, started)
          return new SupersededError()
        }
        // A sign-in that sent no credential started no Tempo ID session, so it has none to end.
        if (failure.unsent) return new SupersededError()
        const current = context()
        if (current.signedOut === current.version) {
          const logout = machines.loggedOut({ current, started })
          // The logout of an overtaken sign-in revokes the tokens of a restore in progress too, and
          // no restore waits for it, so it counts from its start as one of unknown outcome.
          if (logout) actor.send({ type: 'logout.unknown' })
          // Other tabs on a local store end their sessions once this logout can have revoked them, as
          // after a sign-out's logout, also when that one was refused.
          const at = Date.now()
          const ends = (answered: boolean) =>
            broadcast({
              ...(answered ? { answered } : {}),
              at,
              logout: true,
              signOut: false,
            })
          await signOut(session, {
            logout,
            onLoggedOut: () => ends(true),
            onLogoutUnknown: () => ends(false),
          })
        }
        return new SupersededError()
      }
      if (options.signIn) signIns.add(overtaken)
      return {
        async check() {
          if (overtaken()) throw await superseded()
        },
        release() {
          signIns.delete(overtaken)
        },
        async commit(session, failure, { expected } = {}) {
          signIns.delete(overtaken)
          if (overtaken()) {
            if (session) throw await superseded(session)
            // A refusal after an unanswered attempt leaves the rotation of the sent token unknown, so
            // the sign-out skips that token, as for a failed change.
            if (failure?.unanswered)
              throw await superseded(undefined, failure.error, failure)
            return
          }
          // An empty result, such as an `authorize` that found no Tempo ID session, never empties a
          // session that a newer change set.
          if (!session && context().version !== started.version) return
          if (
            !session &&
            !machines.empties({
              current: context().session,
              failed: writes?.failed() ?? false,
            })
          ) {
            actor.send(loadedEvent())
            return
          }
          // A sign-in replaces the session that the instance holds, whose refresh token no later
          // sign-out reads.
          const signIn = !!session && !options.update && !options.restore
          const replaced = signIn ? context().session : undefined
          const revocable = machines.revokesReplaced({
            held: context().session,
            session,
            update: !!options.update,
          })
          // Another context, such as a second run of a CLI's login, can have saved a session that this
          // instance never read. The sign-in's save replaces it, so the read starts before the save,
          // and the sign-in never waits for it.
          const overwriting = signIn ? readRecord() : undefined
          const readAt = Date.now()
          const since = obtained
          const obtainedAt = { ended: obtainedEnded, remote: obtainedLogouts }
          const replacedGrantId = context().grant.id
          const kept = moved(session, {
            chainId: chainId(),
            startedChain,
            update: !!options.update,
          })
          // An update whose access keys expired while its request ran, such as a refresh, never
          // commits an expired session back to `signedIn` or writes it to the store. It empties
          // the session for renewal, marks the rotated token ended so a waiting sign-out skips it,
          // records the live token in `unanswered` under the lock so another instance's sign-out
          // revokes it before resolving, and revokes the unused refresh token.
          if (options.update && kept && Session.expired(kept)) {
            const sent =
              options.sent && options.sent !== kept.refreshToken
                ? options.sent
                : undefined
            const apply = async () => {
              if (!options.locked && overtaken())
                return {
                  finishRevoke: undefined,
                  launchRevoke: false,
                  overtaken: true,
                  queued: undefined,
                  revoking: undefined,
                  saved: undefined,
                } as const
              let finishRevoke:
                | ((result: { error: unknown } | undefined) => void)
                | undefined
              const revoking = kept.refreshToken
                ? new Promise<{ error: unknown } | undefined>((resolve) => {
                    finishRevoke = resolve
                  })
                : undefined
              if (revoking) expiredRevocations.add(revoking)
              try {
                const beforeEmpty = kept.refreshToken ? read() : undefined
                set(undefined, { renewing: kept })
                if (sent) rotated.set(sent, undefined)
                let launchRevoke = false
                let queued: 'deferred' | 'retained' | 'store' | undefined
                const recordExpired =
                  sent || kept.refreshToken
                    ? (async () => {
                        const [digests, entries, earlier, stored] =
                          await Promise.all([
                            revoked.read(),
                            rotations.read(),
                            kept.refreshToken && store
                              ? unanswered.read()
                              : undefined,
                            beforeEmpty,
                          ])
                        const known = sent
                          ? entries?.find(
                              (entry) => entry.from === digest(sent),
                            )
                          : undefined
                        const spansContexts =
                          typeof indexedDB !== 'undefined' &&
                          !!SiteStorage.locks()
                        const decision =
                          kept.refreshToken &&
                          machines.restored({
                            current: context(),
                            started,
                            starts: [...remotes.values()],
                          }) !== true
                            ? machines.revokesExpired({
                                digest: digest(kept.refreshToken),
                                digests,
                                entries,
                                received: kept.refreshToken,
                                rotated: !!sent,
                                rotatedLocally: rotated.has(kept.refreshToken),
                                since,
                                spansContexts,
                                stored: stored?.refreshToken,
                              })
                            : 'drop'
                        launchRevoke = decision !== 'drop'
                        const queue =
                          decision === 'revoke' ? kept.refreshToken : undefined
                        const [, , persisted] = await Promise.all([
                          sent ? revoked.write(digests, [sent]) : undefined,
                          // Skip writing a truncated marker after a failed read so a peer's
                          // recorded rotation for `sent` stays intact for recovery checks.
                          sent && entries && !known?.to
                            ? rotations
                                .write(entries, { from: sent })
                                .catch(() => undefined)
                            : undefined,
                          queue && earlier
                            ? unanswered.write([
                                ...earlier.filter((token) => token !== queue),
                                queue,
                              ])
                            : undefined,
                        ])
                        if (queue && !persisted) {
                          const keptRetained = machines.retains({
                            live: [queue],
                            logouts: context().logouts.remote,
                            persisted: undefined,
                            retained,
                            unsaved: [queue],
                          })
                          for (const [token, remote] of keptRetained)
                            retained.set(token, remote)
                        }
                        if (queue)
                          queued = persisted?.includes(queue)
                            ? 'store'
                            : retained.has(queue)
                              ? 'retained'
                              : undefined
                        if (decision === 'keep' && kept.refreshToken) {
                          deferredSuccessors.set(kept.refreshToken, {
                            rotated: !!sent,
                            since,
                            started,
                          })
                          queued = 'deferred'
                        }
                      })()
                    : undefined
                const [saved] = await Promise.all([
                  writes?.flush().then(
                    () => undefined,
                    (error: unknown) => ({ error }),
                  ),
                  recordExpired,
                ])
                if (revoking && !launchRevoke) {
                  expiredRevocations.delete(revoking)
                  finishRevoke?.(undefined)
                }
                return {
                  finishRevoke,
                  launchRevoke,
                  overtaken: false,
                  queued,
                  revoking,
                  saved,
                } as const
              } catch (error) {
                if (revoking) {
                  expiredRevocations.delete(revoking)
                  finishRevoke?.(undefined)
                }
                throw error
              }
            }
            const outcome = options.locked
              ? await apply()
              : await exclusive(apply, { counted: false })
            if (outcome.overtaken) throw await superseded(session)
            // The revocation runs beside the commit, so the update waits for no round trip, and it
            // rejects nothing.
            if (outcome.revoking && outcome.launchRevoke) {
              const { finishRevoke, revoking } = outcome
              void revokeExpiredUpdate(kept, started, {
                queued: outcome.queued,
                rotated: !!sent,
                since,
              }).then(
                (failed) => {
                  expiredRevocations.delete(revoking)
                  finishRevoke?.(failed)
                },
                (error: unknown) => {
                  expiredRevocations.delete(revoking)
                  finishRevoke?.({ error })
                },
              )
            }
            if (outcome.saved) throw outcome.saved.error
            return
          }
          // A sign-in that a switch overtook holds no access key or account on the instance's chain, so
          // the instance reads the account there.
          const unread =
            !!kept && kept !== session && !kept.account && !kept.accessKey
          // A restore, such as `authorize`, reads the same Tempo ID session, so it overtakes none.
          // An update of the session that the store holds writes nothing, so the other instances on
          // the store read no message, and take no lock to read the store again.
          // A synchronous throw of `onSet` never discards the tokens that Tempo ID already issued, as
          // a rejection of its promise never does.
          const afterSet = (() => {
            if (!kept) return undefined
            try {
              return options.onSet?.(kept)
            } catch {
              return undefined
            }
          })()
          if (options.localAccount && kept?.account)
            localAccounts.add(kept.account)
          const replacement: Replacement | undefined = revocable?.refreshToken
            ? {
                disconnected: false,
                session: revocable,
                tokens: new Set([revocable.refreshToken]),
              }
            : undefined
          if (replacement) replacements.add(replacement)
          set(kept, {
            expected,
            grant:
              kept && !options.update
                ? {
                    // React Native provides getRandomValues without randomUUID.
                    id: crypto.randomUUID?.() ?? Bytes.toHex(Bytes.random(16)),
                    source: 'local',
                    version: context().version + 1,
                  }
                : undefined,
            saved: !!options.update && !!options.stored && !writes?.failed(),
            signIn,
            update: !!options.update,
          })
          if (signIn) signedIn = Date.now()
          // Tempo ID issued the tokens before the commit, so only a logout from now on ends them.
          const issued = context()
          // The mark clears beside the save, and before any later sign-out sets it, so a sign-out
          // that starts during the save keeps its mark. The instance holds the session already.
          // A guest session starts no Tempo ID session, so the mark of a sign-out stays, and the next
          // sign-in still requests `prompt=login`.
          const clears =
            !!session &&
            !Session.guest(session) &&
            !options.update &&
            machines.clears({ current: context(), started })
          if (clears) actor.send({ type: 'change.commit' })
          // A failed write leaves the rotation pending, so no context revokes the sent token.
          const rotation =
            options.sent && session?.refreshToken && history
              ? (async () =>
                  rotations.write(await history, {
                    expiresAt: session.expiresAt,
                    from: options.sent!,
                    to: session.refreshToken,
                  }))().catch(() => undefined)
              : undefined
          const committed = context().version
          const [saved] = await Promise.all([
            writes?.flush().then(
              () => undefined,
              (error: unknown) => ({ error }),
            ),
            clears ? mark(false) : undefined,
            rotation,
            afterSet
              ? Promise.resolve(afterSet).catch(() => undefined)
              : undefined,
          ])
          if (saved) {
            if (replacement) replacements.delete(replacement)
            // A failed save rejects the sign-in, so the instance holds none of its session, unless a
            // later change replaced it. No store holds its refresh token, which ends beside the
            // rejection. A revocation without an answer keeps the token for the next sign-out.
            if (signIn && kept && context().version === committed) {
              actor.send({ type: 'change.refuse' })
              void revokeUnsaved(kept, issued)
            }
            throw saved.error
          }
          // Another context, such as another process's sign-in, takes no lock, so it can save its session
          // or empty the store after the read of `expected`. The store keeps it, and so does the instance.
          const displaced = expected ? writes?.displaced() : undefined
          if (displaced) {
            if (replacement) replacements.delete(replacement)
            if (context().version === committed) {
              const [read, loaded] = await Promise.all([
                // A record that the library cannot read holds no session, as at a reload.
                writes!.storage
                  .load(displaced.value)
                  .then((module) =>
                    writes!.storage.decode(displaced.value, module),
                  )
                  .catch(() => undefined),
                chainLoaded(),
              ])
              const current = context().session
              if (context().version === committed) {
                const stored = machines.arranged({
                  chainId: loaded ? chainId() : undefined,
                  current,
                  stored: read?.session,
                })
                actor.send({
                  grantId: read?.grantId,
                  session: stored,
                  signIn: machines.switches({ current, stored }),
                  type: 'adopt',
                })
                // Another process posts no message of its sign-in or sign-out, so their hooks run
                // here, as at a reload. The commit throws, so it runs none.
                const adopted = context().session
                if (machines.signsIn({ current, session: adopted }))
                  void runSignIn(adopted!).catch(() => undefined)
                if (
                  machines.endsOnReload({
                    current,
                    renewing: context().renewing,
                    session: context().session,
                  })
                )
                  void (async () => onSignOut?.())().catch(() => undefined)
              }
            }
            // No store holds the new refresh token. Unless another context recorded it before this
            // change, the rotation names no successor, so the revocation below ends it.
            const known = await history
            if (
              options.sent &&
              !known?.some((entry) => entry.to === session?.refreshToken)
            )
              await rotations
                .write(await rotations.read(), { from: options.sent })
                .catch(() => undefined)
            throw await superseded(session)
          }
          // A throw of `onSaved` never rejects a saved sign-in, or skips its revocations and hooks.
          try {
            options.onSaved?.()
          } catch {}
          // The revocation runs beside the sign-in or the restore, such as `authorize`, so the change
          // waits for no round trip, and it rejects nothing.
          if (revocable)
            void revokeReplaced(revocable, {
              commit: {
                context: issued,
                grantId: replacedGrantId,
                obtained: obtainedAt,
                replacement,
                successorGrantId: issued.grant.id,
              },
              since,
            })
          if (overwriting)
            void overwriting.then(async (record) => {
              const overwritten = machines.overwrites({
                held: replaced,
                stored: record?.session,
              })
              if (!overwritten) return
              // Another context's sign-in that ran beside this one, such as a second run of a CLI's
              // login, keeps its session when this one ranks no newer, so this instance takes that
              // session back and revokes its own token, which only it holds.
              if (kept && machines.yields({ kept, overwritten }))
                await yieldTo(overwritten, {
                  grantId: record?.grantId,
                  kept,
                  replaced,
                  since: readAt,
                })
              else await revokeReplaced(overwritten, { since: readAt })
            })
          if (kept) {
            const queue = options.hold ? deferred.get(options.hold) : undefined
            if (queue) queue.push(() => runSignIn(kept))
            else await runSignIn(kept)
          }
          if (kept && unread) onMoved?.(kept)
        },
        fail: async (error, failure = {}) => {
          signIns.delete(overtaken)
          if (overtaken()) throw await superseded(undefined, error, failure)
          // A refusal empties only the session that this change started from, not a newer sign-in's.
          if (
            error instanceof RequestError &&
            error.signedIn &&
            context().version === started.version
          ) {
            const ended = context().session
            actor?.send({ type: 'change.refuse' })
            // The store empties under the lock, beside the revocation, after any refresh that holds the
            // lock, so the rejection waits for no round trip. It rejects nothing.
            if (ended) void endRefused(ended, context())
            else if (
              machines.empties({
                current: ended,
                failed: writes?.failed() ?? false,
              })
            ) {
              actor?.send({ type: 'save' })
              await writes?.flush()
            }
          }
          throw error
        },
        overtaken,
        refused: () => machines.refused({ current: context(), started }),
        prepare: (() => {
          function prepare(options: {
            atomic?: boolean | undefined
            join: (entry: Rotation | undefined) => PrepareJoin
          }): Promise<PrepareAborted | PrepareResult | undefined>
          function prepare(options?: {
            atomic?: boolean | undefined
            sentAt?: number | undefined
          }): Promise<PrepareResult | undefined>
          async function prepare(
            parameters: {
              atomic?: boolean | undefined
              join?: ((entry: Rotation | undefined) => PrepareJoin) | undefined
              sentAt?: number | undefined
            } = {},
          ): Promise<PrepareAborted | PrepareResult | undefined> {
            const { atomic, join, sentAt: given } = parameters
            if (!options.sent || !store || !history) return undefined
            const sent = options.sent
            const key = digest(sent)
            // React Native provides getRandomValues without randomUUID.
            const id = crypto.randomUUID?.() ?? Bytes.toHex(Bytes.random(16))
            // A write of the list that the refresh read drops a record that another context wrote
            // since the read, such as a process whose lease ended, or one of an earlier release.
            // The conditional write runs on the latest list instead, keeping concurrent completed
            // rotations and newer replay windows intact, and reporting any contested record.
            if ((atomic || join) && store.update) {
              const aborted = Symbol('aborted')
              const completed = Symbol('completed')
              const outcome = await store
                .update(`${name}:rotated`, (value) => {
                  const known = Array.isArray(value)
                    ? (value as readonly Rotation[])
                    : []
                  const existing = known.find((entry) => entry.from === key)
                  if (existing?.to) throw completed
                  const decision = join
                    ? join(existing)
                    : { abort: false, sentAt: given }
                  if (decision.abort)
                    throw { earlier: decision.earlier, tag: aborted }
                  const openedAt =
                    decision.sentAt === undefined ? Date.now() : undefined
                  const next = rotations.next(known, {
                    from: sent,
                    id,
                    sentAt: decision.sentAt ?? openedAt,
                  })
                  return {
                    result: {
                      contested: existing !== undefined,
                      earlier: decision.earlier,
                      entries: next,
                      openedAt,
                    },
                    value: next,
                  }
                })
                .catch((error: unknown) => {
                  if (error === completed) return { completed: true as const }
                  if (
                    typeof error === 'object' &&
                    error !== null &&
                    'tag' in error &&
                    (error as { tag: unknown }).tag === aborted
                  )
                    return {
                      aborted: true as const,
                      earlier: (error as { earlier?: number | undefined })
                        .earlier,
                    }
                  return undefined
                })
              if (outcome) {
                if ('completed' in outcome) {
                  sending = 'possible'
                  return undefined
                }
                if ('aborted' in outcome) {
                  sending = 'refused'
                  return { aborted: true, earlier: outcome.earlier }
                }
                sending = 'possible'
                history = Promise.resolve(outcome.entries)
                // Only a record that replaced no other context's pending record can be removed. A
                // contested record replaced, or may have replaced, another context's pending
                // rotation of the same token, which must stay so a later sign-in never revokes that
                // token.
                recorded = outcome.contested ? undefined : id
                const entry = outcome.entries.find((entry) => entry.id === id)!
                opened = outcome.openedAt !== undefined ? entry : undefined
                return {
                  contested: outcome.contested,
                  earlier: outcome.earlier,
                  entry,
                  openedAt: outcome.openedAt,
                }
              }
            }
            // A write from the earlier read would drop a successor that another context recorded
            // since. After a failed read, the record starts from the earlier read.
            const known = join
              ? ((await rotations.read()) ?? (await history))
              : await history
            // A context without a shared lock, such as another process, can have rotated the token
            // already. Its record of the successor stays, and the refresh writes none.
            if (known?.some((entry) => entry.from === key && entry.to)) {
              sending = 'possible'
              return undefined
            }
            // The window of a send that another context recorded since the earlier read bounds this one.
            const decision = join
              ? join(known?.find((entry) => entry.from === key && !entry.to))
              : { abort: false, sentAt: given }
            if (decision.abort) {
              sending = 'refused'
              return { aborted: true, earlier: decision.earlier }
            }
            const openedAt =
              decision.sentAt === undefined ? Date.now() : undefined
            // Without a conditional write, such as after a failed one, another context's record can
            // be lost, so the record is contested.
            // On a local store or a browser store serialized by Web Locks, `exclusive` serializes
            // every context on the store, so `known` holds the latest list even without `update`.
            // Without that serialization or a conditional write, another context's record can be
            // lost, so the record is contested.
            const spansContexts =
              typeof indexedDB !== 'undefined' && !!SiteStorage.locks()
            const contested =
              atomic && !store.update && (store.local === true || spansContexts)
                ? known === undefined ||
                  known.some((entry) => entry.from === key)
                : true
            const entries = await rotations
              .write(known, {
                from: sent,
                id,
                sentAt: decision.sentAt ?? openedAt,
              })
              .catch((error) => {
                sending = 'refused'
                throw error
              })
            sending = 'possible'
            history = Promise.resolve(entries)
            recorded = contested ? undefined : id
            const entry = entries.find((entry) => entry.id === id)!
            opened = openedAt !== undefined ? entry : undefined
            return {
              contested,
              earlier: decision.earlier,
              entry,
              openedAt,
            }
          }
          return prepare
        })(),
        async unsent() {
          if (!options.sent || !store || !opened) return
          const sent = options.sent
          const key = digest(sent)
          const record = opened
          // Another refresh that joined the window rewrote the entry at a later time, and may have sent.
          const matches = (entries: readonly Rotation[] | undefined) => {
            const entry = entries?.find(
              (entry) => entry.from === key && !entry.to,
            )
            return (
              !!entry &&
              entry.at === record.at &&
              entry.id === record.id &&
              entry.sentAt === record.sentAt
            )
          }
          if (store.update) {
            const unchanged = Symbol('unchanged')
            const entries = await store
              .update(`${name}:rotated`, (value) => {
                const current = Array.isArray(value)
                  ? (value as readonly Rotation[])
                  : undefined
                if (!current || !matches(current)) throw unchanged
                const next = rotations.next(current, { from: sent })
                return { result: next, value: next }
              })
              .catch((error: unknown) => {
                if (error === unchanged) return undefined
                throw error
              })
            if (entries) history = Promise.resolve(entries)
            return
          }
          // Without a conditional write, clear only where the lock spans every context on the store.
          // Elsewhere another process can save a completed rotation between the read and the write.
          const locks = !!SiteStorage.locks()
          const exclusiveStore =
            (typeof indexedDB !== 'undefined' && locks) ||
            (store.local === true && (locks || !!store.lock))
          if (!exclusiveStore) return
          const current = await rotations.read()
          if (!current || !matches(current)) return
          history = Promise.resolve(
            await rotations.write(current, { from: sent }),
          )
        },
        async withdraw() {
          sending = 'refused'
          opened = undefined
          const id = recorded
          recorded = undefined
          if (!id || !store) return
          const remove = (value: unknown) => {
            const entries = Array.isArray(value)
              ? (value as readonly Rotation[])
              : []
            if (!entries.some((entry) => entry.id === id)) return undefined
            // The list keeps its mark of missing rotations, also of an entry that the record
            // pushed out of a full list. A list that would hold no entry for the mark keeps the
            // record.
            const truncated =
              entries.length >= rotationLimit ||
              entries.some((entry) => entry.truncated)
            const [first, ...rest] = entries.filter((entry) => entry.id !== id)
            if (!first) return truncated ? entries : []
            return [
              { ...first, ...(truncated ? { truncated: true } : {}) },
              ...rest,
            ]
          }
          if (store.update) {
            await store
              .update(`${name}:rotated`, (value) => ({
                result: undefined,
                value: remove(value) ?? value,
              }))
              .catch(() => undefined)
            return
          }
          const entries = await rotations.read()
          const next = entries ? remove(entries) : undefined
          if (next)
            await store.setItem(`${name}:rotated`, next).catch(() => undefined)
        },
      }
    },
    async declined() {
      if (!actor) return false
      const snapshot = actor.getSnapshot()
      if (machines.declined(snapshot)) return true
      const starts = [...remotes.values()]
      return machines.departing(snapshot, { starts }) && (await signedOut())
    },
    async delegate(fn) {
      if (!actor) return await fn()
      const id = Symbol('delegation')
      actor.send({ id, type: 'delegate.start' })
      try {
        return await fn()
      } finally {
        actor.send({ id, type: 'delegate.end' })
      }
    },
    delegating: () =>
      actor !== undefined && actor.getSnapshot().context.delegations > 0,
    discard(session) {
      // A logout since the call can have ended the token, and a second revocation counts as a reuse.
      if (actor) void revokeUnsaved(session, context())
      else void revokeExpired(session, { unsaved: true })
    },
    async ended() {
      if (!actor || !context().signingOut) return false
      await waitFor(actor, (snapshot) => !snapshot.context.signingOut)
      return true
    },
    async emptied() {
      if (!actor || !context().signingOut?.pending) return false
      await waitFor(actor, (snapshot) => !snapshot.context.signingOut?.pending)
      return true
    },
    exclusive,
    async expiring() {
      if (!actor || !writes) return false
      // The next `load` takes a failed read, and reports it.
      startHydrate(actor, writes).catch(() => undefined)
      if (hydrating !== 'read') {
        const latest = await lapsing
        if (!latest) return false
        return lapsedRecord(latest.record, {
          chainId: latest.loaded ? chainId() : undefined,
        })
      }
      const { session } = context()
      return !!session && Session.expired(session)
    },
    get: () => actor?.getSnapshot().context.session,
    hydrate() {
      if (!actor) return
      if (machines.hydrates(actor.getSnapshot()))
        void load({ expired: 'show' }).catch(() => undefined)
      else actor.send({ type: 'hydrate.defer' })
    },
    async idle() {
      if (!actor || machines.idle(actor.getSnapshot())) return false
      // A callback can await this read, so its start releases the wait. Check again in case it
      // started an authorization synchronously, as the React plugin does.
      do {
        await waitFor(actor, machines.idle)
      } while (!machines.idle(actor.getSnapshot()))
      return true
    },
    lapsed: () => !!actor && machines.lapsed(actor.getSnapshot()),
    load,
    move(chainId) {
      actor?.send({ chainId, type: 'renewing.move' })
    },
    async preload(options = {}) {
      if (!actor || !writes) return
      if (hydrating === unclaimed) hydrating = undefined
      const attempt = startHydrate(actor, writes)
      await attempt.catch(() => {
        // A read that no caller waits for, such as at the instance's creation, answers no load.
        if (!options.retry) {
          unclaimed = attempt
          return
        }
        if (hydrating === attempt) hydrating = undefined
      })
    },
    preflight() {
      if (!actor) return () => {}
      let ended = false
      actor.send({ type: 'preflight.start' })
      return () => {
        if (ended) return
        ended = true
        actor.send({ type: 'preflight.end' })
      }
    },
    async read(fn) {
      if (!actor) return await fn()
      actor.send({ type: 'read.start' })
      try {
        return await fn()
      } finally {
        actor.send({ type: 'read.end' })
      }
    },
    async reads() {
      // An actor that stopped ends its reads with it, and notifies no later wait.
      if (!actor) return false
      const snapshot = actor.getSnapshot()
      if (snapshot.status !== 'active' || snapshot.context.reads === 0)
        return false
      // An actor that stops during the wait ends it, so the wait resolves, and never rejects.
      return await waitFor(actor, (snapshot) => snapshot.context.reads === 0)
        .then(() => true)
        .catch(() => false)
    },
    async contended() {
      const locks = SiteStorage.locks()
      if (!locks || !writes || authorizations.size > 0) return false
      // A query that rejects counts as no other authorization, so the read goes on.
      const { held = [] } = await locks.query().catch(() => ({ held: [] }))
      return held.some((lock) => lock.name === `${name}:authorize`)
    },
    refreshBlocked: () =>
      actor ? machines.refreshBlocked(actor.getSnapshot()) : false,
    reload,
    async stored() {
      if (!writes) return undefined
      // A record that the library cannot decode holds no session, as hydration reads it. Only a
      // failed read of the store, or a failed load of the account's module, rejects.
      const value = await writes.storage.read(name).catch((error: unknown) => {
        if (error instanceof StoreValue.InvalidValueError) return undefined
        throw error
      })
      const module = await writes.storage.load(value)
      try {
        return writes.storage.decode(value, module)?.session
      } catch {
        return undefined
      }
    },
    async successor(options) {
      const { entries, refreshToken } = options
      const last = entries
        ? rotations.last(entries, refreshToken)
        : refreshToken
      if (last === refreshToken) return refreshToken
      // A sign-out that failed to empty the store can still queue the token for its revocation, so a
      // refresh with it would sign the user in again.
      const queued = await unanswered.read()
      return !queued || queued.includes(last) ? refreshToken : last
    },
    renewing: () => actor?.getSnapshot().context.renewing,
    rotations: (options = {}) =>
      options.latest ? rotations.latest() : rotations.read(),
    async settled() {
      if (authorizations.size === 0) return false
      // An authorization that a sign-out overtook sets no session, so no read waits for it.
      const { standing } = context()
      const running = [...authorizations].flatMap(([entry, id]) =>
        id === undefined || standing.includes(id) ? [entry] : [],
      )
      if (running.length === 0) return false
      await Promise.all(running)
      return true
    },
    signedOut,
    signOut(options = {}) {
      // A sign-out in progress ends the session that this call ends too, unless a change followed
      // it, such as a sign-in. That session then ends in a sign-out of its own, after the first.
      // A shared sign-out still overtakes the changes in progress, such as a sign-in that started
      // after the first sign-out emptied the session. A call that ends the Tempo ID session never
      // shares one that keeps it.
      // The machine's `joins` guard decides whether the call joins.
      const everywhere = options.everywhere === true
      // A disconnection revoked the user's earlier tokens too, such as the one that the session's
      // sign-in replaced.
      if (options.revoked)
        for (const replacement of replacements)
          if (replacement.tokens.has(options.revoked))
            replacement.disconnected = true
      if (actor?.getSnapshot().can({ everywhere, type: 'signOut.join' })) {
        actor.send({ everywhere, type: 'signOut.join' })
        // A call during `signOut.start`, such as from a listener, finds no run yet, so it gets no page.
        if (!latest) return Promise.resolve(undefined)
        // The sign-in page returns to the run's own `returnTo`, so a call with another one gets no page.
        if (options.returnTo === latestReturnTo) return latest
        return latest.then(() => undefined)
      }
      const previous = latest
      latest = undefined
      latestReturnTo = undefined
      // The mark applies at once, so no `reauthorize` signs the user in while the sign-out runs.
      if (actor) actor.send({ everywhere, type: 'signOut.start' })
      else markedLocal = !everywhere
      // The store holds a mark during a logout too, since the Tempo ID session lasts until the
      // logout's answer. A reload before it, such as of the page, then authorizes nothing. The
      // logout's mark holds its ID under a key of its own, so its answer deletes no mark that
      // another context wrote since. React Native's shim provides `getRandomValues` only, which
      // `Bytes.random` needs.
      const logout = everywhere ? Bytes.toHex(Bytes.random(16)) : undefined
      // A page or a browser worker sends the browser's cookies with the logout. A server runtime
      // with `WorkerGlobalScope`, such as workerd, has no `location`, so `Api.page` excludes it.
      const browser = Api.page() !== undefined
      const marked = logout ? markLogout(logout, { browser }) : mark(true)
      const run: Promise<string | undefined> = (async () => {
        await previous?.catch(() => undefined)
        // The run resolves with the sign-in page, so a call that joins it, such as a second click
        // of a sign-out button, leaves for the same page.
        let signInUrl: string | undefined
        await Promise.all([
          end({
            cleanup: !everywhere,
            everywhere,
            logout,
            onSignInUrl: (url) => {
              signInUrl = url
            },
            returnTo: options.returnTo,
            revoked: options.revoked,
          }),
          marked,
        ]).catch(async (error: unknown) => {
          // A sign-out with `everywhere` that rejects, such as for a logout without a response, can
          // leave the browser's Tempo ID session, so the mark applies as without `everywhere`. The
          // machine's `sessionless` guard keeps it clear after a sign-in that followed.
          if (everywhere) {
            if (actor) actor.send({ type: 'signOut.reject' })
            else markedLocal = true
            if (!actor || context().marked) await mark(true)
          }
          throw error
        })
        // The logout ended the Tempo ID session, so its mark clears, unless a sign-out without
        // `everywhere` set the instance's own since. A reload during the logout drops this step,
        // so its mark stays until the next sign-in, since no context knows whether the logout ended
        // the Tempo ID session. Outside a browser, the signed-out mark of `markLogout` stays until
        // the next sign-in, since a system browser keeps its Tempo ID session.
        if (logout && !holdsMark())
          await (browser ? unmark(logout) : unmarkLogout(logout))
        return signInUrl
      })().finally(() => {
        // Each run follows the one before it, so the runs finish in the order that they started.
        actor?.send({ everywhere, type: 'signOut.finish' })
        adoptDeferred()
        if (latest === run) latest = undefined
      })
      latest = run
      latestReturnTo = options.returnTo
      return run
    },
    status: { get: getStatus, subscribe: subscribeStatus },
    subscribe(listener) {
      if (!actor) return () => {}
      // The clock decides only whether a session expired before the first load.
      const visible = (context: machines.session.Context) =>
        machines.visible(context, {
          expired: !!context.session && Session.expired(context.session),
        })
      let previous = visible(context())
      const subscription = actor.subscribe((snapshot) => {
        const session = visible(snapshot.context)
        if (session === previous) return
        const before = previous
        previous = session
        listener(session, before)
      })
      return () => subscription.unsubscribe()
    },
    unmark: () => mark(false),
    unread: () => !!actor && hydrating === undefined && context().version === 0,
    async waitAuthorization() {
      const locks = SiteStorage.locks()
      if (!locks || !writes) return context().session
      const signal = AbortSignal.timeout(authorizeWait)
      // The lock is granted once the other authorization ends, which commits its session to the
      // store. The read sends no `authorize.start`, so no status shows `pending` for it.
      await locks
        .request(`${name}:authorize`, { signal }, async () => {
          await reload({ hooks: true }).catch(() => undefined)
        })
        .catch((error: unknown) => {
          if (error !== signal.reason) throw error
        })
      return context().session
    },
  }

  /** Ends the session: at once in this instance, then at Tempo ID under the refresh lock. */
  async function end(options: {
    cleanup: boolean
    everywhere: boolean
    /** The ID of the logout of a sign-out with `everywhere`, which its messages name. */
    logout?: string | undefined
    onSignInUrl?: ((url: string) => void) | undefined
    returnTo?: string | undefined
    revoked?: string | undefined
  }) {
    const hydrated = await hydrate().catch(() => undefined)
    // A save in progress, such as a sign-in's, completes first, so the store holds no earlier
    // session than this instance's.
    const started = await flushed()
    // The first read of a new instance, such as a CLI's at its logout, serves as `before`, so the
    // sign-out reads the store no more before the lock. A change in this instance since reads it
    // again. Another process without a shared channel can save a refreshed session after that read.
    // The empty write then erases it, and the sign-out revokes the rotated token, as after a save
    // that lands after any read here, only one store round trip sooner.
    // A change here during the read, such as a sign-in, saves its session after the read started,
    // and a reload can set a session that the store held before it. The read then tells nothing of
    // the instance's session, so the sign-out waits for the writes and reads the store again.
    // A store that rejects the read, such as a Redis that is down, still holds what it held, so the
    // instance's session counts as the stored one, and the sign-out revokes its tokens.
    let unread = false
    const onError = () => {
      unread = true
    }
    let version = started
    let record =
      hydrated && started === 0
        ? { grantId: hydrated.grantId, session: hydrated.stored }
        : await readRecord({ onError })
    while (actor && context().version !== version) {
      version = await flushed()
      unread = false
      record = await readRecord({ onError })
    }
    // The instance's session is read after the store, with no wait before the sign-out empties it.
    // A refresh here that commits during the read rotated the token of the earlier session, so the
    // sign-out ends the session that it empties.
    const local = actor ? context().session : undefined
    const localGrantId = actor ? context().grant.id : undefined
    const before = unread ? local : record?.session
    // After a failed write, the store can hold an earlier copy of the session, or none, such as after
    // a sign-in whose save the store refused. The instance then holds the latest tokens.
    // Only the session that the failed write held counts, not one that the instance adopted since.
    const unsaved = !!local && writes?.unsaved() === local
    const logouts = obtainedLogouts
    const endedLogouts = obtainedEnded
    // The sign-out changes the session, so the time that the instance obtained its tokens is read first.
    const since = obtained
    // The time before the logout, which the message of its end names, as the sign-out's own does.
    const at = Date.now()
    // The session empties at once, also while a refresh in another tab holds the lock.
    const { cleanup, logout } = options
    actor?.send({ cleanup, logout, type: 'signOut' })
    const ownSignIns = actor ? context().signIns : 0
    const deferredRotated =
      deferredSuccessors.size > 0 ? new Set(rotated.keys()) : undefined
    rotated.clear()
    const emptied = settle(writes?.flush())
    onEmptied?.()

    // The revocation waits for the lock that a refresh holds, so it revokes the refresh token that
    // is current, never one that a refresh rotated. A refresh in another tab can save its rotated
    // token after the sign-out, so the store is read and emptied again.
    // Whether the logout can have revoked the Tempo ID session's tokens, which its end reported.
    let reported = false
    await exclusive(async (hold) => {
      // The empty session saves first, so the store holds another context's session only when that
      // context saved it after the sign-out. After a failed save, the store holds this instance's
      // earlier copy, or a newer one that another context saved since.
      // The revoked digests and the unanswered entry change only under the lock, so they are read
      // once, beside the store's session.
      let deferredReadError: unknown
      const [{ failed, latest }, entry, digests, entries] = await Promise.all([
        emptied.then(async (failed) => ({
          failed,
          latest: await readRecord(),
        })),
        unanswered.read(),
        revoked.read(),
        rotations.read({
          onError: (error) => {
            deferredReadError ??= error
          },
        }),
      ])
      const stored = latest?.session
      // After a failed write, another context without a shared channel, such as another process, can
      // have rotated the instance's token and signed out. A revocation of a rotated token counts as a
      // reuse, so the instance's own token ends only while the rotations show it unrotated.
      // Another tab's logout since the instance obtained its session revokes that session's tokens.
      // A store that holds an earlier copy of the instance's user never held the instance's tokens.
      const held =
        !before || !local || Session.subject(before) !== Session.subject(local)
      // A token that entered while the store held the mark of a logout is sent no more once another
      // tab's logout started or ended since, which can be that logout. A second revocation counts as
      // a reuse. The entry then drops it.
      const outlived = actor
        ? machines.outlived({
            current: context().logouts,
            marked,
            starts: [...remotes.values()],
          })
        : []
      const earlier = entry?.filter((token) => !outlived.includes(token))
      const revocable = (token: string | undefined) =>
        machines.revocable({
          entries,
          held,
          live:
            token && entries ? rotations.successor(entries, token) : undefined,
          remote: !!actor && context().logouts.remote !== logouts,
          revoked: options.revoked,
          since,
          token,
        })
      // The instance's session is read after the store, so a sign-in that commits during the read
      // counts as this instance's later sign-in, which the sign-out never ends.
      const current = actor ? context().session : undefined
      const endingOf = (sessions: {
        current: Session.Any | undefined
        stored: Session.Any | undefined
      }) =>
        machines.ending({
          ...sessions,
          before,
          failed: unsaved,
          local,
          successor: (token) =>
            entries ? rotations.successor(entries, token) : undefined,
        })
      const ending = endingOf({ current, stored })
      // The store then holds the instance's session again, or none.
      if (ending.empty)
        actor?.send(
          current
            ? { type: 'save' }
            : { cleanup, logout, type: 'signOut.empty' },
        )

      // A failed save still ends the server session and revokes the refresh token. Its error wins
      // over the sign-out's, since the store still holds the session.
      const saved = ending.empty ? await settle(writes?.flush()) : undefined
      const erased = failed ?? saved
      const ended = ending.session
      // A refresh that the sign-out overtook ended its own new session already.
      const skipped = ended?.refreshToken
        ? rotated.get(ended.refreshToken)
        : undefined
      // A refresh token that Tempo ID revoked already, such as at a disconnection, needs no
      // revocation. It still enters the store's revoked digests, so another context that holds it
      // sends no revocation of it, which would count as a reuse.
      // So does the token that another context's refresh rotated the revoked one to.
      const known =
        !!ended?.refreshToken &&
        !!options.revoked &&
        (ended.refreshToken === options.revoked ||
          (!!entries &&
            rotations.last(entries, options.revoked) === ended.refreshToken))
      const stale =
        unsaved && ended === local && !revocable(ended?.refreshToken)
      // Another tab's logout since the instance obtained its session can have revoked its tokens,
      // and a second revocation counts as a reuse.
      const loggedOut =
        !!actor &&
        ended === local &&
        machines.covered({
          current: context().logouts,
          obtained: { ended: endedLogouts, remote: logouts },
          starts: [...remotes.values()],
        })
      const revoking = (() => {
        if (
          known ||
          stale ||
          loggedOut ||
          (ended?.refreshToken && rotated.has(ended.refreshToken)) ||
          revoked.has(digests, ended)
        )
          return undefined
        if (!ended?.refreshToken || !entries) return ended
        // Another context's refresh can save its new tokens between the sign-out's read of the store
        // and its empty write, which erases them. The refresh records its rotation under the lock, so
        // the sign-out revokes the token that replaced the one it read.
        // A later rotation that is pending leaves its new token unknown. The sign-out then revokes the
        // last token that the rotations name, as for a session whose own rotation is pending, so no
        // sign-out resolves without a revocation.
        const live = rotations.last(entries, ended.refreshToken)
        if (live === ended.refreshToken) return ended
        if (revoked.has(digests, { refreshToken: live })) return undefined
        return { ...ended, refreshToken: live }
      })()
      // The revocations of earlier sign-outs without an answer run beside this one.
      // A token that the revoked digests hold received its answer, though its entry stayed, such as
      // after a failed write, so it is sent no more.
      // The instance's unsaved session, which no store holds, ends beside them too.
      const unsavedToken = revocable(ending.unsaved?.refreshToken)
        ? ending.unsaved?.refreshToken
        : undefined
      // Another context's sign-in can replace the session that this instance holds, or the one that
      // the sign-out read, beside the sign-out. That context finds the store empty, so it cannot
      // tell the sign-out from a stale read, and keeps the replaced token live. The replaced tokens
      // thus end here, beside the ended session's.
      const replacedTokens = machines.replacedTokens({
        earlier: [
          {
            grantId: unread ? localGrantId : record?.grantId,
            session: before,
          },
          // An unsaved session was never in the store, so no other context replaced it.
          ...(unsaved ? [] : [{ grantId: localGrantId, session: local }]),
        ],
        ended,
        entries,
        held: [
          {
            grantId: actor ? context().grant.id : undefined,
            session: current,
          },
          { grantId: latest?.grantId, session: stored },
        ],
        remote:
          !!actor &&
          (context().logouts.remote !== logouts ||
            context().logouts.ended !== endedLogouts),
        revoked: options.revoked,
        since,
        successor: (token) =>
          entries ? rotations.successor(entries, token) : undefined,
      })
      // A retained token that entered under the mark of a logout follows {@link machines.outlived},
      // so a refused logout since keeps it.
      const unmarked = machines.resent({
        remote: actor ? context().logouts.remote : undefined,
        retained,
      })
      const resent = [...retained.keys()].filter((token) =>
        marked.has(token)
          ? !outlived.includes(token)
          : unmarked.includes(token),
      )
      // Deferred expired-update tokens re-check rotations once readable; those confirmed unshared
      // and unrotated join this sign-out's pending revocations, and those shared or rotated drop.
      const deferredRevoking: { remote: number; token: string }[] = []
      const deferredKept: string[] = []
      if (deferredSuccessors.size > 0) {
        const now = actor ? context() : undefined
        const spansContexts =
          typeof indexedDB !== 'undefined' && !!SiteStorage.locks()
        for (const [token, meta] of deferredSuccessors) {
          if (
            token === revoking?.refreshToken ||
            token === options.revoked ||
            (now &&
              machines.restored({
                current: now,
                started: meta.started,
                starts: [...remotes.values()],
              }) === true)
          ) {
            deferredSuccessors.delete(token)
            continue
          }
          const decision = machines.revokesExpired({
            digest: digest(token),
            digests,
            entries,
            received: token,
            rotated: meta.rotated,
            rotatedLocally: !!deferredRotated?.has(token) || rotated.has(token),
            since: meta.since,
            spansContexts,
            stored: stored?.refreshToken,
          })
          if (decision === 'drop') deferredSuccessors.delete(token)
          else if (decision === 'revoke') {
            deferredSuccessors.delete(token)
            deferredRevoking.push({
              remote: meta.started.logouts.remote,
              token,
            })
          } else deferredKept.push(token)
        }
      }
      const deferredTokens = deferredRevoking.map((entry) => entry.token)
      const pending = [
        ...new Set([
          ...(earlier ?? []),
          ...resent,
          ...deferredTokens,
          ...replacedTokens,
          ...(unsavedToken ? [unsavedToken] : []),
        ]),
      ].filter(
        (token) =>
          token !== revoking?.refreshToken &&
          !revoked.has(digests, { refreshToken: token }),
      )
      // A token that the store's unanswered entry can hold, or one whose entry the sign-out could
      // not read, is sent again by a later sign-out, as is one of a session that the store still
      // holds after a failed erase, so its revocation ends at a page's unload. A revocation that
      // outlives the unload is marked first, since the unload skips the marks after the answer, and
      // another context that holds the token, such as a tab that waits for the lock, would send it
      // again. The marks after the answer replace it, so one without an answer is sent again.
      const keepalive =
        !!Api.page() &&
        !!revoking?.refreshToken &&
        !!earlier &&
        !earlier.includes(revoking.refreshToken) &&
        !erased &&
        (await revoked.mark(digests, [revoking.refreshToken]))
      // Other tabs end their sessions on a local store, which the sign-out cannot empty, only once the
      // logout can have revoked their tokens. After a refusal, they keep their sessions, and revoke
      // them at their own sign-outs.
      // Only a logout that Tempo ID answered ended the Tempo ID session, so the other tabs drop their
      // signed-out marks.
      const ends = (answered: boolean) => {
        reported = true
        broadcast({
          ...(answered ? { answered } : {}),
          at,
          id: options.logout,
          logout: true,
          signOut: false,
        })
      }
      const answered = new Set<string>()
      // The errors of the pending revocations without an answer, by token.
      const errors = new Map<string, unknown>()
      // Outside a page, a process that ends during the revocation, such as a CLI at Ctrl+C, runs no
      // step after it, and the store no longer holds the session. The entry thus takes the token as
      // the request starts, so the next sign-out sends it again. A repeat of a revocation that reached
      // Tempo ID ends only the grant that the first one ended, since no refresh rotated the token. The
      // write runs beside the request, so it adds no round. A page's request outlives the unload
      // instead.
      // Without a lock that serializes the sign-outs on the store, another process can replace the entry
      // meanwhile, so the token enters it only after the revocation.
      const serialized = hold.store || store?.local === true
      const ahead = machines.ahead({
        entry: earlier,
        // The last empty write counts, since a second one that succeeds erases what the first one left.
        erased: !(ending.empty ? saved : failed),
        page: !!Api.page(),
        pending,
        serialized,
        token: revoking?.refreshToken,
      })
      const signingOut = settle(
        signOut(revoking, {
          // A later sign-in in this instance owns the Tempo ID session, so the sign-out then ends no
          // logout. The revocations run first, and a sign-in can commit during them, so the decision
          // reads the count of sign-ins before the logout. A restore reads the session that the
          // sign-out ends, so it counts as no sign-in. Another context's sign-in can commit during
          // them too, and its message defers its adoption here. Only then, and only while the first
          // read still allows a logout, the store is read again.
          logout: async () => {
            const decide = (kept: boolean) =>
              machines.logout({
                everywhere: options.everywhere,
                kept,
                signIns: actor ? context().signIns : 0,
                started: ownSignIns,
              })
            if (!decide(ending.kept)) return false
            if (!actor || !context().arrival) return true
            const latest = await read()
            return decide(
              endingOf({ current: context().session, stored: latest }).kept,
            )
          },
          // The machine counts the logout that succeeded, and the one of unknown outcome, which a
          // restore that the sign-out overtook reads. Only after a logout that Tempo ID refused,
          // that restore revokes its own tokens.
          onLoggedOut: () => {
            actor?.send({ type: 'logout.succeed' })
            ends(true)
          },
          onLogoutUnknown: () => {
            actor?.send({ type: 'logout.unknown' })
            ends(false)
          },
          onSignInUrl: options.onSignInUrl,
          // Only an answered revocation marks its token, also when the logout after it fails. One
          // without an answer leaves the next sign-out to send it again.
          onRevoked: revoking
            ? () => {
                answered.add(revoking.refreshToken!)
                return Promise.resolve()
              }
            : undefined,
          pending: pending.map((refreshToken) => ({
            onRevoked: () => {
              answered.add(refreshToken)
              return Promise.resolve()
            },
            onUnanswered: (error: unknown) => {
              errors.set(refreshToken, error)
            },
            refreshToken,
          })),
          returnTo: options.returnTo,
          unrevoked: skipped,
          keepalive,
        }),
      )
      // The rotations mark the replaced tokens beside their revocation, so the context that replaced
      // them never revokes them again, also after a failed write of the revoked digests.
      const marking = settle(
        (async () => {
          let list = entries
          for (const from of replacedTokens)
            list = await rotations.write(list, { from })
        })(),
      )
      const [signedOut, recorded] = await Promise.all([
        signingOut,
        ahead && unanswered.write(ahead),
        marking,
      ])
      if (actor && deferredSuccessors.size > 0) {
        const after = context()
        for (const [token, meta] of deferredSuccessors) {
          if (
            machines.restored({
              current: after,
              started: meta.started,
              starts: [...remotes.values()],
            }) === true
          )
            deferredSuccessors.delete(token)
        }
      }
      // Only a sign-out that rejects leaves its token live, since a page's logout ends it.
      const live = pending.filter((token) => !answered.has(token))
      if (
        signedOut &&
        revoking?.refreshToken &&
        !answered.has(revoking.refreshToken)
      )
        live.push(revoking.refreshToken)
      // The answered tokens are marked in one write, beside the write of the entry. Either write
      // alone keeps an answered token from a second revocation. The sign-out's own token is marked
      // last, so the pending tokens never push its digest out.
      const marks = [
        ...(known && ended?.refreshToken ? [ended.refreshToken] : []),
        ...pending.filter((token) => answered.has(token)),
        ...(revoking?.refreshToken && answered.has(revoking.refreshToken)
          ? [revoking.refreshToken]
          : []),
      ]
      // Whether the entry holds none of the tokens that a logout outlived, so their marks can go. A
      // write that the store refused, or an entry that the sign-out never read, can still hold them.
      let dropped = false
      const [, persisted] = await Promise.all([
        revoked.write(digests, marks, { always: keepalive }),
        (async () => {
          // An entry that the sign-out could not read is never replaced, so a new read adds the live
          // tokens to it. The entries before the filter count, so an answered revocation of this
          // sign-out's own token removes its earlier entry too.
          if (earlier === undefined) {
            const again = live.length > 0 ? await unanswered.read() : undefined
            if (!again) return live.length === 0 ? [] : undefined
            const written = await unanswered.write([
              ...again.filter(
                (token) => !live.includes(token) && !outlived.includes(token),
              ),
              ...live,
            ])
            dropped = written !== undefined
            return written
          }
          // The entry can hold the live tokens already, such as after a write ahead of a revocation
          // that received no answer. Without a lock that serializes the store's sign-outs, another
          // process can have replaced the entry since, so the live tokens are written again.
          const holds = recorded ?? entry ?? []
          if (
            machines.sameTokens(holds, live) &&
            (live.length === 0 || serialized)
          ) {
            dropped = true
            return holds
          }
          const written = await unanswered.write(live)
          dropped = written !== undefined
          return written
        })(),
      ])
      // The live tokens that no store holds stay in this instance until the entry holds them: the
      // sign-out's own, whose session the store holds no more, and the unsaved sessions'. After a
      // failed erase, the store can still hold the sign-out's session, which another context can
      // refresh, so the next sign-out ends the stored session with its rotation checks, and the
      // token is not retained. Only the last empty write counts, since a second one that succeeds
      // erases what the first one left. A token of an earlier sign-out stays in the entry that the
      // store refused to replace.
      const refusal = ending.empty ? saved : failed
      const priorRetained =
        deferredRevoking.length > 0
          ? new Map([
              ...retained,
              ...deferredRevoking.map(
                (entry) => [entry.token, entry.remote] as const,
              ),
            ])
          : retained
      const kept = machines.retains({
        live,
        logouts,
        persisted,
        retained: priorRetained,
        unsaved: [
          ...(revoking?.refreshToken && !refusal
            ? [revoking.refreshToken]
            : []),
          ...replacedTokens,
          ...(unsavedToken ? [unsavedToken] : []),
          ...(unsaved && local?.refreshToken ? [local.refreshToken] : []),
        ],
      })
      retained.clear()
      for (const [token, remote] of kept) retained.set(token, remote)
      for (const token of [...(dropped ? outlived : []), ...answered])
        marked.delete(token)
      if (erased) throw erased.error
      if (signedOut) throw signedOut.error
      // The revocation of an unsaved session's token, or of a retained one, is the only end of that
      // token, so one without an answer rejects, as the sign-out's own does. So is the revocation of
      // an earlier token when this sign-out sends no session revocation of its own, such as a retry
      // after a failed sign-out or after another context retired the predecessor and queued its
      // successor. The next sign-out sends it again. A token that the revoked digests hold received
      // its answer already, so it was not sent.
      const unsent = [
        ...(unsavedToken ? [unsavedToken] : []),
        ...deferredTokens,
        ...replacedTokens,
        ...resent,
        ...(revoking ? [] : (earlier ?? [])),
      ]
      const failing = unsent.find(
        (token) => pending.includes(token) && !answered.has(token),
      )
      // The revocation's own error carries Tempo ID's status and reason, such as a rate limit.
      if (failing && errors.has(failing)) {
        const error = errors.get(failing)
        onUnanswered?.(error)
        throw error
      }
      if (failing) {
        const error = new RequestError({
          code: 'server_error',
          message:
            'Revocation failed: no response for the refresh token of the unsaved session. Sign out again once online.',
          status: 0,
        })
        onUnanswered?.(error)
        throw error
      }
      if (deferredKept.some((token) => deferredSuccessors.has(token))) {
        const error =
          deferredReadError ??
          new RequestError({
            code: 'server_error',
            message:
              'Revocation failed: could not read session store to verify expired refresh token. Sign out again once storage recovers.',
            status: 0,
          })
        onUnanswered?.(error)
        throw error
      }
    }).finally(() => {
      // Each logout that another tab counts reports its outcome, so a tab that keeps its session
      // revokes it at its own sign-out.
      if (options.everywhere && !reported)
        broadcast({ at, id: options.logout, refused: true, signOut: false })
    })
    // An ordinary sign-out resolves only after any expired-update successor revocation settles,
    // unless an `everywhere` logout starts meanwhile (which waits for this sign-out first).
    if (!options.everywhere && expiredRevocations.size > 0) {
      const pending = [...expiredRevocations]
      const results = await new Promise<
        readonly ({ error: unknown } | undefined)[]
      >((resolve) => {
        if (actor && actor.getSnapshot().context.logouts.running > 0) {
          resolve([])
          return
        }
        const subscription = actor?.subscribe((snapshot) => {
          if (snapshot.context.logouts.running > 0) {
            subscription?.unsubscribe()
            resolve([])
          }
        })
        // Entries resolve to `{ error } | undefined` and never reject.
        void Promise.all(pending).then((settled) => {
          subscription?.unsubscribe()
          resolve(settled)
        })
      })
      const failed = results.find((result) => result !== undefined)
      if (failed) {
        onUnanswered?.(failed.error)
        throw failed.error
      }
    }
  }
}

export declare namespace create {
  type Options = {
    /**
     * Returns the instance's chain. A committed session's access key on another chain waits in
     * `accessKeys`.
     */
    chainId: () => number
    /** Whether the session holds a signed-in user. A backend's instance holds none. */
    enabled: boolean
    /**
     * Runs the ceremony of a passkey that owns a restored session's account, in place of
     * `navigator.credentials.get`.
     */
    getFn?: TempoAccount.deserialize.Options['getFn']
    /**
     * Whether the instance holds guest sessions. Without it, a stored guest session reads as signed
     * out, and stays in the store, so an instance with `guest` restores it.
     */
    guest?: boolean | undefined
    /**
     * Reads the stored chain selection, which the first read of the session awaits, so a restored
     * session selects the access key of the instance's chain. Absent, the chain is the configured one.
     */
    loadChain?: (() => Promise<void>) | undefined
    /** The key of the saved session in `store`. */
    name: string
    /**
     * Runs once a sign-out of this instance empties the session, before its revocation, also while a
     * later sign-out waits for this one.
     */
    onEmptied?: (() => void) | undefined
    /**
     * Runs after a change sets a session without an access key that a switch overtook, whose
     * account the change dropped, so the instance reads the account on its chain.
     */
    onMoved?: ((session: Session.Any) => void) | undefined
    /** Runs after a change sets a session. */
    onSignIn?: ((session: Session.Any) => Promise<void> | void) | undefined
    /** Runs after another tab's sign-out empties the session. */
    onSignOut?: (() => Promise<void> | void) | undefined
    /**
     * Runs before a sign-out rejects with a revocation or verification error after local store
     * erasure succeeded, so callers that already revoked the app's tokens can distinguish it from a
     * failed store erasure.
     */
    onUnanswered?: ((error: unknown) => void) | undefined
    /** Ends the server session, and revokes the tokens of the session that ended, when one did. */
    signOut: (
      session: Session.Any | undefined,
      options?: {
        /**
         * Whether the Tempo ID session ends too, or a function that returns it, which the sign-out
         * calls after the revocations, before the logout. Defaults to `true`.
         */
        logout?: boolean | (() => Promise<boolean>) | undefined
        /** Runs once the logout succeeds, which ended the Tempo ID session and revoked its tokens. */
        onLoggedOut?: (() => void) | undefined
        /** Receives the sign-in page that the logout started for `returnTo`. */
        onSignInUrl?: ((url: string) => void) | undefined
        /**
         * Runs once the logout fails with an unknown outcome: without an answer, or with one that is
         * no refusal, such as a server error. Such a logout can have ended the Tempo ID session and
         * revoked its tokens. Only a refusal, with a status from 400 to 499, or of a redirect, ended
         * nothing.
         */
        onLogoutUnknown?: (() => void) | undefined
        /**
         * Whether the revocation of the sign-out's own token outlives a page's unload. Defaults to
         * `false`. Only a token that no store keeps, nor sends again, sets `true`, since the unload
         * skips the store's update after the answer, and a second revocation counts as a reuse.
         * Pending revocations never outlive it.
         */
        keepalive?: boolean | undefined
        /** Runs once Tempo ID answers the revocation, so other contexts send it no more. */
        onRevoked?: (() => Promise<void>) | undefined
        /**
         * The refresh tokens of earlier sign-outs whose revocation received no answer. The sign-out
         * revokes them beside its own, before any logout, and runs each `onRevoked` at the answer,
         * or after a page's logout, which ends them.
         */
        pending?:
          | readonly {
              onRevoked: () => Promise<void>
              /** Runs with the error of a revocation that received no answer, or a rate limit. */
              onUnanswered?: ((error: unknown) => void) | undefined
              refreshToken: string
            }[]
          | undefined
        /**
         * Whether the logout of the Tempo ID session that issued the tokens, such as a restore's, or
         * a later sign-in, revokes them, so a first-party app skips the revocation.
         */
        restored?: boolean | undefined
        /**
         * The page that the next sign-in returns to. With it, the logout also starts that sign-in's
         * session handoff, and `onSignInUrl` receives its sign-in page.
         */
        returnTo?: string | undefined
        /**
         * The error of an unanswered refresh that may have rotated the session's refresh token,
         * which the sign-out then leaves unrevoked. Absent when the sign-out revokes its tokens.
         */
        unrevoked?: { error: unknown } | undefined
      },
    ) => Promise<void>
    /** Where the session saves. Absent, it lives in memory only. */
    store?: Store | undefined
  }

  type ReturnType = {
    /** The actor of the session, or `undefined` for a session that holds nothing. */
    actor: machines.session.Actor | undefined
    /**
     * Runs `fn`, an authorization of the browser's Tempo ID session, and holds the status at
     * `pending`, or at `reauthorizing` while it renews a saved session whose access key expired.
     */
    authorize: <value>(
      /**
       * The authorization. `overtaken` returns whether a sign-out followed its start, so it sets no
       * session.
       */
      fn: (run: { overtaken: () => boolean }) => Promise<value>,
      options?: {
        /**
         * Runs first, inside the authorization but before its status, such as a check that rejects
         * a refused call with no `pending`. `contended` is whether another authorization runs, in the
         * instance, or in another one on the store, which can still set a session.
         */
        before?:
          | ((options: { contended: boolean }) => Promise<void>)
          | undefined
        /**
         * Whether the authorization waits for one of another instance on the store, such as another
         * tab's restore. A renewal that a transaction retries waits for none, so its request starts
         * at once. Defaults to `true`.
         */
        lock?: boolean | undefined
      },
    ) => Promise<value>
    /** Begins a change to the session, or with `update`, a change of the current session's tokens. */
    change: (options?: ChangeOptions) => Change
    /**
     * Resolves whether another instance on the store holds the Web Lock of its authorization, such
     * as another tab's restore. Resolves `false` without Web Locks, without a store, and while this
     * instance authorizes. Never rejects.
     */
    contended: () => Promise<boolean>
    /**
     * Resolves whether a sign-out stops an authorization of the instance, so a call with
     * `reauthorize` holds no status. It reads the store only while the logout of another tab that
     * signed the instance out can still run, since only the store holds the mark of that logout.
     * Never rejects.
     */
    declined: () => Promise<boolean>
    /**
     * Runs `fn`, a callback inside an authorization, such as a function `reauthorize` or a plugin's
     * `restore` hook. While it runs, `idle` excludes that authorization because `fn` can await
     * even a read that started before the callback.
     */
    delegate: <value>(fn: () => Promise<value>) => Promise<value>
    /**
     * Returns whether a callback that `delegate` runs is in progress, such as a plugin's `restore`
     * hook. A call in it that waits for the authorization around it never settles.
     */
    delegating: () => boolean
    /**
     * Revokes the refresh token of `session`, which no change saved, such as a renewal that a retry
     * discards, beside the caller. It ends no Tempo ID session. It waits for a sign-out with
     * `everywhere` of the instance, and sends nothing during another context's logout, or after a
     * logout since the call, which ends the token. A revocation without an answer enters the
     * unanswered entry, so the next sign-out sends it again.
     */
    discard: (session: Session.Any) => void
    /**
     * Resolves once every sign-out that runs now settles, with its revocation and logout, with
     * whether one ran. Resolves at once with `false` without one. Never rejects.
     */
    ended: () => Promise<boolean>
    /**
     * Resolves once every sign-out that runs now empties the session, or settles without emptying
     * it, with whether one had not emptied it yet. It waits for no revocation or logout. Resolves
     * at once with `false` without one. Never rejects.
     */
    emptied: () => Promise<boolean>
    /** Returns the session, without reading the store. */
    get: () => Session.Any | undefined
    /**
     * Loads the saved session with `expired: 'show'` for a status subscription when no read is in
     * progress, or defers the load until the in-flight reads settle without loading the session.
     */
    hydrate: () => void
    /**
     * Resolves once every authorization that runs now settles, or one sets the session, with whether
     * it waited. Each callback that `delegate` runs exempts its own authorization but not another
     * one that the callback starts. Never rejects.
     */
    idle: () => Promise<boolean>
    /**
     * Returns whether the session is the saved one that a status subscription's load found
     * expired, without reading the store.
     */
    lapsed: () => boolean
    /**
     * Reads the saved session once, and returns the session. Empties a session whose access key
     * expired, under the lock unless `options.locked` says that the caller holds it. With
     * `expired: 'keep'`, an expired session stays in the store, the status stays `pending`, and the
     * load returns `undefined`. `expired: 'show'` keeps it too, and the status shows it as
     * `signedOut`, as at an expiry in an open page.
     */
    load: (options?: {
      /**
       * The handling of a saved session whose access key expired. `'empty'` empties it and revokes
       * its refresh token, `'keep'` leaves it for a later read, and `'show'` also leaves it, with
       * the status `signedOut`. Defaults to `'empty'`.
       */
      expired?: 'empty' | 'keep' | 'show' | undefined
      /**
       * The lock hold of the caller's `exclusive` run, beside `locked`. Absent, a store that sets no
       * `local` keeps no refresh token of the expired session until its revocation fails.
       */
      hold?: Hold | undefined
      locked?: boolean | undefined
      /** Runs only when this load starts the initial store read. */
      onRead?: (() => void) | undefined
    }) => Promise<Session.Any | undefined>
    /**
     * Runs `fn` while no other run of the same session's `exclusive` does, also in another tab of a
     * browser, through its Web Locks. `fn` receives the locks that the run holds.
     */
    exclusive: <value>(fn: (hold: Hold) => Promise<value>) => Promise<value>
    /**
     * Returns whether the saved session expired, as soon as the store returns its record. It waits for
     * no module that rebuilds the session's account, so a caller loads its own module beside that one.
     * Starts the read that `load` shares. Resolves `false` after a failed read, and never rejects.
     */
    expiring: () => Promise<boolean>
    /**
     * Starts the one read of the saved session that `load` shares, such as beside a restore's own
     * reads. The next `load` takes its result, a failure too, and a later `load` reads again. Never
     * rejects.
     */
    preload: (options?: {
      /** Whether a failed read answers no `load`, so the next `load` reads again. Defaults to `false`. */
      retry?: boolean | undefined
    }) => Promise<void>
    /**
     * Starts the reads before a callback that can authorize, such as a `restore` hook, and returns
     * the function that ends them, once. A read of the access token without a session waits for
     * them, and then for the authorization that the callback started before their end. The status
     * stays as it is.
     */
    preflight: () => () => void
    /**
     * Runs `fn`, a `session.get` or `authorize` call, holding off a status subscription's initial
     * load from synchronous entry until `fn` settles. If `fn` settles without loading the session,
     * any deferred subscription load runs then.
     */
    read: <value>(fn: () => Promise<value>) => Promise<value>
    /**
     * Resolves once every `read` that runs now ends, with whether one ran. A `read` that starts
     * before the last one ends also counts. Resolves at once with `false` without one. Never
     * rejects.
     */
    reads: () => Promise<boolean>
    /**
     * Returns whether a nested refresh would deadlock with an exclusive lock run whose commit is
     * awaiting `onSignIn` hooks.
     */
    refreshBlocked: () => boolean
    /**
     * Reads the session that the store holds, without setting it. Unlike `reload`, it returns a copy
     * of the instance's tokens too, such as one that another instance on the store saved with the
     * Tempo Account that its read returned. Resolves `undefined` without a stored session, and for
     * a record that the library cannot decode. Rejects only when the store's read fails.
     */
    stored: () => Promise<Session.Any | undefined>
    /**
     * Returns the last refresh token that `entries` record for the lineage of `refreshToken`.
     * Resolves `refreshToken` itself without a completed rotation. So it does when the store queues
     * the last one for the next sign-out, or fails to show its queue. Never rejects.
     */
    successor: (options: {
      /** The store's refresh token rotations, or `undefined` after a failed read. */
      entries: readonly Rotation[] | undefined
      /** The refresh token of the stored session. */
      refreshToken: string
    }) => Promise<string>
    /**
     * Reads the stored session again, and returns the session. Sets the stored session when it is
     * the same user's with other tokens, such as after another tab's refresh. With `hooks`, an
     * adoption in place of no session, or another user's, runs the plugins' `afterSignIn` hooks,
     * for a caller that commits no session after it. Defaults to `false`.
     */
    reload: (options?: {
      /**
       * Whether an adoption runs the plugins' `afterSignIn` hooks, or a function that decides it from the
       * adopted session, for a caller that commits a session after some adoptions only. Defaults
       * to `false`.
       */
      hooks?: boolean | ((session: Session.Any) => boolean) | undefined
      /**
       * The store's refresh token rotations, as `rotations` reads them beside the reload. If they
       * show the adopted session as the successor of the dropped refresh token, the adoption
       * revokes nothing, and takes no lock. Absent, the adoption reads them under the lock.
       */
      rotations?: Promise<readonly Rotation[] | undefined> | undefined
      /**
       * The `performance.now()` at the start of the caller's call. If the instance took in a read of
       * the store that started since then, the reload reads nothing more. Absent, the reload reads.
       */
      since?: number | undefined
    }) => Promise<Session.Any | undefined>
    /**
     * Moves the access keys of the kept session whose access key expired to `chainId`, as a switch of
     * chain moves the session's, so a renewal requests none on the chain that the switch left.
     */
    move: (chainId: number) => void
    /**
     * Returns the saved session whose access key expired, which the next authorization in this
     * instance renews. `undefined` after a change sets a session, and after a sign-out.
     */
    renewing: () => Session.Any | undefined
    /**
     * Reads the store's refresh token rotations, for the `rotations` of a change with `sent`.
     * Resolves `undefined` when the read fails. Never rejects.
     */
    rotations: (options?: {
      /**
       * Whether the read lands in a conditional write of the list that it read, so it returns the
       * list that the latest write left. Resolves `undefined` for a store without `update`.
       * Defaults to `false`.
       */
      latest?: boolean | undefined
    }) => Promise<readonly Rotation[] | undefined>
    /**
     * Resolves once every authorization that runs now, through `authorize`, settles, with whether one
     * ran. Resolves at once with `false` without one. Never rejects.
     */
    settled: () => Promise<boolean>
    /**
     * Returns whether a sign-out without `everywhere` followed the last sign-in, here or in another
     * context on the store. A refresh never clears it. If the instance holds the mark and runs no
     * sign-out, the call reads the store, and sets a stored session of another context.
     */
    signedOut: () => Promise<boolean>
    /**
     * Empties the session, and revokes its refresh token. Resolves with the sign-in page that the
     * logout started for `returnTo`, also for a call that joins a sign-out in progress, or
     * `undefined` without one.
     */
    signOut: (options?: {
      /** Whether the user's Tempo ID session ends too, for every app. Defaults to `false`. */
      everywhere?: boolean | undefined
      /** The page that the next sign-in returns to, whose session handoff the logout starts. */
      returnTo?: string | undefined
      /**
       * A refresh token that Tempo ID revoked already, such as at a disconnection. The sign-out sends
       * no revocation of it. Absent, the sign-out revokes the session's refresh token.
       */
      revoked?: string | undefined
    }) => Promise<string | undefined>
    /** The status of the session, with the session to show. */
    status: Status
    /** Calls `listener` with each new session and the one before it. Returns the unsubscribe. */
    subscribe: (
      listener: (
        session: Session.Any | undefined,
        previous: Session.Any | undefined,
      ) => void,
    ) => () => void
    /**
     * Deletes the stored signed-out mark, as a sign-in does, for a sign-in that leaves the page,
     * such as `redirect.login`. The instance's own copy stays until the page leaves.
     */
    unmark: () => Promise<void>
    /**
     * Returns whether no read of the stored session started yet, and no change set the session. The
     * caller's next `load` or `session.get` then starts the read, so it returns the store's latest
     * copy, and the caller needs no `reload`.
     */
    unread: () => boolean
    /**
     * Waits for the authorization of another instance on the store, such as another tab's renewal,
     * then reads the store and resolves its session. The wait ends after `authorizeWait`. It is no
     * authorization of this instance, so the status keeps its value, such as `signedOut`.
     * Without Web Locks, without a store, or without a held lock, it reads nothing.
     */
    waitAuthorization: () => Promise<Session.Any | undefined>
  }
}

/** The status of a session, which `get` reads and `subscribe` follows. */
export type Status<session extends Session.Any = Session.Any> = {
  /**
   * Returns the status, with the session to show. An unchanged status returns the same object, so
   * `useSyncExternalStore` takes `get` as it is. `signedOut` for a session that holds nothing.
   */
  get: () => Session.Status<session>
  /**
   * Calls `listener` with each new status and the one before it. Returns the unsubscribe. A session
   * that holds nothing never calls it.
   */
  subscribe: (
    listener: (
      status: Session.Status<session>,
      previous: Session.Status<session>,
    ) => void,
  ) => () => void
}

/**
 * Milliseconds that the run of another process without the store's lock makes the check of a hold
 * throw, which covers its refresh request.
 */
const bypassWindow = 60_000

/**
 * Milliseconds that the store keeps the mark of a run without the store's lock. It is longer than
 * `bypassWindow`, so a mark whose writer's clock is behind stays readable to the check of a hold.
 */
const markLife = 86_400_000

/** The number of rotations that the store keeps. */
const rotationLimit = 8

/** The number of unanswered revocations that the store keeps. */
const unansweredLimit = 16

/**
 * The most milliseconds after the first attempt's fetch in which a refresh sends the token again
 * after an attempt without a response, so the retries stay within the 30 seconds in which a rotated
 * token returns the same tokens.
 */
export const replayWindow = 20_000

/**
 * The most milliseconds by which the clock of another host on the store can run behind this one,
 * which a start of the replay window that the host recorded covers. Of the 10 seconds between the
 * replay window and the 30 seconds in which a rotated token returns the same tokens, it takes one,
 * and leaves the rest for the last send to reach Tempo ID.
 */
const replaySkew = 1_000

/**
 * The longest wait of an authorization for another instance's authorization of the same session, in
 * milliseconds, after which it runs beside it.
 */
const authorizeWait = 3_000

/** The status of a session that holds nothing, such as a backend's. */
const signedOut_status: Session.Status<Session.Any> = {
  session: undefined,
  status: 'signedOut',
}

/**
 * The session as the store keeps it: the account as `TempoAccount.serialize` writes it, since a
 * `TempoAccount` holds functions, which a store cannot clone. `version` is the format's version.
 */
type Saved = {
  state: {
    /** The grant that issued these tokens. Earlier records have none. */
    grantId?: string | undefined
    session:
      | (Omit<Session.Any, 'account'> & {
          account?: TempoAccount.Serialized | undefined
        })
      | undefined
  }
  version: number
}

/**
 * Returns `session` on `chainId`: its access key on that chain as `accessKey`, and its other access
 * keys in `accessKeys`. The account drops with the access key that leaves `accessKey`, since an
 * account's address can differ by chain. Each access key appears once, also for a session that an
 * earlier release saved with its access key in `accessKeys` too. Returns `session` itself when
 * `accessKey` is on `chainId` already, or when it holds no access key.
 *
 * @example
 * ```ts
 * const next = toChain(session, { chainId: tempoTestnet.id })
 * ```
 */
export function toChain(
  session: Session.Any,
  options: toChain.Options,
): Session.Any {
  const { chainId } = options
  if (!session.accessKey && !session.accessKeys?.length) return session
  if (session.accessKey && Number(session.accessKey.chainId) === chainId)
    return session

  // One public access key can act on several chains, so the chain and the key ID identify an entry.
  const id = (entry: NonNullable<Session.Any['accessKey']>) =>
    `${Number(entry.chainId)}:${entry.keyAuthorization.keyId.toLowerCase()}`
  const all = [session.accessKey, ...(session.accessKeys ?? [])].filter(
    (entry, index, entries): entry is NonNullable<typeof entry> =>
      !!entry &&
      entries.findIndex((other) => !!other && id(other) === id(entry)) ===
        index,
  )
  const accessKey = all.find((entry) => Number(entry.chainId) === chainId)
  const accessKeys = all.filter((entry) => entry !== accessKey)
  const {
    accessKey: _accessKey,
    accessKeys: _accessKeys,
    account: _account,
    ...rest
  } = session
  return {
    ...rest,
    ...(accessKey ? { accessKey } : {}),
    ...(accessKeys.length ? { accessKeys } : {}),
  }
}

export declare namespace toChain {
  type Options = {
    /** The chain to select. */
    chainId: number
  }
}

/**
 * Returns the session that a change commits. A sign-in requests its access key on the instance's
 * chain at its start, which a switch can leave during it. That session follows the instance's
 * chain: its access key waits in `accessKeys`, and an account without an access key drops, since it
 * belongs to the earlier chain. A sign-in that names another chain on purpose keeps its access key.
 */
function moved(
  session: Session.Any | undefined,
  options: {
    /** The instance's chain at the commit. */
    chainId: number
    /** The instance's chain at the change's start. */
    startedChain: number
    /** Whether the change updates the held session, such as a switch's own move. */
    update: boolean
  },
): Session.Any | undefined {
  const { chainId, startedChain, update } = options
  if (!session || update || startedChain === chainId) return session
  // A session without an access key on any chain as `accessKey` that holds some in `accessKeys` is
  // on the instance's chain already, such as a retry's, which moved itself.
  if (!session.accessKey && session.accessKeys?.length) return session
  if (session.accessKey && Number(session.accessKey.chainId) !== startedChain)
    return session
  if (!session.accessKey && !session.accessKeys?.length) {
    const { account: _, ...rest } = session
    return rest
  }
  return toChain(session, { chainId })
}

/**
 * Returns `session` on `chainId` when `accessKeys` holds its access key on that chain, such as a copy
 * that another context saved on another chain, with or without an `accessKey` there. Its account then
 * drops, since it belongs to the other chain. A session without an access key on `chainId`, such as
 * a sign-in that names another chain on purpose, stays as it is.
 */
function selected(
  session: Session.Any | undefined,
  options: { chainId: number },
): Session.Any | undefined {
  const { chainId } = options
  if (!session || Number(session.accessKey?.chainId) === chainId) return session
  if (!session.accessKeys?.some((entry) => Number(entry.chainId) === chainId))
    return session
  return toChain(session, { chainId })
}

/** Returns the sorted IDs of the access keys of `session`, on every chain, as one string. */
function accessKeyIds(session: Session.Any) {
  return [session.accessKey, ...(session.accessKeys ?? [])]
    .flatMap((entry) =>
      entry ? [entry.keyAuthorization.keyId.toLowerCase()] : [],
    )
    .sort()
    .join()
}

/** Returns the session as the store keeps it. */
async function toSaved(
  session: Session.Any | undefined,
): Promise<Saved['state']['session']> {
  if (!session) return undefined
  const { account, ...rest } = session
  if (!account) return rest
  const TempoAccount = await import('./TempoAccount.js')
  return { ...rest, account: TempoAccount.serialize(account) }
}

/**
 * Returns whether `record` holds an expired session, with the access key of `options.chainId` as
 * hydration selects it. It rebuilds no account, so it loads no module.
 */
function lapsedRecord(
  record: Saved | null | undefined,
  options: { chainId?: number | undefined } = {},
) {
  const saved = record?.state?.session
  if (!saved) return false
  const { account: _, ...rest } = renamed(saved)
  const session = rest as Session.Any
  const current =
    options.chainId === undefined
      ? session
      : selected(session, { chainId: options.chainId })
  return !!current && Session.expired(current)
}

/**
 * Returns `saved` with the names of this release. A session that an earlier release saved names
 * `accessKey` as `key`, and `accessKeys` as `keys`.
 */
function renamed(saved: NonNullable<Saved['state']['session']>) {
  const {
    key: earlierAccessKey,
    keys: earlierAccessKeys,
    ...rest
  } = saved as typeof saved & {
    key?: Session.Any['accessKey']
    keys?: Session.Any['accessKeys']
  }
  const accessKey = rest.accessKey ?? earlierAccessKey
  const accessKeys = rest.accessKeys ?? earlierAccessKeys
  return {
    ...rest,
    ...(accessKey ? { accessKey } : {}),
    ...(accessKeys ? { accessKeys } : {}),
  }
}

/** Returns the session from the form that the store keeps. */
function fromSaved(
  saved: Saved['state']['session'],
  options: fromSaved.Options = {},
): Session.Any | undefined {
  if (!saved) return undefined
  const { account, ...rest } = renamed(saved)
  const deserialized = account
    ? options.module?.deserialize(account, { getFn: options.getFn })
    : undefined
  return Session.from({
    ...(rest as Omit<Session.Any, 'account'>),
    ...(deserialized ? { account: deserialized } : {}),
  } as Session.Any)
}

declare namespace fromSaved {
  type Options = TempoAccount.deserialize.Options & {
    /** The module that rebuilds the account. Needed for a session that holds one. */
    module?: typeof TempoAccount | undefined
  }
}

/**
 * Listens outside the instance's scope, so the callback holds only a weak reference to it.
 * A message can arrive after collection but before the finalizer runs.
 */
function listen(channel: BroadcastChannel, options: listen.Options) {
  const { ref } = options
  const registry =
    typeof FinalizationRegistry === 'function'
      ? new FinalizationRegistry<BroadcastChannel>((channel) => channel.close())
      : undefined
  // The caller just made the weak reference, so its target lives through this job.
  registry?.register(ref.deref()!, channel, channel)
  channel.onmessage = (event: MessageEvent<Message>) => {
    const connection = ref.deref()
    if (connection) return connection.receive(event.data)
    registry?.unregister(channel)
    channel.close()
  }
}

declare namespace listen {
  type Options = {
    /** The connection that the instance keeps alive while it can receive messages. */
    ref: WeakRef<{ receive: (data: unknown) => void }>
  }
}

/**
 * Returns the order of `session` among saved copies of one session: the expiry of its access token,
 * which each refresh moves later, or a local session's revision, which each sign-in moves later. A
 * local session's access keys are no order, since a sign-in can add one that expires sooner.
 */
function order(session: Session.Any) {
  return Session.tempoId(session) ? session.expiresAt : session.revision
}

/**
 * Returns whether `session` holds later tokens than `other` by {@link order}, or by `receivedAt`
 * where both hold it. Another context's sign-in can send its request before a refresh here and
 * receive its tokens after it, so its access token expires sooner. A context of an earlier release
 * orders by {@link order} alone, and can revoke a token by that order, so that order still counts.
 */
function later(session: Session.Any, options: { other: Session.Any }) {
  const { other } = options
  if (order(session) > order(other)) return true
  const { receivedAt } = session
  return (
    receivedAt !== undefined &&
    other.receivedAt !== undefined &&
    receivedAt > other.receivedAt
  )
}

/**
 * Returns whether `session` holds later tokens than `other` by both orders: by {@link order}, and by
 * no earlier `receivedAt` where both hold it. A revocation of the tokens of `other` follows it, so
 * no context of this release or an earlier one adopts them again, as {@link later} decides.
 */
function laterByBoth(session: Session.Any, options: { other: Session.Any }) {
  const { other } = options
  if (order(session) <= order(other)) return false
  const { receivedAt } = session
  return (
    receivedAt === undefined ||
    other.receivedAt === undefined ||
    receivedAt >= other.receivedAt
  )
}

/**
 * The clock of the session's actor. The actor holds each pending timer, which it receives as the
 * timer's ID. When `WeakRef` exists, the platform's timer holds it only weakly, so timers keep no
 * dropped instance alive, such as a server's instance for each request. In a runtime without
 * `WeakRef`, such as JavaScriptCore on Android or an older Cloudflare Worker, the platform's timer
 * holds it directly until the timer fires or is cleared. A delay above a timer's limit, about 24.8
 * days, waits in steps, and an infinite one schedules nothing. A Node process, such as a CLI's,
 * exits with a timer pending.
 */
const clock = {
  clearTimeout(timer: clock.Timer | undefined) {
    clearTimeout(timer?.handle)
  },
  setTimeout(callback: () => void, delay: number): clock.Timer {
    const timer: clock.Timer = { callback, handle: undefined }
    if (!Number.isFinite(delay)) return timer
    const at = Date.now() + delay
    const read =
      typeof WeakRef === 'function' ? weakReader(timer) : strongReader(timer)
    // A step can end early, so each one waits for the time left, and the callback never runs early.
    const step = () => {
      const target = read()
      if (!target) return
      const left = at - Date.now()
      if (left <= 0) return target.callback()
      wait(target, left)
    }
    const wait = (target: clock.Timer, left: number) => {
      target.handle = setTimeout(step, Math.min(left, 2 ** 31 - 1))
      ;(target.handle as { unref?: () => void }).unref?.()
    }
    wait(timer, delay)
    return timer
  },
}

/** Returns a direct reader of `timer`, for runtimes without `WeakRef`. */
function strongReader(timer: clock.Timer): () => clock.Timer | undefined {
  return () => timer
}

/** Returns a weak reader of `timer`, so the platform's timer keeps no dropped instance alive. */
function weakReader(timer: clock.Timer): () => clock.Timer | undefined {
  const ref = new WeakRef(timer)
  return () => ref.deref()
}

declare namespace clock {
  /** A pending timer of {@link clock}. */
  type Timer = {
    /** The actor's callback, which runs at the delay's end. */
    callback: () => void
    /** The platform's timer of the current step, or `undefined` for an infinite delay. */
    handle: ReturnType<typeof setTimeout> | undefined
  }
}

/** Returns `promise` settled: `undefined` when it resolves, its error when it rejects. */
function settle(promise: Promise<unknown> | undefined) {
  return (promise ?? Promise.resolve()).then(
    () => undefined,
    (error: unknown) => ({ error }),
  )
}

/**
 * Returns the writes of the session to `store`, which keeps each value as it is, so IndexedDB keeps
 * a non-extractable `CryptoKey`. Writes run in order, and `flush` resolves when every earlier write
 * completed.
 */
function queue(store: Store, options: queue.Options = {}) {
  let pending: Promise<unknown> = Promise.resolve()
  // The value that the store kept in place of the last write, whose condition it failed.
  let displaced: { value: Saved | null | undefined } | undefined
  // Whether the last write failed, which leaves an earlier copy in the store.
  let failed = false
  // The session that the last write failed to save, which no store holds.
  let unsaved: Session.Any | undefined

  /** Runs `write` of `session` after every earlier write. A failed write fails only its own change. */
  const enqueue = (
    write: () => Promise<typeof displaced>,
    session: Session.Any | undefined,
  ) => {
    const next = pending
      .catch(() => undefined)
      .then(write)
      .then(
        (kept) => {
          displaced = kept
          failed = false
          unsaved = undefined
          return !kept
        },
        (error: unknown) => {
          displaced = undefined
          failed = true
          unsaved = session
          throw error
        },
      )
    pending = next
    return next
  }

  const storage = {
    /**
     * Decodes a value that `read` returns, with the module that `load` returns for it. Throws for
     * a record that holds no valid session.
     */
    decode(
      value: Saved | null | undefined,
      module: typeof TempoAccount | undefined,
    ) {
      if (value == null) return undefined
      const session = fromSaved(value.state?.session, {
        getFn: options.getFn,
        module,
      })
      // An instance without `guest` reads a guest session that another configuration saved as
      // signed out, so its session never holds a kind that its type excludes.
      if (session && Session.guest(session) && !options.guest)
        return { grantId: undefined, session: undefined }
      return {
        grantId:
          typeof value.state?.grantId === 'string'
            ? value.state.grantId
            : undefined,
        session,
      }
    },
    /** Reads the stored session. A custom store may return `null` for a missing item. */
    async getItem(name: string) {
      const value = storage.snapshot(await store.getItem(name))
      return storage.decode(value, await storage.load(value))
    },
    /**
     * Returns the module that `decode` rebuilds the account of `value` with, and tries once more after
     * a failure. Rejects when it does not load, such as on a page whose connection dropped, which
     * `decode` alone cannot tell from an invalid record.
     */
    async load(value: Saved | null | undefined) {
      if (!value?.state?.session?.account) return undefined
      return await import('./TempoAccount.js').catch(
        () => import('./TempoAccount.js'),
      )
    },
    /** Reads the saved value without decoding it. */
    async read(name: string) {
      return storage.snapshot(await store.getItem(name))
    },
    /**
     * Snapshot the grant and session fields before the module check. A store can share the record
     * by reference, so a later change must not alter the account or tokens that `decode` reads.
     */
    snapshot(record: unknown) {
      const value = record as Saved | null | undefined
      if (value == null) return value
      const { grantId, session } = value.state ?? {}
      return {
        state: { grantId, session: session && { ...session } },
        version: value.version,
      }
    },
  }

  return {
    /** Returns the value that the store kept in place of the last write, or `undefined` after a write. */
    displaced: () => displaced,
    failed: () => failed,
    /** Returns the session that the last write failed to save, or `undefined` after a saved write. */
    unsaved: () => unsaved,
    /**
     * Resolves when every earlier write completed. It reads the queue after a microtask, since a
     * change that a subscriber sends during another change is processed only once that change's
     * event ends, and its write enqueues then.
     */
    flush: async () => {
      await Promise.resolve()
      await pending
    },
    /**
     * Writes `session` after every earlier write, and resolves whether the write landed. With
     * `expected`, a store with `update` takes the write only while it holds that session, by its
     * access token, or a copy of `session`.
     */
    save: (
      name: string,
      session: Session.Any | undefined,
      grantId: string | undefined,
      { expected }: CommitOptions = {},
    ) =>
      enqueue(async () => {
        // The write leaves out an account that only the instance holds, and keeps the rest.
        const local =
          !!session?.account && !!options.local?.has(session.account)
        const saved = local ? { ...session, account: undefined } : session
        const next = {
          state: {
            ...(session && grantId ? { grantId } : {}),
            session: await toSaved(saved),
          },
          version: 0,
        }
        if (!expected || !store.update) {
          await store.setItem(name, next)
          return undefined
        }
        return await store.update(name, (value) => {
          const held = value as Saved | null | undefined
          const token = held?.state?.session?.accessToken
          if (
            token === expected.session?.accessToken ||
            token === session?.accessToken
          )
            return { result: undefined, value: next }
          return { result: { value: held }, value }
        })
      }, session),
    storage,
  }
}

declare namespace queue {
  type Options = TempoAccount.deserialize.Options & {
    /** Whether the instance holds guest sessions. Without it, a stored guest session reads as signed out. */
    guest?: boolean | undefined
    /** The accounts that only the instance holds, which no write saves. Defaults to none. */
    local?: Pick<WeakSet<object>, 'has'> | undefined
  }
}

/** The state machines that this module runs. */
export namespace machines {
  /**
   * The machine. Every event that changes a value of {@link select} targets `settling`, which selects
   * the status. A snapshot is never in `settling`, since its transitions take no event.
   */
  export const session = setup({
    actions: {
      /** Sets the session that another tab saved, and counts the change, and the sign-in when it is one. A session clears the instance's copy of the signed-out mark. */
      adopt: assign((args) => {
        assertEvent(args.event, 'adopt')
        const { context, event } = args
        return {
          adopted: true,
          deferred: false,
          grant: event.session
            ? storedGrant(context, event.grantId, event.signIn)
            : context.grant,
          loaded: true,
          // The next authorization renews the expired session that another tab emptied, or keeps
          // renewing this instance's own, as `set` does.
          ...machines.keeps({ context, event }),
          // An adopted session clears this instance's copy of the signed-out mark, so `signedOut` reads the
          // stored mark, which another tab's sign-in removes and a refresh keeps.
          marked: event.session ? false : context.marked,
          session: event.session,
          signIns: event.signIn ? context.signIns + 1 : context.signIns,
          version: context.version + 1,
        }
      }),
      /** Counts an authorization that started. */
      authorize: assign((args) => {
        assertEvent(args.event, 'authorize.start')
        const { authorizations, standing } = args.context
        return {
          // An authorization that starts reads the store for the kept expired session itself, so it
          // sees a session that another context saved after an earlier one read it.
          checked: undefined,
          authorizations: authorizations + 1,
          standing: [...standing, args.event.id],
        }
      }),
      /**
       * Clears the signed-out mark after a change committed a session that is no update and no guest
       * session.
       */
      commit: assign({ marked: false }),
      /** Counts an authorization's `before` that started. */
      preflight: assign((args) => ({
        preflights: args.context.preflights + 1,
      })),
      /** Counts an authorization's `before` that ended. */
      preflighted: assign((args) => ({
        preflights: args.context.preflights - 1,
      })),
      /** Records that a subscription deferred its initial load while a read was in progress. */
      defer: assign({ deferred: true }),
      /**
       * Records another context's sign-in that a sign-out here defers. A logout of this instance that
       * ended since the sign-out started can have revoked its tokens, although its save came later.
       */
      deferSignIn: assign((args) => {
        const { logouts, preceding } = args.context
        return {
          arrival: {
            ...logouts,
            succeeded: preceding?.succeeded ?? logouts.succeeded,
            unknown: preceding?.unknown ?? logouts.unknown,
          },
        }
      }),
      /** Counts a callback that started inside an authorization. */
      delegate: assign((args) => {
        assertEvent(args.event, 'delegate.start')
        const { delegations, standingDelegations } = args.context
        return {
          delegations: delegations + 1,
          standingDelegations: [...standingDelegations, args.event.id],
        }
      }),
      /** Counts a callback inside an authorization that ended. */
      delegated: assign((args) => {
        assertEvent(args.event, 'delegate.end')
        const { delegations, standingDelegations } = args.context
        return {
          delegations: delegations - 1,
          standingDelegations: without(standingDelegations, args.event.id),
        }
      }),
      /**
       * Counts an authorization that ended. An authorization that set no session keeps the expired
       * session, which the next one renews.
       */
      authorized: assign((args) => {
        assertEvent(args.event, 'authorize.end')
        const { authorizations, checked, standing } = args.context
        return {
          authorizations: authorizations - 1,
          // A later authorization reads the store again.
          checked: authorizations > 1 ? checked : undefined,
          standing: without(standing, args.event.id),
        }
      }),
      /**
       * Counts an authorization that started in the callback of the only authorization in progress,
       * such as `authorize` in a function `reauthorize`. It keeps that authorization's read of the
       * store, as the authorization's own request does.
       */
      nest: assign((args) => {
        assertEvent(args.event, 'authorize.start')
        const { authorizations, standing } = args.context
        return {
          authorizations: authorizations + 1,
          standing: [...standing, args.event.id],
        }
      }),
      /**
       * Counts an authorization that ended during a callback inside an authorization. A later
       * authorization in the callback, such as a fallback, reads the store again.
       */
      unnest: assign((args) => {
        assertEvent(args.event, 'authorize.end')
        const { authorizations, standing } = args.context
        return {
          authorizations: authorizations - 1,
          checked: undefined,
          standing: without(standing, args.event.id),
        }
      }),
      /** Starts the wait of a refusal's end for the lock. */
      refusing: assign((args) => {
        assertEvent(args.event, 'refusal.start')
        return { refusing: [...args.context.refusing, args.event.userId] }
      }),
      /** Ends the wait of a refusal's end for the lock. */
      refused: assign((args) => {
        assertEvent(args.event, 'refusal.end')
        // Each end removes only its own entry, so an overlapping end of the same user keeps the user.
        const index = args.context.refusing.indexOf(args.event.userId)
        if (index === -1) return {}
        return {
          refusing: args.context.refusing.filter((_, entry) => entry !== index),
        }
      }),
      /**
       * Records that the authorizations in progress read the store for the kept expired session, at
       * the version that the read left.
       */
      check: assign((args) => ({
        checked:
          args.context.authorizations > 0 ? args.context.version : undefined,
      })),
      /** Empties the session again after a sign-out, and records the version of that sign-out. */
      empty: assign((args) => ({
        session: undefined,
        signedOut: args.context.version + 1,
        version: args.context.version + 1,
      })),
      /** Counts an exclusive lock run that settled. */
      exclusiveEnd: assign((args) => ({
        exclusives: Math.max(0, args.context.exclusives - 1),
      })),
      /** Counts an exclusive lock run that acquired the lock. */
      exclusiveStart: assign((args) => ({
        exclusives: args.context.exclusives + 1,
      })),
      /**
       * Marks the session whose access keys expired while the instance held it. The instance keeps
       * it, so a read empties it and a transaction's retry renews it, as before its expiry.
       */
      expire: assign((args) => ({ expired: args.context.session })),
      /**
       * Marks the stored session that a status subscription's load found expired, and records the
       * load. The instance keeps it, so a read empties it and an authorization renews it, as after
       * an expiry in an open page.
       */
      lapse: assign((args) => ({
        deferred: false,
        expired: args.context.session,
        lapsed: args.context.session,
        loaded: true,
      })),
      /**
       * Sets the session that the store holds. A change that completed first is newer, so it stays.
       * A read after `load`, such as a retry after a failed read, sets only a session whose access
       * key holds, which `load` would keep. `load` checks the first read itself.
       */
      hydrate: assign((args) => {
        assertEvent(args.event, 'hydrate')
        if (args.context.version > 0) return {}
        if (args.context.loaded && args.event.expired) return {}
        return {
          grant: { ...args.context.grant, id: args.event.grantId },
          session: args.event.session,
        }
      }),
      /**
       * Counts a run of this instance that emptied the session. A later call joins it only while no
       * change followed.
       */
      advance: assign((args) => {
        const { signingOut } = args.context
        if (!signingOut || signingOut.pending < 1) return {}
        return {
          cleared: args.context.cleared + 1,
          signingOut: { ...signingOut, pending: signingOut.pending - 1 },
        }
      }),
      /** Counts a message of another context that arrived during a sign-out here. */
      interrupt: assign((args) => ({
        interrupts: args.context.interrupts + 1,
      })),
      /** Counts a sign-out that shares the one in progress. It ends the expired session too. */
      join: assign((args) => ({
        renewing: undefined,
        signOuts: args.context.signOuts + 1,
        standing: [],
        standingDelegations: [],
      })),
      /**
       * Counts a sign-out run that ended, and the logout in progress for one with `everywhere`. The
       * last run ends the sign-out in progress.
       */
      finish: assign((args) => {
        assertEvent(args.event, 'signOut.finish')
        const { logouts, signingOut } = args.context
        const runs = (signingOut?.runs ?? 1) - 1
        return {
          logouts: args.event.everywhere
            ? { ...logouts, running: logouts.running - 1 }
            : logouts,
          // The runs end in order, so a run that ended without emptying the session is no longer pending.
          signingOut:
            signingOut && runs > 0
              ? {
                  ...signingOut,
                  pending: Math.min(signingOut.pending, runs),
                  runs,
                }
              : undefined,
          // A logout of the run that ended revokes no sign-in that arrives during a later run.
          preceding: runs > 0 ? logouts : undefined,
        }
      }),
      /**
       * Records that `load` checked the stored session. A lapsed session whose access key holds
       * again, as after the device clock was corrected, is a sign-in again, so its mark clears.
       */
      load: assign((args) => {
        assertEvent(args.event, 'load')
        const { expired, lapsed, session } = args.context
        if (!args.event.valid || !lapsed || session !== lapsed)
          return { deferred: false, loaded: true }
        return {
          deferred: false,
          expired: expired === lapsed ? undefined : expired,
          lapsed: undefined,
          loaded: true,
        }
      }),
      /**
       * Sets the signed-out mark after a sign-out with `everywhere` that rejected, since the browser's
       * Tempo ID session can outlive it.
       */
      reject: assign({ marked: true }),
      /**
       * Sets the signed-out mark of another tab's sign-out without `everywhere`, which the store holds,
       * so a call with `reauthorize` here authorizes nothing and holds no status. A sign-out with
       * `everywhere` keeps the mark of an earlier sign-out here, since no sign-in followed it.
       */
      remote: assign((args) => {
        assertEvent(args.event, 'signOut.remote')
        return { marked: args.event.marked || args.context.marked }
      }),
      /** Moves the access keys of the kept expired session to the selected chain. */
      move: assign((args) => {
        assertEvent(args.event, 'renewing.move')
        const { renewing } = args.context
        const { chainId } = args.event
        return {
          moved: chainId,
          renewing: renewing && toChain(renewing, { chainId }),
        }
      }),
      /**
       * Counts the end of another tab's logout, which succeeded or received no answer, so it can have
       * revoked this tab's tokens.
       */
      conclude: assign((args) => ({
        logouts: {
          ...args.context.logouts,
          ended: args.context.logouts.ended + 1,
        },
      })),
      /**
       * Counts another tab's logout that revoked no token, since Tempo ID refused it or the tab sent
       * none, so this tab's sign-out revokes its own tokens.
       */
      spare: assign((args) => ({
        logouts: {
          ...args.context.logouts,
          refused: args.context.logouts.refused + 1,
        },
      })),
      /** Counts another tab's logout, which revokes the tokens of this tab's restore. */
      logout: assign((args) => ({
        logouts: {
          ...args.context.logouts,
          remote: args.context.logouts.remote + 1,
          started: args.context.logouts.started + 1,
        },
      })),
      /** Counts a `session.get` or `authorize` call that settled, clearing any deferred load at the last one. */
      readEnd: assign((args) => ({
        deferred: args.context.reads <= 1 ? false : args.context.deferred,
        reads: Math.max(0, args.context.reads - 1),
      })),
      /** Counts a `session.get` or `authorize` call that started. */
      readStart: assign((args) => ({
        reads: args.context.reads + 1,
      })),
      /**
       * Empties the session at a refusal marked `signedIn`, and counts the refusal and the change.
       * The refused sign-in can be another user's, so outside an authorization it ends the renewal.
       */
      refuse: assign((args) => ({
        deferred: false,
        loaded: true,
        refusals: args.context.refusals + 1,
        renewing:
          args.context.authorizations > 0 ? args.context.renewing : undefined,
        session: undefined,
        version: args.context.version + 1,
      })),
      /**
       * Loads the saved session after the last read that deferred a subscription's load settled
       * without loading it. `Session.ts` provides it.
       */
      resume: () => {},
      /** Saves `context.session` to the store. `Session.ts` provides it. */
      save: () => {},
      /** Ends the wait of another context's sign-in that a sign-out here deferred. */
      settleSignIn: assign({ arrival: undefined }),
      /** Sets the session, and counts the change, and the sign-in when it is one. */
      set: assign((args) => {
        assertEvent(args.event, 'set')
        const { context, event } = args
        return {
          // A change of the adopted session, such as its refresh or its account read, keeps the mark.
          // A sign-in or a sign-out of the instance itself clears it.
          adopted: !!event.session && !event.signIn && context.adopted,
          deferred: false,
          grant: event.grant ?? context.grant,
          loaded: true,
          // A new session replaces the expired one that an authorization renews. Without one, the
          // next authorization renews it, also after `load` emptied it outside an authorization.
          ...machines.keeps({ context, event }),
          session: event.session,
          signIns: event.signIn ? context.signIns + 1 : context.signIns,
          version: context.version + 1,
        }
      }),
      /**
       * Records a sign-out run that started, which becomes the latest, and sets the signed-out mark of
       * a sign-out without `everywhere`. A run with `everywhere` counts a logout that starts and runs.
       */
      start: assign((args) => {
        assertEvent(args.event, 'signOut.start')
        const { logouts, signingOut } = args.context
        const { everywhere } = args.event
        return {
          // The run reads the store again, so it ends the session of a deferred sign-in too.
          arrival: undefined,
          logouts: everywhere
            ? {
                ...logouts,
                running: logouts.running + 1,
                started: logouts.started + 1,
              }
            : logouts,
          interrupts: args.context.interrupts + 1,
          marked: !everywhere,
          preceding: signingOut ? args.context.preceding : logouts,
          signingOut: {
            everywhere,
            pending: (signingOut?.pending ?? 0) + 1,
            runs: (signingOut?.runs ?? 0) + 1,
          },
        }
      }),
      /** Counts a run of `onSignIn` hooks that settled. */
      signInHooksEnd: assign((args) => ({
        signInHooks: Math.max(0, args.context.signInHooks - 1),
      })),
      /** Counts a run of `onSignIn` hooks that started. */
      signInHooksStart: assign((args) => ({
        signInHooks: args.context.signInHooks + 1,
      })),
      /**
       * Empties the session at a sign-out, which overtakes every change that started before it. It
       * ends the expired session too, so no authorization shows it again. The authorizations in
       * progress set no session after it, so they hold the status no more.
       */
      signOut: assign((args) => ({
        deferred: false,
        loaded: true,
        renewing: undefined,
        session: undefined,
        signedOut: args.context.version + 1,
        signOuts: args.context.signOuts + 1,
        standing: [],
        standingDelegations: [],
        version: args.context.version + 1,
      })),
      /**
       * Counts a logout of this instance of unknown outcome, which can have revoked the Tempo ID
       * session's tokens.
       */
      doubt: assign((args) => ({
        logouts: {
          ...args.context.logouts,
          unknown: args.context.logouts.unknown + 1,
        },
      })),
      /** Counts a logout of this instance that succeeded, which revoked the Tempo ID session's tokens. */
      succeed: assign((args) => ({
        logouts: {
          ...args.context.logouts,
          succeeded: args.context.logouts.succeeded + 1,
        },
      })),
    },
    delays: {
      /**
       * The time until the session's access keys expire, in milliseconds, as {@link expiresAt}
       * decides. `Session.ts` provides it from the clock. Here, the longest delay of a timer stands
       * in for it, so the machine reads no clock.
       */
      expiry: () => 2 ** 31 - 1,
    },
    guards: {
      /** Whether a subscription's initial load defers to a read in progress before `load`. */
      deferring: (args) => !args.context.loaded && args.context.reads > 0,
      /** Whether a callback inside an authorization runs. */
      delegating: (args) => args.context.delegations > 0,
      /**
       * Whether a sign-out joins the one in progress. It joins a run that has not emptied the
       * session yet, whose emptying overtakes every change before it, and otherwise only while no
       * change followed that sign-out, such as a sign-in here or in another context. A call with
       * `everywhere` never joins one without it.
       */
      joins: (args) => {
        assertEvent(args.event, 'signOut.join')
        const { arrival, signedOut, signingOut, version } = args.context
        if (!signingOut || arrival) return false
        if (signingOut.pending === 0 && signedOut !== version) return false
        return signingOut.everywhere || !args.event.everywhere
      },
      /**
       * Whether an authorization starts in a callback of the only authorization in progress, so no
       * other authorization starts beside it.
       */
      nested: (args) =>
        args.context.delegations > 0 && args.context.authorizations === 1,
      /** Whether the last read settled without loading the session after a subscription deferred its load. */
      resuming: (args) =>
        !args.context.loaded &&
        args.context.deferred &&
        args.context.reads === 1,
      /** Whether the store holds the session that a `set` sets, so no write follows. */
      saved: (args) => {
        assertEvent(args.event, 'set')
        return !!args.event.saved
      },
      /** Whether the instance holds no session, so no sign-in followed the sign-out. */
      sessionless: (args) => !args.context.session,
      /** Whether {@link select} selects `params.status` for the context. */
      selects: (
        args,
        params: { status: Session.Status<Session.Any>['status'] },
      ) => select(args.context) === params.status,
      /** Whether no load or change has set the session yet. */
      unloaded: (args) => !args.context.loaded,
    },
    types: {
      context: {} as machines.session.Context,
      events: {} as machines.session.Event,
    },
  }).createMachine({
    context: {
      adopted: false,
      arrival: undefined,
      authorizations: 0,
      checked: undefined,
      cleared: 0,
      deferred: false,
      delegations: 0,
      exclusives: 0,
      expired: undefined,
      grant: { id: undefined, source: 'adopted', version: 0 },
      interrupts: 0,
      lapsed: undefined,
      loaded: false,
      logouts: {
        ended: 0,
        refused: 0,
        remote: 0,
        running: 0,
        started: 0,
        succeeded: 0,
        unknown: 0,
      },
      marked: false,
      moved: undefined,
      preceding: undefined,
      preflights: 0,
      reads: 0,
      refusals: 0,
      refusing: [],
      renewing: undefined,
      session: undefined,
      signedOut: undefined,
      signingOut: undefined,
      signInHooks: 0,
      signIns: 0,
      signOuts: 0,
      standing: [],
      standingDelegations: [],
      version: 0,
    },
    id: 'session',
    initial: 'pending',
    on: {
      // The store already holds another tab's change, so neither saves it again.
      adopt: { actions: 'adopt', target: '.settling' },
      'authorize.end': [
        { actions: 'unnest', guard: 'delegating', target: '.settling' },
        { actions: 'authorized', target: '.settling' },
      ],
      'authorize.start': [
        { actions: 'nest', guard: 'nested', target: '.settling' },
        { actions: 'authorize', target: '.settling' },
      ],
      // The events that change no value of `select` stay in the state.
      'change.commit': { actions: 'commit' },
      // The runner empties the store under the lock, after any refresh that holds it.
      'change.refuse': { actions: 'refuse', target: '.settling' },
      'delegate.end': { actions: 'delegated' },
      'delegate.start': { actions: 'delegate' },
      'exclusive.end': { actions: 'exclusiveEnd' },
      'exclusive.start': { actions: 'exclusiveStart' },
      hydrate: { actions: 'hydrate', target: '.settling' },
      'hydrate.defer': { actions: 'defer', guard: 'deferring' },
      'lapsed.checked': { actions: 'check' },
      // A read or a change that set the session first is newer, so the mark applies only before it.
      'lapsed.loaded': {
        actions: 'lapse',
        guard: 'unloaded',
        target: '.settling',
      },
      // A preflight changes no value of `select`, so the status stays.
      'preflight.end': { actions: 'preflighted' },
      'preflight.start': { actions: 'preflight' },
      load: { actions: 'load', target: '.settling' },
      'logout.remote': { actions: 'logout' },
      'logout.remote_end': { actions: 'conclude' },
      'logout.remote_refuse': { actions: 'spare' },
      'logout.succeed': { actions: 'succeed' },
      'logout.unknown': { actions: 'doubt' },
      'read.end': [
        { actions: ['readEnd', 'resume'], guard: 'resuming' },
        { actions: 'readEnd' },
      ],
      'read.start': { actions: 'readStart' },
      // The end of a refusal changes no value of `select`.
      'refusal.end': { actions: 'refused' },
      'refusal.start': { actions: 'refusing' },
      'renewing.move': { actions: 'move', target: '.settling' },
      save: { actions: 'save' },
      // The write follows the assignment, so it saves the new session, unless the store holds it.
      set: [
        { actions: 'set', guard: 'saved', target: '.settling' },
        { actions: ['set', 'save'], target: '.settling' },
      ],
      'signIn.defer': { actions: 'deferSignIn' },
      'signIn.settle': { actions: 'settleSignIn' },
      'signInHooks.end': { actions: 'signInHooksEnd' },
      'signInHooks.start': { actions: 'signInHooksStart' },
      signOut: { actions: ['signOut', 'advance', 'save'], target: '.settling' },
      'signOut.empty': { actions: ['empty', 'save'], target: '.settling' },
      'signOut.finish': { actions: 'finish' },
      'signOut.join': { actions: 'join', guard: 'joins', target: '.settling' },
      // A sign-in that followed the sign-out holds the Tempo ID session, so the mark stays clear.
      'signOut.reject': { actions: 'reject', guard: 'sessionless' },
      'signOut.remote': { actions: ['signOut', 'remote'], target: '.settling' },
      'signOut.interrupt': { actions: 'interrupt' },
      'signOut.start': { actions: 'start' },
    },
    states: {
      pending: {},
      reauthorizing: {},
      settling: {
        always: [
          { guard: selects('signedIn'), target: 'signedIn' },
          { guard: selects('reauthorizing'), target: 'reauthorizing' },
          { guard: selects('pending'), target: 'pending' },
          { target: 'signedOut' },
        ],
      },
      // Each change of the session leaves `signedIn` through `settling`, so the timer follows it.
      signedIn: {
        after: { expiry: { actions: 'expire', target: 'settling' } },
      },
      signedOut: {},
    },
  })

  /** The types of {@link session}. */
  export namespace session {
    /**
     * The context of the machine. `session` and `renewing` are the values to show. The counters order
     * the changes, as {@link Event} describes, and no app reads them.
     */
    export type Context = {
      /**
       * Whether the last change of the session came from another context, such as another tab's
       * sign-in, which the instance adopted without a write. A later change of that session, such as
       * its refresh, keeps it. `false` after a sign-in or a sign-out of the instance itself, and at
       * the start.
       */
      adopted: boolean
      /**
       * The counts of logouts that another context's sign-in follows, which arrived during a sign-out
       * here and waits for its adoption. A later count can have revoked the tokens of that sign-in.
       * `undefined` while none waits.
       */
      arrival: Context['logouts'] | undefined
      /**
       * The number of authorizations in progress. Those that no sign-out overtook hold the status at
       * `pending` or `reauthorizing`.
       */
      authorizations: number
      /**
       * The version at which the authorizations in progress read the store for the kept expired
       * session. A load at that version inside one reads nothing more. `undefined` once the last one
       * ends.
       */
      checked: number | undefined
      /**
       * The number of this instance's sign-out runs that emptied the session. Each also counts in
       * `signOuts`, which a join and another tab's sign-out count too.
       */
      cleared: number
      /**
       * Whether a subscription deferred its initial load while a read was in progress before
       * `load`. Cleared once the session loads or the last read settles.
       */
      deferred: boolean
      /**
       * The chain that the last switch selected since a change set a session. A kept expired session
       * that the instance adopts later, such as from a read that started before the switch, moves to
       * it too.
       */
      moved: number | undefined
      /**
       * The counts of logouts before the current sign-out run started. `undefined` while no sign-out
       * runs.
       */
      preceding: Context['logouts'] | undefined
      /**
       * The number of authorizations whose `before` runs, before the authorization starts. A read
       * without a session waits for them, and they hold no status.
       */
      preflights: number
      /**
       * The number of callbacks in progress inside an authorization, such as a function
       * `reauthorize`. Each one holds its authorization, which a read of the session then waits for
       * no more, since the authorization waits for the callback.
       */
      delegations: number
      /** The number of counted `exclusive` runs holding the lock on this instance. */
      exclusives: number
      /**
       * The session whose access keys expired while the instance held it, or that a status
       * subscription's load found expired, which the status shows as signed out. A load empties it.
       * Another session in `session` leaves it stale.
       */
      expired: Session.Any | undefined
      /** The latest grant, retained after sign-out so a pending connect detects that the grant ended. */
      grant: {
        /** The identifier saved beside the session, absent on earlier records. */
        id: string | undefined
        /** Whether this instance committed the grant or adopted it from the store. */
        source: 'adopted' | 'local'
        /** The session version that issued or adopted this grant. A rollback restores the earlier grant and its version. */
        version: number
      }
      /**
       * The number of events that end the follow of the sign-ins that started during a sign-out
       * here: each run of a sign-out that starts here, and each message of another context's sign-in
       * or sign-out that arrives while one runs.
       */
      interrupts: number
      /**
       * The saved session that a status subscription's load found expired. The instance never held
       * it with a valid access key, so `session.subscribe` listeners never receive it. Another
       * session in `session` leaves it stale.
       */
      lapsed: Session.Any | undefined
      /**
       * Whether the stored session loaded, or a change set the session first. Before that, the stored
       * copy can hold an expired access key, so the status stays `pending`.
       */
      loaded: boolean
      /**
       * The sign-outs with `everywhere` in this instance, and the logouts of other tabs: how many
       * started, and how many of this instance's still run, succeeded, or have an unknown outcome.
       * A logout that succeeds revokes the tokens that the Tempo ID session issued. One that Tempo ID
       * refuses revokes none.
       */
      logouts: {
        /**
         * The number of other tabs' logouts that succeeded or received no answer, as their tabs
         * reported. A tab that closes during its logout reports none.
         */
        ended: number
        /**
         * The number of other tabs' logouts that revoked no token, since Tempo ID refused them or
         * their tabs sent none, as their tabs reported.
         */
        refused: number
        /** The number of other tabs' logouts that started. */
        remote: number
        /** The number of this instance's sign-outs with `everywhere` in progress. */
        running: number
        /** The number of logouts that started, here or in another tab. */
        started: number
        /**
         * The number of this instance's logouts that succeeded. Another tab's logout that succeeded
         * counts in `ended`.
         */
        succeeded: number
        /**
         * The number of this instance's logouts of unknown outcome, which can have revoked the
         * tokens: one that failed without a refusal, such as without an answer or with a server
         * error, and one of an overtaken sign-in, which no restore waits for.
         */
        unknown: number
      }
      /**
       * Whether a sign-out without `everywhere` followed the last sign-in, in this instance or in
       * another tab. The store's copy holds it for other tabs and later runs. A refresh, or another
       * tab's save, never clears it.
       */
      marked: boolean
      /**
       * The number of `session.get` and `authorize` calls in progress, which hold off a
       * subscription's initial load until they settle.
       */
      reads: number
      /**
       * The number of refusals marked `signedIn` that emptied the session. Each one overtakes an
       * update that started before it, as a sign-out does.
       */
      refusals: number
      /**
       * The users of the sessions that a refusal marked `signedIn` emptied, whose end waits for the
       * lock, one entry per end. The store keeps each session, or another context's successor of
       * it, until its end.
       */
      refusing: readonly string[]
      /**
       * The saved session whose access key expired, which the next authorization renews. Absent
       * after a change sets a session, after a sign-out, and after a refusal outside an authorization.
       */
      renewing: Session.Any | undefined
      /** The signed-in session, or `undefined` while signed out. */
      session: Session.Any | undefined
      /** The `version` that the latest sign-out produced, until another change follows it. */
      signedOut: number | undefined
      /**
       * The sign-out in progress, which a second call of the same scope joins, so the session's
       * token is revoked once. Absent while no sign-out runs.
       */
      signingOut:
        | {
            /** Whether the latest run ends the Tempo ID session too. */
            everywhere: boolean
            /** The number of runs that have not emptied the session yet. */
            pending: number
            /** The number of runs in progress. Each run follows the one before it. */
            runs: number
          }
        | undefined
      /** The number of `onSignIn` hook runs in progress on this instance. */
      signInHooks: number
      /** The number of sign-ins, which overtake a restore that started before them. */
      signIns: number
      /** The number of sign-outs, which overtake every change that started before them. */
      signOuts: number
      /**
       * The IDs of the authorizations in progress that no sign-out overtook. A sign-out empties the
       * list, so the status is `signedOut` before Tempo ID answers the overtaken ones.
       */
      standing: readonly (symbol | undefined)[]
      /**
       * The IDs of the callbacks in progress inside an authorization that no sign-out overtook. A
       * sign-out empties the list, as it empties `standing`.
       */
      standingDelegations: readonly (symbol | undefined)[]
      /** The number of completed changes. A change that began before a newer one completed is overtaken. */
      version: number
    }

    /**
     * An event of the machine. Each one that sets the session counts a change in `version`, and saves
     * the session through `save`, except `hydrate`, which reads it from the store.
     */
    export type Event =
      | {
          /** The grant of the session that the store holds. */
          grantId?: string | undefined
          /**
           * The instance's session whose access key expired, which another context emptied to renew
           * it. The next authorization here renews it too, and the status shows it while one runs.
           */
          renewing?: Session.Any | undefined
          /**
           * The session that another tab saved, which the store already holds, or `undefined` for an
           * empty store that no sign-out emptied, such as a renewal of an expired session.
           */
          session: Session.Any | undefined
          /** Whether the session is another user's, which overtakes a restore that started before it. */
          signIn: boolean
          /** Another tab saved a newer session, or emptied it, which this instance sets without a write. */
          type: 'adopt'
        }
      | {
          /** The ID of the authorization, as its start named it. */
          id?: symbol | undefined
          /** An authorization of the browser's Tempo ID session ended. */
          type: 'authorize.end'
        }
      | {
          /** The ID of the authorization. Authorizations without one are interchangeable. */
          id?: symbol | undefined
          /** An authorization of the browser's Tempo ID session started. */
          type: 'authorize.start'
        }
      | {
          /**
           * A change that is no update committed a session that is no guest session, which clears the
           * signed-out mark.
           */
          type: 'change.commit'
        }
      | {
          /** An authorization's `before` ended, after its authorization started or with a refusal. */
          type: 'preflight.end'
        }
      | {
          /** An authorization's `before` started, before its authorization. */
          type: 'preflight.start'
        }
      | {
          /** The ID of the callback, as its start named it. */
          id?: symbol | undefined
          /** A callback inside an authorization ended. */
          type: 'delegate.end'
        }
      | {
          /** The ID of the callback. Callbacks without one are interchangeable. */
          id?: symbol | undefined
          /** A callback inside an authorization, such as a function `reauthorize`, started. */
          type: 'delegate.start'
        }
      | {
          /** A refusal marked `signedIn` emptied the session that the change started from. */
          type: 'change.refuse'
        }
      | {
          /** A counted `exclusive` run released the lock. */
          type: 'exclusive.end'
        }
      | {
          /** A counted `exclusive` run acquired the lock. */
          type: 'exclusive.start'
        }
      | {
          /** The grant of the session that the store holds. */
          grantId?: string | undefined
          /**
           * Whether the session's access key expired, which the running module reads from the clock.
           * A read after `load` sets no expired session.
           */
          expired: boolean
          /** The session that the store holds. A change that completed first is newer, so it stays. */
          session: Session.Any | undefined
          /** The store's session loaded. */
          type: 'hydrate'
        }
      | {
          /** A subscription's microtask ran while a read was in progress before `load`, deferring its load. */
          type: 'hydrate.defer'
        }
      | {
          /** The authorizations in progress read the store for the kept expired session. */
          type: 'lapsed.checked'
        }
      | {
          /** A status subscription's load found the stored session expired, and kept it. */
          type: 'lapsed.loaded'
        }
      | {
          /** A `session.get` or `authorize` call settled. */
          type: 'read.end'
        }
      | {
          /** A `session.get` or `authorize` call started, before `loadCore` resolves. */
          type: 'read.start'
        }
      | {
          /** The end of a refusal emptied the store, or failed. */
          type: 'refusal.end'
          /** The user of the session that the refusal ended. */
          userId: string
        }
      | {
          /** The end of a refusal waits for the lock. */
          type: 'refusal.start'
          /** The user of the session that the refusal ended. */
          userId: string
        }
      | {
          /** `load` found the stored session valid, or found none. */
          type: 'load'
          /**
           * Whether the held session's access key holds when the load ran, which the caller reads
           * from the clock, so a lapsed session that holds again, as after a corrected clock, shows.
           */
          valid?: boolean | undefined
        }
      | {
          /** The chain that a switch selected. */
          chainId: number
          /** A switch of chain moves the kept expired session's access keys. */
          type: 'renewing.move'
        }
      | {
          /** Another tab's sign-out with `everywhere` started its logout. */
          type: 'logout.remote'
        }
      | {
          /**
           * Another tab's logout succeeded or received no answer, so it can have revoked this tab's
           * tokens.
           */
          type: 'logout.remote_end'
        }
      | {
          /** Another tab's logout revoked no token, since Tempo ID refused it or the tab sent none. */
          type: 'logout.remote_refuse'
        }
      | {
          /** A logout of this instance succeeded, so Tempo ID ended its session and revoked its tokens. */
          type: 'logout.succeed'
        }
      | {
          /**
           * A logout of this instance has an unknown outcome: it failed without a refusal, or an
           * overtaken sign-in started it.
           */
          type: 'logout.unknown'
        }
      | {
          /** Saves the current session again, such as after a sign-out read a stale copy in the store. */
          type: 'save'
        }
      | {
          /**
           * The session that the store must still hold when the runner saves the new one. Absent, the
           * runner saves it whatever the store holds.
           */
          expected?: CommitOptions['expected']
          /** A new grant or the grant that a handoff restores. An update keeps the current grant. */
          grant?: Context['grant'] | undefined
          /**
           * The session whose access key expired, which `load` emptied. The next authorization in
           * this instance renews it, and the status shows it while one runs.
           */
          renewing?: Session.Any | undefined
          /** Whether the store holds the new session already, so the runner writes nothing. */
          saved?: boolean | undefined
          /** The new session, or `undefined` to empty it. */
          session: Session.Any | undefined
          /** Whether the change is a sign-in, which overtakes a restore that started before it. */
          signIn?: boolean | undefined
          /** A change set the session. */
          type: 'set'
          /** Whether the change updates the session's tokens or account, such as a refresh. */
          update?: boolean | undefined
        }
      | {
          /** A run of `onSignIn` hooks settled. */
          type: 'signInHooks.end'
        }
      | {
          /** A run of `onSignIn` hooks started. */
          type: 'signInHooks.start'
        }
      | {
          /** Whether another tab should check for an erased grant. */
          cleanup?: boolean | undefined
          /** The ID of the sign-out's logout, for a sign-out with `everywhere`. */
          logout?: string | undefined
          /** A sign-out emptied the session, and overtakes every change that started before it. */
          type: 'signOut'
        }
      | {
          /** Whether another tab should check for an erased grant. */
          cleanup?: boolean | undefined
          /** The ID of the sign-out's logout, for a sign-out with `everywhere`. */
          logout?: string | undefined
          /** A sign-out emptied the store again, after another context saved the session it ended. */
          type: 'signOut.empty'
        }
      | {
          /** Whether the run ends the Tempo ID session too. */
          everywhere: boolean
          /** A sign-out run ended, with or without an error. */
          type: 'signOut.finish'
        }
      | {
          /** Whether the call ends the Tempo ID session too, which a run without it never serves. */
          everywhere: boolean
          /**
           * A second sign-out shares the one in progress, and overtakes the changes that started
           * before it. The `joins` guard refuses a call that cannot share it.
           */
          type: 'signOut.join'
        }
      | {
          /**
           * A sign-out run with `everywhere` rejected, such as for a logout without a response, so
           * the browser's Tempo ID session can outlive it.
           */
          type: 'signOut.reject'
        }
      | {
          /**
           * Whether the sign-out marked the store signed out, since it kept the browser's Tempo ID
           * session, as a sign-out without `everywhere` does.
           */
          marked: boolean
          /**
           * Another tab's sign-out emptied the store, and overtakes every change that started before
           * it. The instance empties the session without a write.
           */
          type: 'signOut.remote'
        }
      | {
          /**
           * A message of another context's sign-in or sign-out arrived while a sign-out of this
           * instance ran, which skipped its adoption.
           */
          type: 'signOut.interrupt'
        }
      | {
          /**
           * A message of another context's sign-in arrived while a sign-out of this instance ran, which
           * can have read the store before that sign-in's save.
           */
          type: 'signIn.defer'
        }
      | {
          /** The adoption of a deferred sign-in started, or a later one took its place. */
          type: 'signIn.settle'
        }
      | {
          /** Whether the run ends the Tempo ID session too. */
          everywhere: boolean
          /** A sign-out run started, which follows the run before it. */
          type: 'signOut.start'
        }

    /** A running instance of {@link machine}. */
    export type Actor = XStateActor<typeof session>

    /** A snapshot of {@link machine}. */
    export type Snapshot = ReturnType<Actor['getSnapshot']>
  }

  /**
   * Returns whether a read of another tab's save, which started at `version`, still applies: no
   * change completed during the read, and no sign-out runs here. A sign-out reads the store again
   * under the lock, and the message of a sign-in waits for its end.
   */
  export function adoptable(
    options: machines.adoptable.Options,
  ): machines.adoptable.ReturnType {
    const { current, version } = options
    return current.version === version && !current.signingOut
  }

  export declare namespace adoptable {
    type Options = {
      /** The instance's context once the read completes. */
      current: session.Context
      /** The `version` when the read started. */
      version: number
    }

    type ReturnType = boolean
  }

  /**
   * Returns whether a reload's read of the store, which started at `version`, still applies: no
   * change completed during the read, and no sign-out in progress here holds the session empty.
   * That sign-out reads the store again under the lock, and ends the session that another context
   * saved after it. A change that followed the sign-out, such as a sign-in, holds a session that
   * the read still applies to.
   */
  export function reloadable(
    options: machines.reloadable.Options,
  ): machines.reloadable.ReturnType {
    const { current, version } = options
    if (current.version !== version) return false
    return !current.signingOut || current.signedOut !== current.version
  }

  export declare namespace reloadable {
    type Options = {
      /** The instance's context once the read completes. */
      current: session.Context
      /** The `version` when the read started. */
      version: number
    }

    type ReturnType = boolean
  }

  /**
   * Returns what a sign-out ends, once it holds the lock, from the sessions that it read:
   *
   * - `session`: the session whose tokens the sign-out revokes. Another context's refresh can save
   *   the session's later tokens after the sign-out, and those end in place of the rotated ones.
   *   After a failed write, the instance's session ends when the store holds none, such as after a
   *   sign-in whose save the store refused.
   * - `empty`: whether the store holds the ended session's tokens, its own or later ones, and empties
   *   again, so no later load restores them.
   * - `kept`: whether the store holds another context's later sign-in of another user. That sign-in
   *   holds the browser's Tempo ID session, so the sign-out sends no logout, which would end it.
   */
  export function ending(
    options: machines.ending.Options,
  ): machines.ending.ReturnType {
    const { before, current, failed, local, stored, successor } = options
    // After a failed write, an empty store can be a save that the store refused, such as a sign-in's,
    // so the instance's session ends. A stored session still ends as the newer one, since the
    // sign-out empties the store and no other context revokes it.
    const ended = (() => {
      if (failed && !before) return local
      return machines.newer(before, local) ? before : local
    })()
    // After a failed write, a stored session of another user and the instance's session both hold
    // live tokens, such as after a sign-in whose save the store refused. The sign-out erases the
    // store, so both end.
    const unsaved =
      failed &&
      before &&
      local &&
      Session.subject(before) !== Session.subject(local)
        ? local
        : undefined
    if (!stored || !ended)
      return { empty: false, kept: false, session: ended, unsaved }
    // No store held the instance's unsaved session, so no stored copy holds its tokens or their
    // successor. A stored session then is another context's sign-in.
    const held = !(failed && !before)

    // A change in this instance after the sign-out, such as a sign-in, holds a session that the
    // sign-out never ends.
    const own = stored.refreshToken === current?.refreshToken
    // A refresh and a chain switch keep the session's access keys, so a stored copy with other access
    // keys is a later sign-in, such as another tab's, which stays. Any other stored copy, such as this
    // instance's earlier one, is not the session's latest.
    const later =
      held &&
      !own &&
      Session.subject(stored) === Session.subject(ended) &&
      accessKeyIds(stored) === accessKeyIds(ended) &&
      stored.refreshToken !== ended.refreshToken &&
      (order(stored) >= order(ended) ||
        (!!ended.refreshToken &&
          !!stored.refreshToken &&
          successor?.(ended.refreshToken) === stored.refreshToken))
    // A stored copy of the ended session's own tokens, such as one that another context saved again.
    const stale =
      held &&
      !own &&
      stored.refreshToken === ended.refreshToken &&
      Session.subject(stored) === Session.subject(ended)
    // A stored session of the same user can be another tab's restore of the session that ends, which
    // the logout ends.
    const kept =
      !own &&
      !later &&
      !stale &&
      Session.subject(stored) !== Session.subject(ended)

    return {
      empty: later || stale,
      kept,
      session: later ? stored : ended,
      unsaved,
    }
  }

  export declare namespace ending {
    type Options = {
      /** The stored session before the sign-out emptied it. */
      before: Session.Any | undefined
      /** The instance's session once the sign-out holds the lock, such as a later sign-in's. */
      current: Session.Any | undefined
      /**
       * Whether the last write before the sign-out failed, so an empty `before` can be a save that
       * the store refused.
       */
      failed: boolean
      /** The instance's session before the sign-out emptied it. */
      local: Session.Any | undefined
      /** The stored session once the sign-out holds the lock. */
      stored: Session.Any | undefined
      /**
       * Returns the refresh token that the recorded rotations name in place of `token`, `token`
       * itself without a rotation, or `undefined` when they do not tell. Absent, only the order of
       * the sessions shows a refresh of the ended one.
       */
      successor?: ((token: string) => string | undefined) | undefined
    }

    type ReturnType = {
      /** Whether the store empties again, or saves the instance's later session. */
      empty: boolean
      /** Whether the store holds another user's later sign-in, which keeps the Tempo ID session. */
      kept: boolean
      /** The session whose tokens the sign-out revokes, or `undefined` for none. */
      session: Session.Any | undefined
      /**
       * The instance's session, whose save failed, that ends beside `session` when the store held
       * another user's session. Absent otherwise.
       */
      unsaved: Session.Any | undefined
    }
  }

  /**
   * Returns whether a sign-out left the refresh token of a replaced session live, with no context
   * that keeps it, so the replacement's revocation still ends the token. The first row that applies
   * decides.
   *
   * The replacement's revocation holds the lock that a sign-out sends its logout under. So a logout of
   * this instance that still runs sends its request only after the revocation, or was refused.
   *
   * | Since the commit that replaced the session                    | Result  |
   * | ------------------------------------------------------------- | ------- |
   * | The caller names no commit                                    | `false` |
   * | The store holds a session, or its read failed                 | `false` |
   * | No sign-out started, and none erased the session              | `false` |
   * | A logout can have revoked the token, as {@link restored} says | `false` |
   * | One before the commit can have, as {@link covered} says       | `false` |
   * | A disconnection revoked the token with the same user's others | `false` |
   * | Otherwise, also while a logout of this instance runs          | `true`  |
   */
  export function abandoned(
    options: machines.abandoned.Options,
  ): machines.abandoned.ReturnType {
    const { commit, current, disconnected, emptied, starts } = options
    if (!commit) return false
    if (!emptied) return false
    const { context: started, obtained } = commit
    if (!commit.erased && current.signOuts === started.signOuts) return false
    if (machines.restored({ current, started, starts })) return false
    if (disconnected) return false
    return !machines.covered({ current: current.logouts, obtained, starts })
  }

  export declare namespace abandoned {
    type Options = {
      /** The commit that replaced the session, or `undefined` for another cause. */
      commit:
        | {
            /** The instance's context at the commit. */
            context: session.Context
            /**
             * Whether another context's sign-out emptied the session, so no sign-out follows.
             * Defaults to `false`.
             */
            erased?: boolean | undefined
            /** The counts of other tabs' logouts when the instance obtained the replaced session. */
            obtained: machines.covered.Options['obtained']
          }
        | undefined
      /** The instance's context now. */
      current: session.Context
      /** Whether a disconnection ended the session, or a later one of the same user. */
      disconnected: boolean
      /** Whether the store was read and holds no session. */
      emptied: boolean
      /** The other tabs' logouts, as {@link restored} and {@link covered} read them. */
      starts: machines.covered.Options['starts']
    }

    type ReturnType = boolean
  }

  /**
   * Returns whether a context that holds `refreshToken` adopts the `stored` session, as `newer`
   * decides. The token is the `held` session's own, or a successor that `entries` record with its
   * expiry. Without the expiry, adoption is unknown, so the result is false.
   */
  export function adopts(
    options: machines.adopts.Options,
  ): machines.adopts.ReturnType {
    const { entries, held, refreshToken, stored } = options
    // A local or guest session holds no tokens that another context rotates.
    if (!Session.tempoId(held)) return false
    const own = refreshToken === held.refreshToken
    const entry = own
      ? undefined
      : entries.find((entry) => entry.to === refreshToken)
    const expiresAt = own ? held.expiresAt : entry?.expiresAt
    if (!stored || expiresAt === undefined) return false
    if (Session.subject(stored) !== Session.subject(held)) return true
    // A context of an earlier release adopts `stored` only by the `expiresAt` order, and this
    // release by either order, so only a session later by both orders revokes the token. The save
    // of a successor's rotation follows its receipt, so its time stands for that receipt.
    return laterByBoth(stored, {
      other: {
        ...held,
        expiresAt,
        receivedAt: own ? held.receivedAt : entry?.at,
        refreshToken,
      },
    })
  }

  export declare namespace adopts {
    type Options = {
      /** The rotations that the store records, oldest first. */
      entries: readonly Rotation[]
      /** The session that the sign-in replaced. */
      held: Session.Any
      /** The token that another context can hold: the held session's own, or its successor. */
      refreshToken: string
      /** The session that the store holds. */
      stored: Session.Any | undefined
    }

    type ReturnType = boolean
  }

  /**
   * Returns whether the store's rotations can lack a rotation of a refresh token that the instance
   * read at `since`. A full list, or a list that lacks earlier rotations, lacks it if it starts after
   * that read, with one second of slack for clock steps.
   */
  export function lacks(
    options: machines.lacks.Options,
  ): machines.lacks.ReturnType {
    const { entries, since } = options
    const [first] = entries
    if (!first) return false
    if (entries.length < rotationLimit && !first.truncated) return false
    return first.at > since - 1_000
  }

  export declare namespace lacks {
    type Options = {
      /** The rotations that the store records, oldest first. */
      entries: readonly Rotation[]
      /** When the instance read the refresh token, in milliseconds since the epoch. */
      since: number
    }

    type ReturnType = boolean
  }

  /**
   * Returns whether a sign-out after a failed write revokes the instance's own refresh token, which
   * the store may never hold. Another context can have rotated it, or revoked it, so the sign-out
   * revokes it only when the store's rotations show it unrotated:
   *
   * - No token, or a token that Tempo ID revoked already, such as at a disconnection: `false`.
   * - Another tab's logout since the instance obtained the token, which revokes it: `false`.
   * - Unreadable rotations, or a full or truncated list that can lack the rotation: `false`.
   * - A token whose lineage leads elsewhere, or is unknown: `false`.
   * - Otherwise: `true`.
   */
  /**
   * Returns the tokens that entered while the store held the mark of a logout, which a sign-out
   * sends no more. That logout can have run then, so its end revokes them, and a second revocation
   * counts as a reuse. A logout counts as {@link covered} counts it, so a refused one, or one of a
   * tab of an earlier version that never ended, leaves the token to the sign-out.
   *
   * | Since the token entered                               | Sent again |
   * | ----------------------------------------------------- | ---------- |
   * | No other tab's logout started or ended                | yes        |
   * | Each logout that started revoked no token             | yes        |
   * | Only a logout without an ID started                   | yes        |
   * | A logout with an ID started that reported no refusal  | no         |
   * | Another tab's logout ended, such as the mark's        | no         |
   */
  export function outlived(
    options: machines.outlived.Options,
  ): machines.outlived.ReturnType {
    const { current, marked, starts } = options
    return [...marked]
      .filter(([, entered]) =>
        machines.covered({ current, obtained: entered, starts }),
      )
      .map(([token]) => token)
  }

  export declare namespace outlived {
    /** The counts of other tabs' logouts. */
    type Counts = Pick<session.Context['logouts'], 'ended' | 'remote'>

    type Options = {
      /** The counts of other tabs' logouts now. */
      current: Pick<Counts, 'ended'>
      /** The tokens that entered while the store held the mark, each with the counts then. */
      marked: ReadonlyMap<string, Counts>
      /**
       * The other tabs' logouts whose messages named an ID: whether their refusal counted, and the
       * count of other tabs' logouts once each started.
       */
      starts: machines.covered.Options['starts']
    }

    type ReturnType = string[]
  }

  /**
   * Returns the retained tokens that a sign-out sends again: those that no other tab's logout ended
   * since they entered. That logout revoked them, and a second revocation counts as a reuse.
   * Without a context, as in a backend's instance, every retained token is sent.
   */
  export function resent(
    options: machines.resent.Options,
  ): machines.resent.ReturnType {
    const { remote, retained } = options
    return [...retained]
      .filter(([, entered]) => remote === undefined || remote === entered)
      .map(([token]) => token)
  }

  export declare namespace resent {
    type Options = {
      /** The count of other tabs' logouts now, or `undefined` without a context. */
      remote: number | undefined
      /** The retained tokens, each with the count of other tabs' logouts when it entered. */
      retained: ReadonlyMap<string, number>
    }

    type ReturnType = string[]
  }

  /**
   * Returns the tokens that the unanswered entry holds while a sign-out's revocations run, or
   * `undefined` for a sign-out that leaves the entry as it is until their answers. The load that
   * empties an expired session decides the same way for the revocation that follows it.
   *
   * | The sign-out                                                        | Entry                 |
   * | ------------------------------------------------------------------- | --------------------- |
   * | On a page, whose request outlives the unload                        | unchanged             |
   * | Read no entry, which a write would replace                          | unchanged             |
   * | Failed to erase the session, which the next sign-out then ends      | unchanged             |
   * | Revokes no session, so each pending token has its place already     | unchanged             |
   * | On a store without a lock that serializes its sign-outs             | unchanged             |
   * | Would evict a pending token before its revocation answers           | unchanged             |
   * | Otherwise, such as a CLI's                                          | `pending` and `token` |
   */
  export function ahead(
    options: machines.ahead.Options,
  ): machines.ahead.ReturnType {
    const { entry, erased, page, pending, serialized, token } = options
    if (page || !erased || !serialized) return undefined
    if (!entry || !token) return undefined
    if (pending.length >= unansweredLimit) return undefined
    return [...pending, token]
  }

  export declare namespace ahead {
    type Options = {
      /** The tokens that the unanswered entry holds, or `undefined` after a failed read. */
      entry: readonly string[] | undefined
      /** Whether the store took the empty session. */
      erased: boolean
      /** Whether the sign-out runs on a page or in a browser worker. */
      page: boolean
      /** The tokens of earlier sign-outs that this sign-out sends again. */
      pending: readonly string[]
      /** Whether a lock serializes every sign-out on the store. */
      serialized: boolean
      /** The refresh token of the session that the sign-out revokes. */
      token: string | undefined
    }

    type ReturnType = readonly string[] | undefined
  }

  /** Returns whether `tokens` and `others` hold the same refresh tokens in the same order. */
  export function sameTokens(
    tokens: readonly string[],
    others: readonly string[],
  ): boolean {
    if (tokens.length !== others.length) return false
    return tokens.every((token, index) => token === others[index])
  }

  /**
   * Returns the tokens that the instance retains after a sign-out, each with the count of other tabs'
   * logouts when it entered. Only the live tokens that no store holds stay.
   *
   * | A live token                                              | Retained            |
   * | --------------------------------------------------------- | ------------------- |
   * | The unanswered entry holds it                             | no                  |
   * | Retained before the sign-out                              | yes, with its count |
   * | Named in `unsaved`, such as a saved session's own         | yes, with `logouts` |
   * | Otherwise, such as an earlier sign-out's in a kept entry  | no                  |
   */
  export function retains(
    options: machines.retains.Options,
  ): machines.retains.ReturnType {
    const { live, logouts, persisted, retained, unsaved } = options
    const result = new Map<string, number>()
    for (const token of live) {
      if (persisted?.includes(token)) continue
      const entered = retained.get(token)
      if (entered !== undefined) result.set(token, entered)
      else if (unsaved.includes(token)) result.set(token, logouts)
    }
    return result
  }

  export declare namespace retains {
    type Options = {
      /** The tokens whose revocation received no answer in this sign-out. */
      live: readonly string[]
      /** The count of other tabs' logouts when the instance obtained its session. */
      logouts: number
      /** The tokens that the unanswered entry holds, or `undefined` when the store refused it. */
      persisted: readonly string[] | undefined
      /** The tokens retained before the sign-out. */
      retained: ReadonlyMap<string, number>
      /**
       * The refresh tokens that no store holds: the sign-out's own, whose session the store holds no
       * more, and those of its unsaved sessions.
       */
      unsaved: readonly string[]
    }

    type ReturnType = Map<string, number>
  }

  export function revocable(
    options: machines.revocable.Options,
  ): machines.revocable.ReturnType {
    const { entries, held, live, remote, revoked, since, token } = options
    if (!token || token === revoked) return false
    if (remote) return false
    // No other context reads a token that no store held, so none rotated it.
    if (!held) return true
    if (!entries || machines.lacks({ entries, since })) return false
    return live === token
  }

  export declare namespace revocable {
    type Options = {
      /** The rotations that the store records, oldest first, or `undefined` when the read failed. */
      entries: readonly Rotation[] | undefined
      /**
       * Whether a store can have held the token. After a failed write, a store that holds an
       * earlier copy of the same user never held the instance's tokens.
       */
      held: boolean
      /** The latest refresh token of the token's lineage in `entries`, or `undefined` when unknown. */
      live: string | undefined
      /** Whether another tab's logout started since the instance obtained the token. */
      remote: boolean
      /** The refresh token that Tempo ID revoked already, such as at a disconnection. */
      revoked: string | undefined
      /** When the instance obtained the token, in milliseconds since the epoch. */
      since: number
      /** The instance's refresh token. */
      token: string | undefined
    }

    type ReturnType = boolean
  }

  /**
   * Returns the refresh tokens of the `earlier` sessions that another context's sign-in replaced
   * with `ended`, which a sign-out revokes beside the token of `ended`. A refresh keeps the grant of
   * its session, and a sign-in starts a new one. So only a token of another known grant counts, and
   * a token that a refresh rotated without a record never does. The first row that applies decides.
   *
   * | The refresh token of an earlier session                       | Revoked |
   * | ------------------------------------------------------------- | ------- |
   * | The sign-out ends no session                                  | no      |
   * | The sign-out follows a disconnection, which can have ended it | no      |
   * | Its grant, or one of a session that the store or the instance still holds, or of `ended`, is unknown | no |
   * | One of those sessions has its grant, such as after a refresh  | no      |
   * | {@link revocable} refuses it, such as a rotated token         | no      |
   * | Otherwise                                                     | yes     |
   */
  export function replacedTokens(
    options: machines.replacedTokens.Options,
  ): machines.replacedTokens.ReturnType {
    const { earlier, ended, entries, revoked, successor } = options
    if (!ended?.refreshToken || revoked) return []
    const held = options.held.filter((record) => record.session)
    const ending = [...held, ...earlier].find(
      (record) => record.session?.refreshToken === ended.refreshToken,
    )
    const grants = [ending, ...held].map((record) => record?.grantId)
    if (grants.includes(undefined)) return []
    const tokens = earlier.flatMap((record) => {
      const token = record.session?.refreshToken
      if (!token || !record.grantId || grants.includes(record.grantId))
        return []
      const ends = revocable({
        entries,
        held: true,
        live: successor(token),
        remote: options.remote,
        revoked,
        since: options.since,
        token,
      })
      return ends ? [token] : []
    })
    return [...new Set(tokens)]
  }

  export declare namespace replacedTokens {
    type Options = {
      /** The sessions that the store and the instance held before the sign-out emptied them. */
      earlier: readonly Record[]
      /** The session whose tokens the sign-out ends. */
      ended: Session.Any | undefined
      /** The rotations that the store records, oldest first, or `undefined` when the read failed. */
      entries: readonly Rotation[] | undefined
      /** What the instance and the store hold once the sign-out holds the lock. */
      held: readonly Record[]
      /** Whether another tab's logout started or ended since the instance obtained its session. */
      remote: boolean
      /** The refresh token that Tempo ID revoked already, such as at a disconnection. */
      revoked: string | undefined
      /** When the instance obtained its session, in milliseconds since the epoch. */
      since: number
      /** Returns the latest refresh token of a token's lineage, or `undefined` when unknown. */
      successor: (token: string) => string | undefined
    }

    /** A session with its grant. */
    type Record = {
      /** The grant of the sign-in that started the session, or `undefined` when unknown. */
      grantId: string | undefined
      /** The session, or `undefined` for none. */
      session: Session.Any | undefined
    }

    type ReturnType = readonly string[]
  }

  /**
   * Returns whether the revocation of a replaced session, which another context can still hold, runs
   * again at the next sign-out. A refresh keeps the grant of its session, so only a session of
   * another known grant holds no successor of the token, whose revocation then counts as a reuse.
   * The first row that applies decides.
   *
   * | What the revocation finds                                           | Result  |
   * | ------------------------------------------------------------------- | ------- |
   * | The caller names no commit, or the read of the store failed         | `false` |
   * | The grant of the replaced session is unknown                        | `false` |
   * | The grant of the stored session is unknown, or is the replaced one  | `false` |
   * | A stored session of another grant                                   | `true`  |
   * | An empty store, where the successor's grant is unknown or the same  | `false` |
   * | An empty store after a sign-out, such as one whose logout ended it  | `false` |
   * | An empty store with no sign-out here since the commit               | `true`  |
   */
  export function waits(
    options: machines.waits.Options,
  ): machines.waits.ReturnType {
    const { commit, current, record } = options
    if (!commit?.grantId || !record) return false
    const grantId = record.session ? record.grantId : commit.successorGrantId
    if (!grantId || grantId === commit.grantId) return false
    if (record.session) return true
    return current.signOuts === commit.context.signOuts
  }

  export declare namespace waits {
    type Options = {
      /** The commit that replaced the session, or `undefined` for another cause. */
      commit:
        | {
            /** The instance's context at the commit. */
            context: Pick<session.Context, 'signOuts'>
            /** The grant of the replaced session, or `undefined` when unknown. */
            grantId?: string | undefined
            /** The grant of the session that replaced it, or `undefined` when unknown. */
            successorGrantId?: string | undefined
          }
        | undefined
      /** The instance's context now. */
      current: Pick<session.Context, 'signOuts'>
      /** What the store holds, or `undefined` when the read failed. */
      record: replacedTokens.Record | undefined
    }

    type ReturnType = boolean
  }

  /**
   * Returns whether a logout that ends the Tempo ID session overlapped a change: one started since
   * the change started, or one ran when it started. A sign-in that such a logout overtook logs out
   * again, also after a logout that failed. {@link restored} decides for a restore.
   */
  export function loggedOut(
    options: machines.loggedOut.Options,
  ): machines.loggedOut.ReturnType {
    const { current, started } = options
    if (current.logouts.started !== started.logouts.started) return true
    return started.logouts.running > 0
  }

  export declare namespace loggedOut {
    type Options = {
      /** The instance's context now. */
      current: session.Context
      /** The instance's context when the change started. */
      started: session.Context
    }

    type ReturnType = boolean
  }

  /**
   * Returns whether a logout can have revoked the tokens of a restore that a sign-out overtook, so
   * the restore sends no revocation, which would count as a reuse. Returns `undefined` while a
   * sign-out with `everywhere` of this instance runs. The first row that applies decides.
   *
   * A logout of another tab counts from its start until its tab reports that Tempo ID refused it,
   * as {@link covered} counts it. A tab of an earlier version names no ID and reports no refusal, so
   * its logout counts from its start, whatever its outcome.
   *
   * | Since the restore started                                     | Result      |
   * | ------------------------------------------------------------- | ----------- |
   * | Another tab's logout started that reported no refusal         | `true`      |
   * | Another tab's logout ended, also one that started before      | `true`      |
   * | A logout of this instance succeeded                           | `true`      |
   * | A logout of this instance has an unknown outcome              | `true`      |
   * | A sign-out with `everywhere` of this instance runs now        | `undefined` |
   * | Otherwise, such as after a logout that Tempo ID refused       | `false`     |
   */
  export function restored(
    options: machines.restored.Options,
  ): machines.restored.ReturnType {
    const { current, started, starts } = options
    // Each start counts once, so the starts since beyond the refused ones reported no refusal.
    const refused = starts.filter(
      (start) => start.refused && start.remote > started.logouts.remote,
    ).length
    if (current.logouts.remote - started.logouts.remote > refused) return true
    if (current.logouts.ended !== started.logouts.ended) return true
    if (current.logouts.succeeded !== started.logouts.succeeded) return true
    if (current.logouts.unknown !== started.logouts.unknown) return true
    if (current.logouts.running > 0) return undefined
    return false
  }

  export declare namespace restored {
    type Options = {
      /** The instance's context now. */
      current: session.Context
      /** The instance's context when the restore started. */
      started: session.Context
      /**
       * The other tabs' logouts whose messages named an ID: whether their refusal counted, and the
       * count of other tabs' logouts once each started.
       */
      starts: machines.covered.Options['starts']
    }

    type ReturnType = boolean | undefined
  }

  /**
   * Returns whether another tab's logout can have revoked the session that the instance obtained,
   * so the instance's sign-out sends no revocation, which would count as a reuse. A logout whose
   * messages name its ID counts from its start until its tab reports that it revoked no token. A
   * tab that closes during its logout reports nothing, so its logout counts. Only the refusal of a
   * logout that started since counts, so a refusal of an earlier one cancels no later logout. A tab
   * of an earlier version names no ID and reports no refusal, so its logout counts only at its end.
   *
   * | Since the instance obtained the session                | Result  |
   * | ------------------------------------------------------ | ------- |
   * | No other tab's logout started or ended                 | `false` |
   * | Each logout that started revoked no token              | `false` |
   * | A logout with an ID started that reported no refusal   | `true`  |
   * | Only a logout without an ID started                    | `false` |
   * | A logout ended, also one that started before           | `true`  |
   */
  export function covered(
    options: machines.covered.Options,
  ): machines.covered.ReturnType {
    const { current, obtained, starts } = options
    if (current.ended !== obtained.ended) return true
    return starts.some(
      (start) => start.remote > obtained.remote && !start.refused,
    )
  }

  export declare namespace covered {
    type Options = {
      /** The counts of other tabs' logouts now. */
      current: Pick<session.Context['logouts'], 'ended'>
      /** The counts of other tabs' logouts when the instance's session last changed. */
      obtained: Pick<session.Context['logouts'], 'ended' | 'remote'>
      /**
       * The other tabs' logouts whose messages named an ID: whether their refusal counted, and the
       * count of other tabs' logouts once each started.
       */
      starts: readonly { refused: boolean; remote: number }[]
    }

    type ReturnType = boolean
  }

  /**
   * Returns how the instance adopts the sign-in of another context that a sign-out here deferred, or
   * `undefined` while none waits or a sign-out runs. A session without tokens, such as the `local`
   * plugin's, never waits for a logout, which revokes none of it.
   *
   * | Since the sign-in                                         | `revoked` | `settled` |
   * | --------------------------------------------------------- | --------- | --------- |
   * | No logout started or ended                                | `false`   | `true`    |
   * | Tempo ID refused each logout                              | `false`   | `true`    |
   * | A logout here or of another tab can have ended it         | `true`    | `true`    |
   * | Another tab's logout, whose refusal can still come, started | `true`  | `false`   |
   */
  export function deferredSignIn(
    snapshot: machines.session.Snapshot,
    options: machines.deferredSignIn.Options,
  ): machines.deferredSignIn.ReturnType {
    const { context } = snapshot
    const { arrival, logouts, signingOut } = context
    if (!arrival || signingOut) return undefined
    const { starts } = options
    const revoked =
      machines.restored({
        current: context,
        started: { ...context, logouts: arrival },
        starts,
      }) !== false
    // An outcome of this instance's logout, or the end of another tab's, is final.
    const final =
      logouts.ended !== arrival.ended ||
      logouts.succeeded !== arrival.succeeded ||
      logouts.unknown !== arrival.unknown
    const awaited = machines.covered({
      current: logouts,
      obtained: arrival,
      starts,
    })
    return { revoked, settled: final || !awaited }
  }

  export declare namespace deferredSignIn {
    type Options = {
      /**
       * The other tabs' logouts whose messages named an ID: whether their refusal counted, and the
       * count of other tabs' logouts once each started.
       */
      starts: machines.covered.Options['starts']
    }

    type ReturnType =
      | {
          /** Whether a logout can have revoked the tokens of the sign-in's session. */
          revoked: boolean
          /** Whether no later message changes `revoked`, so the sign-in waits no more. */
          settled: boolean
        }
      | undefined
  }

  /**
   * Returns whether another tab's message about its logout counts. A sign-out with `everywhere`
   * names its logout's ID in each message, and can name it in two starts, when it empties the store
   * again. Each logout counts once, and its refusal once, only after its start. A refusal of a start
   * that never arrived, such as after a failed save, then cancels no other logout.
   *
   * | Message                                                    | Result  |
   * | ---------------------------------------------------------- | ------- |
   * | A start without an ID                                      | `true`  |
   * | A start of a logout that did not count                     | `true`  |
   * | A start of a logout that counted                           | `false` |
   * | A refusal of a logout that counted                         | `true`  |
   * | A refusal that counted already                             | `false` |
   * | A refusal of a logout that did not count, or without an ID | `false` |
   */
  export function tallies(
    options: machines.tallies.Options,
  ): machines.tallies.ReturnType {
    const { id, refused, seen } = options
    if (refused) return id !== undefined && seen === false
    return id === undefined || seen === undefined
  }

  export declare namespace tallies {
    type Options = {
      /** The ID of the logout that the message names. */
      id: string | undefined
      /** Whether the message reports the logout's refusal. */
      refused: boolean
      /**
       * Whether the logout's refusal counted, `false` when only its start counted, or `undefined`
       * when neither did.
       */
      seen: boolean | undefined
    }

    type ReturnType = boolean
  }

  /**
   * Returns whether a sign-out ends the Tempo ID session. Only a sign-out with `everywhere` does,
   * and none after a later sign-in in this instance, or with another user's sign-in in the store.
   * Those sign-ins hold the Tempo ID session.
   */
  export function logout(
    options: machines.logout.Options,
  ): machines.logout.ReturnType {
    const { everywhere, kept, signIns, started } = options
    if (!everywhere) return false
    if (signIns !== started) return false
    return !kept
  }

  export declare namespace logout {
    type Options = {
      /** Whether the sign-out asked to end the Tempo ID session. */
      everywhere: boolean
      /** Whether the store holds another user's later sign-in, as `ending` returns. */
      kept: boolean
      /** The number of sign-ins in this instance now. */
      signIns: number
      /** The number of sign-ins in this instance when the sign-out emptied the session. */
      started: number
    }

    type ReturnType = boolean
  }

  /**
   * Returns whether a sign-out or a refusal marked `signedIn` emptied the session since a change
   * started. An update that sent a refresh token then revokes its own new session, and the sign-out
   * or the refusal skips the token that the update rotated.
   */
  export function ended(
    options: machines.ended.Options,
  ): machines.ended.ReturnType {
    const { current, started } = options
    if (current.refusals !== started.refusals) return true
    return current.signOuts !== started.signOuts
  }

  export declare namespace ended {
    type Options = {
      /** The instance's context now. */
      current: session.Context
      /** The instance's context when the change started. */
      started: session.Context
    }

    type ReturnType = boolean
  }

  /**
   * Returns whether another context can hold the new refresh token of a refresh that ends, so the
   * refresh never revokes it. A second revocation of a token counts as a reuse.
   *
   * | Case                                                          | Result |
   * | ------------------------------------------------------------- | ------ |
   * | The read of the rotations failed, outside a browser           | true   |
   * | The revoked digests hold the new token                        | true   |
   * | A rotation names the new token as its successor or its source | true   |
   * | Otherwise                                                     | false  |
   */
  export function shares(
    options: machines.shares.Options,
  ): machines.shares.ReturnType {
    const { digest, digests, entries, received, spansContexts } = options
    if (!entries) return !spansContexts
    if (digests.includes(digest)) return true
    return entries.some(
      (entry) => entry.to === received || entry.from === digest,
    )
  }

  export declare namespace shares {
    type Options = {
      /** The SHA-256 digest of the new refresh token. */
      digest: string
      /** The digests of the refresh tokens that a context revoked. */
      digests: readonly string[]
      /** The store's rotations, or `undefined` after a failed read. */
      entries: readonly Rotation[] | undefined
      /** The new refresh token. */
      received: string
      /**
       * Whether Web Locks span every context on the store, as in a browser, where the refresh holds
       * them, so no other context received the new token.
       */
      spansContexts: boolean
    }

    type ReturnType = boolean
  }

  /**
   * Returns how the refresh token of an expired session that an update commit emptied is handled,
   * without counting as a reuse of a token that another context holds, rotated, or already revoked,
   * and without dropping a queued token after a transient store read failure.
   *
   * | Case                                                                                   | Result   |
   * | -------------------------------------------------------------------------------------- | -------- |
   * | The revoked digests hold the token                                                     | `drop`   |
   * | Queued in the store, and the unanswered entry is unreadable                            | `keep`   |
   * | Queued in the store, and the unanswered entry no longer holds the token                | `drop`   |
   * | Queued in deferred or retained, no longer held, and the unanswered entry is unreadable | `keep`   |
   * | Queued in deferred or retained, no longer held, and absent from the unanswered entry   | `drop`   |
   * | Rotated update, and the store holds the token                                          | `drop`   |
   * | Rotated update, rotations are unreadable, and Web Locks do not span contexts           | `keep`   |
   * | Rotated update, and `shares` marks the token shared                                    | `drop`   |
   * | Rotated update, rotations lack history, and Web Locks do not span contexts             | `drop`   |
   * | Unrotated update, and this instance rotated the token                                  | `drop`   |
   * | Unrotated update, and the store holds another refresh token                            | `drop`   |
   * | Unrotated update, and rotations are unreadable                                         | `keep`   |
   * | Unrotated update, and rotations lack history or rotated the token                      | `drop`   |
   * | Otherwise                                                                              | `revoke` |
   */
  export function revokesExpired(
    options: machines.revokesExpired.Options,
  ): machines.revokesExpired.ReturnType {
    const {
      digest,
      digests,
      entries,
      queued,
      received,
      retained,
      rotated,
      rotatedLocally,
      since,
      spansContexts,
      stored,
      unanswered,
    } = options
    if (digests.includes(digest)) return 'drop'
    if (queued === 'store') {
      if (!unanswered) return 'keep'
      if (!unanswered.includes(received)) return 'drop'
    }
    if ((queued === 'deferred' || queued === 'retained') && !retained) {
      if (!unanswered) return 'keep'
      if (!unanswered.includes(received)) return 'drop'
    }
    if (rotated) {
      if (stored === received) return 'drop'
      if (!entries && !spansContexts) return 'keep'
      if (shares({ digest, digests, entries, received, spansContexts }))
        return 'drop'
      if (!spansContexts && entries && lacks({ entries, since })) return 'drop'
      return 'revoke'
    }
    if (rotatedLocally) return 'drop'
    if (stored && stored !== received) return 'drop'
    if (!entries) return 'keep'
    if (
      lacks({ entries, since }) ||
      entries.some((entry) => entry.from === digest)
    )
      return 'drop'
    return 'revoke'
  }

  export declare namespace revokesExpired {
    type Options = {
      /** The SHA-256 digest of the refresh token. */
      digest: string
      /** The digests of the refresh tokens that a context revoked. */
      digests: readonly string[]
      /** The store's rotations, or `undefined` after a failed read. */
      entries: readonly Rotation[] | undefined
      /** Where `commit` queued the token before revoking it, if anywhere. */
      queued?: 'deferred' | 'retained' | 'store' | undefined
      /** The refresh token of the expired update session. */
      received: string
      /** Whether this instance still holds `received` in its deferred or retained tokens. */
      retained?: boolean | undefined
      /** Whether the update rotated an earlier refresh token into `received`. */
      rotated: boolean
      /** Whether this instance already rotated `received`. */
      rotatedLocally: boolean
      /** Epoch time, in milliseconds, when this instance obtained its session. */
      since: number
      /**
       * Whether Web Locks span every context on the store, as in a browser, where the update holds
       * them, so no other context received `received`.
       */
      spansContexts: boolean
      /** The refresh token that the store holds, or `undefined` when empty. */
      stored: string | undefined
      /** The store's unanswered refresh tokens, or `undefined` after a failed read. */
      unanswered?: readonly string[] | undefined
    }

    type ReturnType = 'drop' | 'keep' | 'revoke'
  }

  /**
   * Returns how the end of a refusal marked `signedIn` treats the store under the lock: whether it
   * empties the store, and the session whose refresh token it revokes.
   *
   * | Case                                                    | `empty` | `session`          |
   * | ------------------------------------------------------- | ------- | ------------------ |
   * | A sign-in followed the refusal, here or adopted         | false   | the ended session  |
   * | The store holds another user's session                  | false   | the ended session  |
   * | Otherwise                                               | true    | the stored session, or the ended one |
   *
   * The stored session of the same user can be another tab's successor of the ended session, which
   * ends in its place, so no rotated token is revoked.
   */
  export function refusal(
    options: machines.refusal.Options,
  ): machines.refusal.ReturnType {
    const { current, ended, refused, stored } = options
    if (current.signIns !== refused.signIns)
      return { empty: false, session: ended }
    if (stored && Session.subject(stored) !== Session.subject(ended))
      return { empty: false, session: ended }
    return { empty: true, session: stored ?? ended }
  }

  export declare namespace refusal {
    type Options = {
      /** The instance's context now, under the lock. */
      current: session.Context
      /** The session that the refusal emptied. */
      ended: Session.Any
      /** The instance's context right after the refusal. */
      refused: session.Context
      /** The session that the store holds now, under the lock. */
      stored: Session.Any | undefined
    }

    type ReturnType = {
      /** Whether the store empties. */
      empty: boolean
      /** The session whose refresh token the end revokes. */
      session: Session.Any
    }
  }

  /**
   * Returns whether a refusal marked `signedIn` in this instance emptied the session since a change
   * started. Another tab's change never counts, since this instance adopts it without a refusal.
   */
  export function refused(
    options: machines.refused.Options,
  ): machines.refused.ReturnType {
    const { current, started } = options
    return current.refusals !== started.refusals
  }

  export declare namespace refused {
    type Options = {
      /** The instance's context now. */
      current: session.Context
      /** The instance's context when the change started. */
      started: session.Context
    }

    type ReturnType = boolean
  }

  /**
   * Returns whether the stored session is newer than the instance's: another tab's sign-out, another
   * user's session, or the same user's session with later tokens, such as a refresh's, or another
   * tab's sign-in that received its tokens later.
   */
  export function newer(
    stored: Session.Any | undefined,
    current: Session.Any | undefined,
  ) {
    if (!stored || !current) return stored !== current
    if (Session.subject(stored) !== Session.subject(current)) return true
    return later(stored, { other: current })
  }

  /**
   * Returns whether `latest`, the stored session that an authorization reads before its commit,
   * supersedes the authorization's `session`. A sign-in of another user does. So does a sign-in
   * that names its organization, which completed during a renewal of `renewed` that kept the
   * expired session's organization, so the switch stays. A refresh of the held session, or a call
   * that renews no session, never counts as such a switch.
   */
  export function supersedes(
    options: machines.supersedes.Options,
  ): machines.supersedes.ReturnType {
    const { held, implicit, latest, renewed, session } = options
    if (!latest || latest === held) return false
    if (Session.subject(latest) !== Session.subject(session)) return true
    if (!renewed || !implicit) return false
    if (latest.accessToken === renewed.accessToken) return false
    return latest.user?.organization?.id !== session.user?.organization?.id
  }

  export declare namespace supersedes {
    type Options = {
      /** The session that the instance held when the authorization started. */
      held: Session.Any | undefined
      /** Whether the authorization names no `organization`, so a renewal keeps the organization. */
      implicit: boolean
      /** The stored session, read again before the commit. */
      latest: Session.Any | undefined
      /** The expired session that the authorization renews. Absent for no renewal. */
      renewed: Session.Any | undefined
      /** The authorization's session. */
      session: Session.Any
    }

    type ReturnType = boolean
  }

  /**
   * Returns the organization that an authorization names. A call's `organization` comes first, and
   * `null` names none. Without it, a renewal of the expired session `renewed` keeps that session's
   * organization, unless the call names another account. Any other call names none.
   */
  export function organization(
    options: machines.organization.Options,
  ): machines.organization.ReturnType {
    const { account, organization, renewed } = options
    if (organization !== undefined) return organization ?? undefined
    if (!renewed) return undefined
    // Only a renewal of the expired session's account keeps its organization, whatever the
    // instance's `accessKey`, which decides only whether the renewal derives an access key.
    const kept =
      account === undefined ||
      [
        renewed.accessKey?.account,
        renewed.account?.address,
        renewed.address,
      ].some(
        (address) => address !== undefined && Address.isEqual(account, address),
      )
    return kept ? renewed.user?.organization?.id : undefined
  }

  export declare namespace organization {
    type Options = {
      /** The account that the call names. Absent for any account. */
      account: `0x${string}` | undefined
      /** The call's `organization`. `null` names none, and absent defers to the renewal. */
      organization: string | null | undefined
      /** The expired session that the authorization renews. Absent for no renewal. */
      renewed: Session.Any | undefined
    }

    type ReturnType = string | undefined
  }

  /**
   * Returns the session of another context that a sign-in's save replaces in the store, such as a
   * second run of a CLI's login, which the sign-in then revokes. Returns `undefined` for no stored
   * session, for the session that the instance holds, and for an earlier copy of it, which
   * `newer` rejects.
   */
  export function overwrites(
    options: machines.overwrites.Options,
  ): machines.overwrites.ReturnType {
    const { held, stored } = options
    if (!stored?.refreshToken) return undefined
    if (!newer(stored, held)) return undefined
    return stored
  }

  export declare namespace overwrites {
    type Options = {
      /** The session that the instance holds before the sign-in. */
      held: Session.Any | undefined
      /** The session that the store holds before the sign-in's save. */
      stored: Session.Any | undefined
    }

    type ReturnType = Session.Any | undefined
  }

  /**
   * Returns whether a sign-in of `kept` yields to `overwritten`, the session of another context's
   * sign-in that its save replaced in the store. That context adopts `kept` only as `newer` decides,
   * so only a session of the same user whose tokens expire later, or that the other context received
   * later, takes the place of `kept`. A session whose access token another DPoP key binds
   * never takes the place of `kept`.
   */
  export function yields(
    options: machines.yields.Options,
  ): machines.yields.ReturnType {
    const { kept, overwritten } = options
    // A local or guest session holds no tokens, so neither yields to the other.
    if (!Session.tempoId(kept) || !Session.tempoId(overwritten)) return false
    // A DPoP key binds each access token, and the instance holds only the key that bound `kept`, so
    // a session that another key binds is of no use to it.
    if (Api.jkt(kept.accessToken) !== Api.jkt(overwritten.accessToken))
      return false
    // Another context that loaded `kept` adopts `overwritten` only if it is newer, so an equal
    // order keeps `kept`, whose token that context can still hold.
    if (Session.subject(kept) !== Session.subject(overwritten)) return false
    // A call in progress, such as a retry after a limit, checked the account of `kept`, so the yield
    // never switches the instance to another Tempo Account of the user.
    if (kept.address?.toLowerCase() !== overwritten.address?.toLowerCase())
      return false
    return later(overwritten, { other: kept })
  }

  /**
   * Returns how a sign-in's yield to an overwritten session of another context ends, from the state
   * that the runner reads under the lock.
   *
   * | Result     | Condition                                                                 |
   * | ---------- | ------------------------------------------------------------------------- |
   * | `declined` | The store or the instance no longer holds `kept`, such as after a sign-out |
   * | `rotated`  | A context rotated or revoked the overwritten token, or rotations are unknown |
   * | `kept`     | A context rotated or revoked `kept`, or the overwritten session refreshes the replaced one |
   * | `yield`    | Otherwise                                                                 |
   */
  export function handoff(
    options: machines.handoff.Options,
  ): machines.handoff.ReturnType {
    const { held, kept, lacks, overwritten, refreshed, stored } = options
    if (!stored || !held) return 'declined'
    if (
      overwritten.ended ||
      lacks ||
      overwritten.successor !== overwritten.token
    )
      return 'rotated'
    if (kept.ended || kept.successor !== kept.token || refreshed) return 'kept'
    return 'yield'
  }

  export declare namespace handoff {
    type Token = {
      /** Whether a context rotated or revoked the token, as this instance or the store records. */
      ended: boolean
      /** The token that the rotations name in its place, or the token itself without a rotation. */
      successor: string | undefined
      /** The refresh token. */
      token: string
    }

    type Options = {
      /** Whether the instance holds `kept`. */
      held: boolean
      /** The refresh token of the sign-in's session. */
      kept: Token
      /** Whether the rotations since the sign-in's read of the store can be missing. */
      lacks: boolean
      /** The refresh token of the overwritten session. */
      overwritten: Token
      /** Whether the overwritten session is a refresh of the session that the sign-in replaced. */
      refreshed: boolean
      /** Whether the store holds `kept`. */
      stored: boolean
    }

    type ReturnType = 'declined' | 'kept' | 'rotated' | 'yield'
  }

  /**
   * Returns whether a sign-in that yielded to `overwritten` revokes the refresh token of `kept`, only
   * where `overwritten` is later by both orders. A context of an earlier release adopts by
   * `expiresAt` alone, and this release by either order. Otherwise `kept` stays live, since a
   * context can still hold it, and a revocation of it counts as a reuse at its next refresh.
   */
  export function revokesKept(
    options: machines.revokesKept.Options,
  ): machines.revokesKept.ReturnType {
    const { kept, overwritten } = options
    return laterByBoth(overwritten, { other: kept })
  }

  export declare namespace revokesKept {
    type Options = {
      /** The session that the sign-in saved, and then replaced with `overwritten`. */
      kept: Session.Any
      /** The session of another context that the sign-in yielded to. */
      overwritten: Session.Any
    }

    type ReturnType = boolean
  }

  export declare namespace yields {
    type Options = {
      /** The session that the sign-in saved. */
      kept: Session.Any
      /** The session of another context that the sign-in's save replaced. */
      overwritten: Session.Any
    }

    type ReturnType = boolean
  }

  /**
   * Returns whether another context's message of a sign-in or a sign-out, which arrives while a
   * sign-out runs here, ends the follow of the sign-ins that started during that sign-out, as
   * {@link overtaken} describes. Another tab's message on a store of each tab's own with a
   * `connect`, such as `Store.memory`, changes this tab's session only when it ends the Tempo ID
   * session, so only such a message of it does. An update of another context's session, such as a
   * refresh, signs no one in or out, so its message does not.
   */
  export function interrupts(
    options: machines.interrupts.Options,
  ): machines.interrupts.ReturnType {
    const { connected, connects, everywhere, local, logout, update } = options
    if (everywhere || logout) return true
    if (update) return false
    return local !== true || connects !== true || connected === true
  }

  export declare namespace interrupts {
    type Options = {
      /** Whether the message came through the store's `connect`, from an instance on the same store. */
      connected: boolean | undefined
      /**
       * Whether the store's `connect` carries the messages of the other instances on the store, so a
       * message that came without it came from another store.
       */
      connects: boolean | undefined
      /** Whether the other context's sign-out ends the Tempo ID session too. */
      everywhere: boolean | undefined
      /** Whether the store holds only this tab's values, as `Store.memory` does. */
      local: boolean | undefined
      /** Whether the message reports the end of the other context's logout. */
      logout: boolean | undefined
      /** Whether an update of the other context's session saved it, such as a refresh. */
      update?: boolean | undefined
    }

    type ReturnType = boolean
  }

  /**
   * Returns whether a change that overtakes another one completed since that one started:
   *
   * - An update, such as a refresh, yields to any change.
   * - A restore yields to a sign-in. It reads the Tempo ID session that a sign-out ends, so it also
   *   yields when a sign-out ran as it started, or runs now.
   * - Every change yields to a sign-out, with two exceptions, which the sign-in follows. A sign-in
   *   follows the end of another tab's logout that started before it. A change with
   *   `followsSignOut` follows the runs without a logout here that ran as it started, until a
   *   sign-out joins them or starts here, or a message of another context arrives while they run.
   */
  export function overtaken(
    options: machines.overtaken.Options,
  ): machines.overtaken.ReturnType {
    const { current, excused, followsSignOut, restore, started, update } =
      options
    if (update) return current.version !== started.version
    if (restore && current.signIns !== started.signIns) return true
    if (restore && current.signingOut) return true
    if (restore && started.signingOut) return true
    if (restore) return current.signOuts !== started.signOuts
    // A sign-out without a logout keeps the Tempo ID session, so a sign-in that starts while it runs,
    // such as a switch of accounts in one click handler, follows it. A logout can end the Tempo ID
    // session that the sign-in sets, so a sign-in that starts during one still yields to it. The runs
    // empty the session in the order that they started, once each, so the first emptying runs since
    // the start are those that ran then. A join counts in `signOuts` only, so it is never followed.
    // A later run, or another context's message that those runs skip, ends the follow, so the change
    // yields to them as without it.
    const followed =
      followsSignOut &&
      started.logouts.running === 0 &&
      current.interrupts === started.interrupts
        ? Math.min(
            current.cleared - started.cleared,
            started.signingOut?.pending ?? 0,
          )
        : 0
    return current.signOuts - started.signOuts > excused + followed
  }

  export declare namespace overtaken {
    type Options = {
      /** The instance's context now. */
      current: session.Context
      /**
       * The number of sign-outs since the change started that ended another tab's logout, which
       * started before the change. A sign-in follows such a logout, so those overtake no sign-in.
       */
      excused: number
      /** Whether the change follows this instance's sign-outs, as {@link ChangeOptions} describes. */
      followsSignOut?: boolean | undefined
      /** Whether the change restores the browser's Tempo ID session, as {@link ChangeOptions} describes. */
      restore?: boolean | undefined
      /** The instance's context when the change started. */
      started: session.Context
      /** Whether the change updates the current session's tokens, as {@link ChangeOptions} describes. */
      update?: boolean | undefined
    }

    type ReturnType = boolean
  }

  /**
   * Returns whether a commit clears the signed-out mark. A sign-out that started after the change,
   * and that has not emptied the session yet, keeps its mark. One that emptied it overtook the change.
   */
  export function clears(
    options: machines.clears.Options,
  ): machines.clears.ReturnType {
    const { current, started } = options
    if (!current.signingOut) return true
    if (!started.signingOut) return false
    return current.signingOut.runs <= started.signingOut.runs
  }

  export declare namespace clears {
    type Options = {
      /** The instance's context now. */
      current: session.Context
      /** The instance's context when the change started. */
      started: session.Context
    }

    type ReturnType = boolean
  }

  /**
   * Returns the stored session as the instance holds it. A save of the same user's access keys on
   * the same chains, such as another context's refresh, keeps the instance's layout of `accessKey`
   * and `accessKeys`, and its account, with the stored tokens and access key entries, while that
   * layout holds the access key of `chainId`. An `accessKey` that the store authorizes for another
   * account drops the account. A save that holds the instance's layout already, or a session
   * without access keys, replaces the session as it is. Any other session selects its access key on
   * `chainId`, once the stored chain selection loaded.
   */
  export function arranged(
    options: machines.arranged.Options,
  ): machines.arranged.ReturnType {
    const { chainId, current, stored } = options
    // A guest session holds no access keys to arrange.
    if (stored && Session.guest(stored)) return stored

    // One public key can act on several chains, so the chain and the key ID identify an entry.
    const id = (entry: NonNullable<Session.Any['accessKey']>) =>
      `${Number(entry.chainId)}:${entry.keyAuthorization.keyId.toLowerCase()}`
    const ids = (session: Session.Any) =>
      [session.accessKey, ...(session.accessKeys ?? [])]
        .flatMap((entry) => (entry ? [id(entry)] : []))
        .sort()
        .join()
    const relaid =
      !!stored &&
      !!current &&
      Session.subject(stored) === Session.subject(current) &&
      ids(current) !== '' &&
      ids(stored) === ids(current) &&
      (stored.accessKey && id(stored.accessKey)) !==
        (current.accessKey && id(current.accessKey)) &&
      (chainId === undefined || selected(current, { chainId }) === current)
    if (!relaid) {
      if (chainId === undefined) return stored
      return selected(stored, { chainId })
    }

    // The stored entries hold the latest authorizations, such as a sign-in's with the same public
    // key, so they replace the instance's entries in the instance's layout.
    const entries = new Map(
      [stored.accessKey, ...(stored.accessKeys ?? [])].flatMap((entry) =>
        entry ? [[id(entry), entry]] : [],
      ),
    )
    const latest = (entry: NonNullable<Session.Any['accessKey']>) =>
      entries.get(id(entry)) ?? entry
    const {
      accessKey: _accessKey,
      accessKeys: _accessKeys,
      account: _account,
      ...tokens
    } = stored
    const { accessKey, accessKeys } = current
    // The account belongs to `accessKey`, or without one to the instance's chain, where no entry
    // sits. A stored authorization of `accessKey` for another account drops it, and the first
    // signature reads the account again.
    const account =
      !accessKey ||
      latest(accessKey).account.toLowerCase() ===
        accessKey.account.toLowerCase()
        ? current.account
        : undefined
    return {
      ...tokens,
      ...(account ? { account } : {}),
      ...(accessKey ? { accessKey: latest(accessKey) } : {}),
      ...(accessKeys ? { accessKeys: accessKeys.map(latest) } : {}),
    }
  }

  export declare namespace arranged {
    type Options = {
      /** The instance's chain, or `undefined` before the stored selection loads. */
      chainId: number | undefined
      /** The session that the instance holds. */
      current: Session.Any | undefined
      /** The session that the store holds. */
      stored: Session.Any | undefined
    }

    type ReturnType = Session.Any | undefined
  }

  /**
   * Returns the session whose refresh token a change's commit revokes: the session that the
   * instance holds, which the result replaces. A sign-in replaces it, and so does a restore, such as
   * an `authorize` of a new access key. An update of the same session's tokens, an empty result, and
   * a result with the same refresh token revoke none.
   */
  export function revokesReplaced(
    options: machines.revokesReplaced.Options,
  ): machines.revokesReplaced.ReturnType {
    const { held, session, update } = options
    if (!session || update || !held?.refreshToken) return undefined
    if (held.refreshToken === session.refreshToken) return undefined
    return held
  }

  export declare namespace revokesReplaced {
    type Options = {
      /** The session that the instance holds when the change commits. */
      held: Session.Any | undefined
      /** The session of the change's result. Absent for an empty result. */
      session: Session.Any | undefined
      /** Whether the change updates the tokens of the session that the instance holds. */
      update: boolean
    }

    type ReturnType = Session.Any | undefined
  }

  /**
   * Returns whether the stored session replaces the instance's, as {@link newer} decides. After a
   * failed write, the store can hold this instance's earlier copy, such as the session that a
   * sign-out failed to empty, so only the same user's later tokens replace it.
   */
  export function replaces(
    options: machines.replaces.Options,
  ): machines.replaces.ReturnType {
    const { current, failed, stored } = options
    if (!failed) return machines.newer(stored, current)
    if (!stored || !current) return false
    if (Session.subject(stored) !== Session.subject(current)) return false
    return later(stored, { other: current })
  }

  export declare namespace replaces {
    type Options = {
      /** The instance's session. */
      current: Session.Any | undefined
      /** Whether the last write to the store failed. */
      failed: boolean
      /** The session that the store holds. */
      stored: Session.Any | undefined
    }

    type ReturnType = boolean
  }

  /**
   * Returns whether an empty result of a change, such as an `authorize` that found no Tempo ID
   * session, or a refusal that marks the user signed in, empties the session and writes the store.
   * An instance that holds no session changes nothing, so it writes nothing, since a write would
   * erase another context's later save, such as another tab's sign-in. After a failed write, the
   * store can hold this instance's earlier copy, such as the session that a sign-out failed to
   * empty, so the write runs.
   */
  export function empties(
    options: machines.empties.Options,
  ): machines.empties.ReturnType {
    const { current, failed } = options
    return failed || current !== undefined
  }

  export declare namespace empties {
    type Options = {
      /** The instance's session. */
      current: Session.Any | undefined
      /** Whether the last write to the store failed. */
      failed: boolean
    }

    type ReturnType = boolean
  }

  /**
   * Returns the instance's session whose access key expired when the store holds no session, such
   * as after another tab emptied it to renew it. An authorization in progress renews it, so the
   * status shows it. Returns `undefined` otherwise.
   */
  export function renews(
    options: machines.renews.Options,
  ): machines.renews.ReturnType {
    const { current, expired, stored } = options
    if (stored || !current || !expired) return undefined
    return current
  }

  export declare namespace renews {
    type Options = {
      /** The instance's session. */
      current: Session.Any | undefined
      /** Whether the access key of `current` expired, which the runner reads from the clock. */
      expired: boolean
      /** The session that the store holds. */
      stored: Session.Any | undefined
    }

    type ReturnType = Session.Any | undefined
  }

  /**
   * Returns whether a subscription's microtask loads the saved session: the session has not loaded
   * yet, and no `session.get` or `authorize` call is in progress.
   */
  export function hydrates(snapshot: machines.session.Snapshot): boolean {
    return !snapshot.context.loaded && snapshot.context.reads === 0
  }

  /**
   * Returns whether a nested refresh would deadlock with an exclusive lock run whose commit is
   * awaiting `onSignIn` hooks.
   */
  export function refreshBlocked(snapshot: machines.session.Snapshot): boolean {
    return snapshot.context.exclusives > 0 && snapshot.context.signInHooks > 0
  }

  /**
   * Returns the grant after adoption. For records without an identifier, only an account switch
   * proves a new grant. Any other such record keeps the version and the source in a new object,
   * since it can still be a sign-in, so {@link updated} reports no kept grant.
   */
  export function storedGrant(
    context: Pick<session.Context, 'grant' | 'version'>,
    id: string | undefined,
    switched: boolean,
  ): session.Context['grant'] {
    const current = context.grant
    if (id !== undefined && id === current.id) return current
    if (switched || id !== undefined)
      return { id, source: 'adopted', version: context.version + 1 }
    return { ...current, id }
  }

  /** Returns whether this instance committed the held grant rather than adopting another instance's permissions. */
  export function localGrant(snapshot: session.Snapshot) {
    return snapshot.context.grant.source === 'local'
  }

  /** Returns the source of a new grant since `started`, or nothing after a token update alone. */
  export function granted(
    snapshot: session.Snapshot,
    started: session.Snapshot,
  ) {
    const grant = snapshot.context.grant
    return grant.version > started.context.version ? grant.source : undefined
  }

  /**
   * Returns whether the last change kept `grant`, the grant before it, such as a token refresh, also
   * one that another tab saved. A sign-in, a sign-out, and the restore of an earlier grant return
   * `false`. So does a session that another context saved without a grant identifier, since it can
   * be a sign-in of the same account.
   */
  export function updated(
    snapshot: session.Snapshot,
    grant: session.Context['grant'] | undefined,
  ) {
    const { grant: held, session } = snapshot.context
    return session !== undefined && held === grant
  }

  /**
   * Returns the number of sign-ins that set the instance's session. A count that grew during a
   * sign-in shows that the sign-in set its session, also after a sign-out ended it.
   */
  export function signIns(snapshot: machines.session.Snapshot): number {
    return snapshot.context.signIns
  }

  /**
   * Returns whether the last change of the session came from another context, such as another tab's
   * sign-in, rather than from the instance itself.
   */
  export function adopted(snapshot: machines.session.Snapshot): boolean {
    return snapshot.context.adopted
  }

  /**
   * Returns whether the instance holds a session whose access keys expired while it held it, which
   * the status shows as signed out until a read empties it.
   */
  export function expired(snapshot: machines.session.Snapshot): boolean {
    return (
      snapshot.context.session !== undefined &&
      snapshot.context.session === snapshot.context.expired
    )
  }

  /**
   * Returns whether the instance holds the saved session that a status subscription's load found
   * expired. A read empties it, and an authorization renews it.
   */
  export function lapsed(snapshot: machines.session.Snapshot): boolean {
    return (
      snapshot.context.session !== undefined &&
      snapshot.context.session === snapshot.context.lapsed
    )
  }

  /**
   * Returns the session that `session.subscribe` listeners receive. A saved session whose access
   * key expired is no sign-in, so they receive neither it before the first load nor the one that a
   * status subscription's load found expired. A session whose access key expired after the
   * instance held it stays, so a read that empties it notifies the sign-out.
   */
  export function visible(
    context: machines.session.Context,
    options: visible.Options,
  ): Session.Any | undefined {
    const { lapsed, loaded, session } = context
    if (!session || session === lapsed) return undefined
    if (!loaded && options.expired) return undefined
    return session
  }

  export declare namespace visible {
    type Options = {
      /**
       * Whether the access key of the context's session expired, which the caller reads from the
       * clock, since the machine's readers read no clock.
       */
      expired: boolean
    }
  }

  /**
   * Returns the status of `snapshot`, and the session to show: the expired session while
   * `reauthorizing`, the session while `signedIn`, and none otherwise.
   */
  export function status(
    snapshot: machines.session.Snapshot,
  ): Session.Status<Session.Any> {
    const { context } = snapshot
    if (snapshot.matches('signedIn') && context.session)
      return { session: context.session, status: 'signedIn' }
    // Until `load` empties it, the held session that expired is the one that the authorization renews.
    const renewing = context.renewing ?? context.session
    if (snapshot.matches('reauthorizing') && renewing)
      return { session: renewing, status: 'reauthorizing' }
    if (snapshot.matches('signedOut'))
      return { session: undefined, status: 'signedOut' }
    return { session: undefined, status: 'pending' }
  }

  /**
   * Returns whether a load reads the store for the kept expired session no more: an authorization
   * in progress read it at the current version.
   */
  export function checked(context: machines.session.Context) {
    return context.authorizations > 0 && context.checked === context.version
  }

  /**
   * Returns the kept expired session after an event that sets the session: none beside a session,
   * else the event's, moved to the chain that the last switch selected, or the one kept already.
   */
  export function keeps(options: {
    context: machines.session.Context
    event: {
      renewing?: Session.Any | undefined
      session: Session.Any | undefined
    }
  }): Pick<machines.session.Context, 'moved' | 'renewing'> {
    const { context, event } = options
    if (event.session) return { moved: undefined, renewing: undefined }
    if (!event.renewing)
      return { moved: context.moved, renewing: context.renewing }
    return {
      moved: context.moved,
      renewing:
        context.moved === undefined
          ? event.renewing
          : toChain(event.renewing, { chainId: context.moved }),
    }
  }

  /**
   * Returns whether a read of the account saves it in the session: the session's access token
   * authenticated the read, the session holds no account, and the instance still selects the chain
   * of the read. A later session, such as a refresh's or another sign-in's, takes no account, since
   * its user can have selected another one. An access key names the account's chain and address.
   */
  export function keepsAccount(
    options: machines.keepsAccount.Options,
  ): machines.keepsAccount.ReturnType {
    const { accessToken, account, chainId, selected, session } = options
    if (!session || session.account) return false
    if (session.accessToken !== accessToken) return false
    if (selected !== chainId) return false
    if (!session.accessKey) return true
    if (Number(session.accessKey.chainId) !== chainId) return false
    return (
      session.accessKey.account.toLowerCase() === account.address.toLowerCase()
    )
  }

  export declare namespace keepsAccount {
    type Options = {
      /** The access token that authenticated the read. */
      accessToken: string
      /** The account that the read returned. */
      account: Pick<TempoAccount.TempoAccount, 'address'>
      /** The chain of the read. */
      chainId: number
      /** The chain that the instance selects now. */
      selected: number
      /** The session that the instance holds now. */
      session: Session.Any | undefined
    }

    type ReturnType = boolean
  }

  /**
   * Returns whether the session is set or no authorization runs, with no preflight in progress. An
   * authorization that a sign-out overtook sets no session, so no read waits for it.
   */
  export function authorized(snapshot: machines.session.Snapshot) {
    const { preflights, standing } = snapshot.context
    // An authorization's `before` can lead to an authorization that sets a session.
    if (preflights > 0) return false
    return snapshot.matches('signedIn') || standing.length === 0
  }

  /**
   * Returns whether a read of the session waits for no authorization: the session is set, such as
   * by one of several authorizations, or every authorization in progress waits for a callback inside
   * it, which can make the read, or none runs. An authorization that a sign-out overtook sets no
   * session, so a callback of a later one waits for it no more.
   */
  export function idle(snapshot: machines.session.Snapshot) {
    const {
      authorizations,
      delegations,
      preflights,
      standing,
      standingDelegations,
    } = snapshot.context
    if (machines.authorized(snapshot)) return true
    if (preflights > 0) return false
    return (
      authorizations <= delegations ||
      standing.length <= standingDelegations.length
    )
  }

  /**
   * Returns whether `snapshot` is `signedOut` during a sign-out of this instance, or after one
   * without `everywhere` in this instance or in another tab, so a call with `reauthorize`
   * authorizes nothing and holds no status. It reads no store, so the mark of another tab's logout
   * applies through {@link departing}.
   */
  export function declined(snapshot: machines.session.Snapshot) {
    const { marked, signingOut } = snapshot.context
    return snapshot.matches('signedOut') && (marked || signingOut !== undefined)
  }

  /**
   * Returns whether `snapshot` is `signedOut` since a sign-out whose logout another tab can still
   * run, so the store can hold the mark of that logout. A tab that closes during its logout reports
   * no end, so only the store's mark decides. A tab of an earlier version names no ID, so its logout
   * never counts.
   */
  export function departing(
    snapshot: machines.session.Snapshot,
    options: machines.departing.Options,
  ) {
    const { signedOut, version } = snapshot.context
    if (!snapshot.matches('signedOut') || signedOut !== version) return false
    return options.starts.some((start) => !start.ended && !start.refused)
  }

  export declare namespace departing {
    type Options = {
      /**
       * The other tabs' logouts whose start arrived with an ID: whether their end arrived, and
       * whether their refusal counted.
       */
      starts: readonly { ended: boolean; refused: boolean }[]
    }
  }

  /**
   * Returns whether `current` holds newer tokens of the user of `started`, which a refresh or a
   * sign-in obtained after `startedAt`, while the refresh waited for the lock, in this instance or
   * another context, and whose access token holds at `now`. The refresh then returns `current`, and
   * sends no request. `receivedAt` is when the context that saved `current` received it. Without it, `expiresAt`
   * less `lifetime` is no later than that time.
   */
  export function rotated(
    options: machines.rotated.Options,
  ): machines.rotated.ReturnType {
    const { current, lifetime, now, started, startedAt } = options
    // A local or guest session holds no tokens to refresh.
    if (!Session.tempoId(current)) return false
    // An instance that held no session when the call started, such as one that has not read the
    // store yet, decides by the time alone.
    if (started && !started.refreshToken) return false
    if (started && Session.subject(current) !== Session.subject(started))
      return false
    // An access token that expired while the call waited, such as in a suspended tab, refreshes.
    if (current.expiresAt <= now) return false
    // The lifetime of a token counts from its request, which starts before its response, so only
    // `receivedAt` names a response that arrived while the call waited for the lock.
    const received =
      current.receivedAt ??
      (lifetime === undefined ? undefined : current.expiresAt - lifetime)
    // Tokens that another context obtained before the call, which this instance has not read yet,
    // refresh, as does a token without a known receipt.
    if (received === undefined) return false
    // Tokens received in the millisecond the call started count as earlier: the call cannot tell them
    // from tokens that another context saved just before it, which refresh.
    if (received <= startedAt) return false
    return current.refreshToken !== started?.refreshToken
  }

  export declare namespace rotated {
    type Options = {
      /** The session that the refresh read under the lock. */
      current: Session.Any
      /** The lifetime of the access token of `current`, in milliseconds. Absent when unknown. */
      lifetime: number | undefined
      /** The time of the read under the lock, in milliseconds since the epoch. */
      now: number
      /** The instance's session when the refresh started. Absent for an instance without one, such as one that has not read the store yet. */
      started: Session.Any | undefined
      /** When the refresh started, in milliseconds since the epoch. */
      startedAt: number
    }

    type ReturnType = boolean
  }

  /**
   * Returns whether `current` holds tokens that replace an access token that an API refused, which
   * a refresh or a sign-in received after `requestedAt`, when the refused request read its token,
   * and whose access token holds at `now`. The refresh after the refusal then returns `current`,
   * and sends no request. Tokens received earlier, such as another context's tokens that a Tempo ID
   * session that ended elsewhere also ended, refresh. Without `receivedAt`, `expiresAt` less
   * `lifetime` is no later than that receipt. Tempo ID has not confirmed the grant of `current`
   * since the refusal, so a caller that the API refuses again refreshes once more.
   */
  export function replaced(
    options: machines.replaced.Options,
  ): machines.replaced.ReturnType {
    const { current, lifetime, now, refusedToken, requestedAt } = options
    // A local or guest session holds no tokens to refresh.
    if (!Session.tempoId(current)) return false
    if (current.accessToken === refusedToken) return false
    if (current.expiresAt <= now) return false
    const received =
      current.receivedAt ??
      (lifetime === undefined ? undefined : current.expiresAt - lifetime)
    if (received === undefined) return false
    // Tokens received in the millisecond the request read its token count as earlier: the call
    // cannot tell them from tokens that another context saved just before the read, which refresh.
    return received > requestedAt
  }

  export declare namespace replaced {
    type Options = {
      /** The session that the refresh read under the lock. */
      current: Session.Any
      /** The lifetime of the access token of `current`, in milliseconds. Absent when unknown. */
      lifetime: number | undefined
      /** The time of the read under the lock, in milliseconds since the epoch. */
      now: number
      /** The access token that the API refused. */
      refusedToken: string
      /** When the refused request read its access token, in milliseconds since the epoch. */
      requestedAt: number
    }

    type ReturnType = boolean
  }

  /**
   * Returns when the replay window of the pending rotation `entry` started, on this context's
   * clock, or `undefined` for an entry without a start, or whose window passed at `now`. Another
   * host on the store can run a clock behind this one, which ages the start that it recorded, so
   * such a start counts up to `replaySkew` later. A clock that runs ahead never sets a start after
   * `now`, since the record preceded the read.
   */
  export function replayStart(
    options: machines.replayStart.Options,
  ): machines.replayStart.ReturnType {
    const { entry, now, shared } = options
    if (
      !entry ||
      entry.to ||
      typeof entry.sentAt !== 'number' ||
      !Number.isFinite(entry.sentAt)
    )
      return undefined
    const start = Math.min(entry.sentAt + (shared ? 0 : replaySkew), now)
    return now - start <= replayWindow ? start : undefined
  }

  export declare namespace replayStart {
    type Options = {
      /** The rotation of the sent token that the store holds. Absent without one. */
      entry: Rotation | undefined
      /** A time after the read of `entry`, in milliseconds since the epoch. */
      now: number
      /**
       * Whether every context on the store reads this context's clock, as on one device or in one
       * process.
       */
      shared: boolean
    }

    type ReturnType = number | undefined
  }

  /**
   * Returns whether `stored` is the session of a user whose refusal end waits for the lock, so a
   * reload never sets it again. The end empties any stored session of that user, such as another
   * context's successor of the ended session.
   */
  export function refusing(
    options: machines.refusing.Options,
  ): machines.refusing.ReturnType {
    const { context, stored } = options
    if (!stored) return false
    return context.refusing.includes(Session.subject(stored))
  }

  export declare namespace refusing {
    type Options = {
      /** The instance's context. */
      context: session.Context
      /** The session that the store holds. */
      stored: Session.Any | undefined
    }

    type ReturnType = boolean
  }

  /**
   * Returns whether a reload that read another context's sign-out ends the instance's session, for
   * the plugins' `afterSignOut` hooks: it held a session, and keeps none, also none for a renewal.
   */
  export function endsOnReload(
    options: machines.endsOnReload.Options,
  ): machines.endsOnReload.ReturnType {
    const { current, renewing, session } = options
    return !!current && !session && !renewing
  }

  export declare namespace endsOnReload {
    type Options = {
      /** The instance's session before the reload. */
      current: Session.Any | undefined
      /** The expired session that the reload keeps for the next authorization. Absent without one. */
      renewing: Session.Any | undefined
      /** The instance's session after the reload. */
      session: Session.Any | undefined
    }

    type ReturnType = boolean
  }

  /**
   * Returns whether an adopted session counts as a sign-in for the plugins' `afterSignIn` hooks:
   * the instance held no session, or another user's.
   */
  export function signsIn(
    options: machines.signsIn.Options,
  ): machines.signsIn.ReturnType {
    const { current, session } = options
    if (!session) return false
    return !Session.same(current, session)
  }

  export declare namespace signsIn {
    type Options = {
      /** The instance's session before the adoption. */
      current: Session.Any | undefined
      /** The instance's session after the adoption. */
      session: Session.Any | undefined
    }

    type ReturnType = boolean
  }

  /**
   * Returns whether another context's sign-out runs the sign-out hooks of the instance: the instance
   * held a session, showed one, or has a sign-in in progress that the sign-out did not overtake
   * before, such as the polls of a device grant, which the hooks end.
   */
  export function signOutHooks(
    options: machines.signOutHooks.Options,
  ): machines.signOutHooks.ReturnType {
    const { current, shown, signingIn } = options
    return current || shown || signingIn
  }

  export declare namespace signOutHooks {
    type Options = {
      /** Whether the instance held a session before the sign-out. */
      current: boolean
      /** Whether the status of the instance showed a session before the sign-out. */
      shown: boolean
      /** Whether a sign-in with `signIn` is in progress, which no earlier sign-out overtook. */
      signingIn: boolean
    }

    type ReturnType = boolean
  }

  /**
   * Returns whether another tab's message signs the instance out: its sign-out's message when the
   * store holds no session, or the message of its logout's end when the store is local, the message
   * came from another tab and not through the store's `connect`, and the instance signed in before
   * the logout. A local store, such as `Store.memory`, holds each tab's own session, which the other
   * tab's sign-out cannot empty. So on a local store with a `connect`, another tab's sign-out
   * without `everywhere` signs out no tab whose store holds no session, and overtakes none of its
   * sign-ins. Without one, a message of another instance on the store, such as one in the same
   * page, comes only through the page's channel, as another tab's does, so such a sign-out signs
   * the instance out, as on a shared store. A logout
   * that succeeded, or received no answer, can have revoked the tokens of the browser's Tempo ID
   * session, also those of that store. One that Tempo ID refused revoked none, so the session stays,
   * and its own sign-out revokes it. A sign-in after the logout started, such as while the message
   * waited for the lock, follows it, so it stays. A sign-in that started after the logout and still
   * runs follows it too, so the end overtakes no such sign-in, as `overtaken` shows.
   */
  export function signsOut(
    options: machines.signsOut.Options,
  ): machines.signsOut.ReturnType {
    const {
      at,
      connected,
      connects,
      everywhere,
      local,
      logout,
      signedIn,
      signOut,
      stored,
    } = options
    if (!signOut && !logout) return false
    if (!stored)
      return (
        signOut &&
        (everywhere === true ||
          local !== true ||
          connects !== true ||
          connected === true)
      )
    // A message through the store's `connect` comes from an instance on the same store, so the
    // stored session is the sender's too, as on a shared store.
    if (logout !== true || local !== true || connected === true) return false
    // A message without a time orders nothing, so the logout can follow any session.
    if (at === undefined) return true
    return signedIn <= at
  }

  export declare namespace signsOut {
    type Options = {
      /**
       * When the other tab posted the message, in milliseconds since the epoch. Absent from a
       * message that states no time.
       */
      at: number | undefined
      /** Whether the message came through the store's `connect`, from an instance on the same store. */
      connected: boolean | undefined
      /**
       * Whether the store's `connect` carries the messages of the other instances on the store, so a
       * message that came without it came from another store.
       */
      connects: boolean | undefined
      /** Whether the other tab's sign-out ends the Tempo ID session too. */
      everywhere: boolean | undefined
      /** Whether the store holds only this tab's values, as `Store.memory` does. */
      local: boolean | undefined
      /**
       * Whether the message reports the end of the other tab's logout, which succeeded or received
       * no answer.
       */
      logout: boolean | undefined
      /**
       * When a sign-in last committed the instance's session, in milliseconds since the epoch. A
       * refresh and a restore, such as `authorize`, keep it, since a logout after either revokes
       * their tokens too.
       */
      signedIn: number
      /** Whether the message names a sign-out. */
      signOut: boolean
      /** The session that the store holds, or `undefined` when it holds none or the read failed. */
      stored: Session.Any | undefined
    }

    type ReturnType = boolean
  }

  /**
   * Returns whether the stored session is another user's than the instance's, or the same user's
   * for another Tempo Account. Such a session counts as a sign-in, which overtakes a restore that
   * started before it. A session that names no account switches no account.
   */
  export function switches(
    options: machines.switches.Options,
  ): machines.switches.ReturnType {
    const { current, stored } = options
    if (!stored || !current) return false
    if (Session.subject(stored) !== Session.subject(current)) return true
    const [from, to] = [current, stored].map((session) =>
      Session.tempoId(session)
        ? (
            session.accessKey?.account ??
            session.account?.address ??
            session.address
          )?.toLowerCase()
        : undefined,
    )
    return !!from && !!to && from !== to
  }

  export declare namespace switches {
    type Options = {
      /** The instance's session. */
      current: Session.Any | undefined
      /** The session that the store holds. */
      stored: Session.Any | undefined
    }

    type ReturnType = boolean
  }

  /**
   * Returns the status that `context` selects, in the order of the table below. The machine's
   * `settling` state selects it after each event, so every snapshot's state is `select(context)`.
   *
   * | Status          | When                                                            |
   * | --------------- | --------------------------------------------------------------- |
   * | `signedIn`      | The session loaded, or a change set it, and it did not expire.  |
   * | `reauthorizing` | An authorization renews a session whose access key expired.     |
   * | `pending`       | The session has not loaded, or an authorization is in progress. |
   * | `signedOut`     | Otherwise.                                                      |
   *
   * An authorization that a sign-out overtook sets no session, so it counts as none here.
   */
  export function select(
    context: machines.session.Context,
  ): Session.Status<Session.Any>['status'] {
    if (
      context.loaded &&
      context.session &&
      context.session !== context.expired
    )
      return 'signedIn'
    // Until `load` empties it, the held session that expired is the one that the authorization
    // renews, so the status shows no `pending` between `signedOut` and `reauthorizing`.
    const renewing =
      context.renewing ??
      (context.session !== undefined && context.session === context.expired
        ? context.session
        : undefined)
    const authorizing = context.standing.length > 0
    if (authorizing && renewing) return 'reauthorizing'
    if (!context.loaded || authorizing) return 'pending'
    return 'signedOut'
  }

  /**
   * Returns the time at which {@link Session.expired} becomes true for `session`, in milliseconds
   * since the epoch, or `Infinity` for a session that time alone never expires: the latest expiry
   * of its access keys, where an access key without an expiry never expires.
   */
  export function expiresAt(session: Session.Any): number {
    const times = [
      ...(session.accessKey ? [session.accessKey] : []),
      ...(session.accessKeys ?? []),
    ].map((key) => AccessKeyMeta.expiry(key) ?? Infinity)
    // Without an access key, the access token's expiry counts too, unless a refresh token renews it.
    // A guest session's key pair signs as long as the store keeps it.
    if (Session.guest(session)) return Infinity
    if (!session.accessKey && Session.tempoId(session))
      times.push(session.refreshToken ? Infinity : session.expiresAt)
    // A session that holds no expiry, such as a local one without an access key, expired already.
    return Math.max(0, ...times)
  }

  /** Returns `ids` without the first `id`, or `ids` itself when a sign-out removed it already. */
  function without(
    ids: session.Context['standing'],
    id: symbol | undefined,
  ): session.Context['standing'] {
    const index = ids.indexOf(id)
    return index === -1 ? ids : ids.filter((_, entry) => entry !== index)
  }

  /** Returns the guard of `settling`'s transition to `status`. */
  function selects(status: Session.Status<Session.Any>['status']) {
    return { params: { status }, type: 'selects' } as const
  }
}
