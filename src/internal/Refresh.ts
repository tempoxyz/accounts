/**
 * Session token refresh with cross-context locking and rotation recovery.
 * @module
 */
import { Bytes, Hash } from 'ox'
import { RequestError, SupersededError } from '../Accounts.js'
import type * as Plugin from '../Plugin.js'
import type * as Session from '../Session.js'
import * as Api from './Api.js'
import * as InternalSession from './Session.js'
import * as SiteStorage from './SiteStorage.js'

/** Returns whether the browser reports no connection for a fresh attempt with its own fetch. */
export function offline(
  config: Pick<Plugin.Context['config'], 'fetch'>,
  options: offline.Options,
) {
  return !config.fetch && options.online === false && !options.sent
}

export declare namespace offline {
  type Options = {
    /** The browser's network hint. Absent on some platforms. */
    online: boolean | undefined
    /** Whether an earlier attempt could have rotated the token. */
    sent: boolean
  }
}

/**
 * Refreshes the session's tokens with its refresh token, saves them, and returns the session.
 * Returns `undefined` without a session or without a refresh token. With `margin`, returns the
 * session without a request if its access token expires later than `margin` from now. With
 * `refusedToken`, returns the session without a request if it holds another access token that has
 * not expired, and that it received after `requestedAt`. Without `margin`, returns the stored
 * session without a request when another refresh or a sign-in replaced the refresh token while the
 * call waited for the lock, and its access token holds. With `refreshToken`, returns the session
 * without a request when it holds another refresh token. If a sign-out in this instance empties the
 * session while the call reads the store, the call sends no request and returns the instance's
 * session.
 * If the process stopped between the writes of a rotation and of its session, the call sends the
 * recorded successor of the saved refresh token. It does so where the lock serializes every refresh.
 * If the session's access keys expire while the refresh runs, the session empties for renewal, the
 * new refresh token is revoked, and the call returns `undefined`.
 * Without a custom fetch, an offline browser skips a fresh attempt but still retries an unanswered send.
 */
export async function refresh(
  context: Plugin.Context,
  options: refresh.Options = {},
): Promise<Session.Any | undefined> {
  const {
    after,
    before: beforeSend,
    margin,
    refusedToken,
    requestedAt,
  } = options
  // The instance's session, and the time, when the call starts, before it waits for the lock.
  const started = options.started
    ? options.started.session
    : context.session.get()
  const startedAt = options.started ? options.started.at : Date.now()
  let committed = false

  // One refresh runs at a time, also across a browser's tabs, and each reads the stored session
  // first, so it never sends a refresh token that another tab rotated.
  const result = await context.session.exclusive(async (hold) => {
    const waited = Date.now() - startedAt
    // A change that is no update yields only to a sign-out that empties this instance's session at
    // once, as its own does. Another tab's sign-out waits for the lock that the refresh holds, so
    // only the refresh's read of the store sets it, which the refresh's own change yields to.
    // This change commits nothing.
    const signedOut = context.session.change().overtaken
    // A new instance, such as each run of a CLI, reads the store first here under the lock. That
    // read holds the store's latest session. The rotations then read beside it, and the refresh
    // reads the session no second time.
    let first: ReturnType<typeof context.session.rotations> | undefined
    await context.session.load({
      hold,
      locked: true,
      onRead() {
        first = context.session.rotations()
      },
    })
    const loaded = context.session.get()
    // The rotations read beside the session, so the refresh waits for one round trip of the store
    // before its record of the pending rotation. A refresh that sends no request ignores them. The
    // reload reads them too, so an adoption of another context's refresh takes no lock again.
    const read = first ?? context.session.rotations()
    const [current, rotations] = await Promise.all([
      first ? loaded : context.session.reload({ rotations: read }),
      read,
    ])
    const locks = !!SiteStorage.locks()
    // Only a browser's Web Locks span every context on the store: its pages and workers, which
    // also hold IndexedDB. Node's span the threads of one process only.
    const spansContexts = typeof indexedDB !== 'undefined' && locks
    // Whether the lock serializes every refresh of the store's token, so no other context rotates it
    // while this refresh holds the lock.
    const serialized =
      spansContexts ||
      (context.config.store?.local === true &&
        (locks || !!context.config.store.lock))
    // A process can stop between the writes of a rotation and of its session, such as an app that the
    // device ends. The session then holds the rotated refresh token, whose resend counts as a reuse.
    // The rotations hold its successor, which the refresh sends instead. The lock shows that no other
    // context still saves the session of that successor, so a store's lock that rejected shows nothing.
    const successor =
      serialized && (locks || hold.store) && current?.refreshToken
        ? await context.session.successor({
            entries: rotations,
            refreshToken: current.refreshToken,
          })
        : undefined
    // A sign-out in this instance can empty the session after the read returned it. The refresh
    // then sends no request, since each change below starts after that sign-out, and its commit
    // would set the session again. No step from here to the start of a change waits.
    if (signedOut()) return context.session.get()
    const refreshToken = current?.refreshToken
    if (!current || !refreshToken) return undefined
    const sent = successor ?? refreshToken
    // The reads end together, so a change in this instance, such as a sign-in, can commit after the
    // read of the session. The refresh then returns its session, and sends no request.
    if (context.session.get()?.refreshToken !== refreshToken)
      return context.session.get()
    // A session that the reload read from the store, in place of the loaded one, is saved already,
    // so its commit writes nothing.
    const adopted = current !== loaded
    // A call for one refresh token never sends another session's, such as the token of another
    // user's sign-in, or of a refresh that held the lock first. It returns that session as a call
    // with `margin` does.
    if (
      options.refreshToken !== undefined &&
      refreshToken !== options.refreshToken
    ) {
      await context.session
        .change({ hold, locked: true, stored: adopted, update: true })
        .commit(current)
      committed = true
      return context.session.get()
    }
    // Tokens that another DPoP key binds, such as a key that a page created at an earlier load,
    // never refresh with this instance, so the refresh sends no request. The session stays, since
    // another context on the same store, such as another tab, can hold the key that binds it.
    Api.checkBound(context.config, { accessToken: current.accessToken })
    // A refresh that held the lock first, in this context or another tab, saved tokens that hold.
    // The commit saves them under the lock, so a sign-out that waits for the lock reads the saved
    // copy. It runs the plugins' `afterSignIn` hooks, as a refresh's commit does.
    if (margin !== undefined && current.expiresAt - margin > Date.now()) {
      await context.session
        .change({ hold, locked: true, stored: adopted, update: true })
        .commit(current)
      committed = true
      return context.session.get()
    }
    // Another refresh, such as one that started beside the refused request, saved tokens that
    // replace the refused access token, so the call rotates the refresh token no more. Tokens
    // received before the refused request read its token refresh, as `machines.replaced` decides,
    // so a Tempo ID session that ended elsewhere ends this session too.
    if (
      refusedToken !== undefined &&
      requestedAt !== undefined &&
      InternalSession.machines.replaced({
        current,
        lifetime: Api.lifetime(current.accessToken),
        now: Date.now(),
        refusedToken,
        requestedAt,
      })
    ) {
      await context.session
        .change({ hold, locked: true, stored: adopted, update: true })
        .commit(current)
      committed = true
      return context.session.get()
    }
    // A refresh or a sign-in that held the lock while this call waited saved tokens newer than the
    // call, so overlapping calls rotate the refresh token once, and each returns the same tokens.
    // Tokens that another context saved before the call refresh, also where this instance has not
    // read them yet, such as another process on the same store. A call with `margin` returns only
    // tokens that hold past it, so it refreshes here.
    if (
      margin === undefined &&
      InternalSession.machines.rotated({
        current,
        lifetime: Api.lifetime(current.accessToken),
        now: Date.now(),
        started,
        startedAt,
      })
    ) {
      await context.session
        .change({ hold, locked: true, stored: adopted, update: true })
        .commit(current)
      committed = true
      return context.session.get()
    }
    // Another context saved other tokens during the reads, so its rotation can have completed
    // after the read of the rotations. The refresh then reads them again, after the session, so the
    // record of the pending rotation never drops that rotation, and the replay window of another
    // refresh's sends of those tokens bounds this refresh's sends.
    const reread =
      refreshToken === loaded?.refreshToken
        ? Promise.resolve(rotations)
        : context.session.rotations()
    const change = context.session.change({
      onSet: after,
      hold,
      locked: true,
      rotations: reread,
      sent,
      update: true,
    })
    const latest = await reread
    // A local store, such as `Store.memory`, has no context outside the process, so a lock there
    // serializes every refresh of its token, and a refusal is final too. Without Web Locks, such as
    // in React Native, the store's own lock serializes them. A store that outlives the process, such
    // as `Store.durableObject`, can hold the pending rotation of a run that a restart ended while
    // Tempo ID still rotates its token. A refusal of that token, or after a failed read of the
    // rotations, is then not final. The store's own lock, such as the lock file of `Store.file`,
    // serializes the refreshes of every process on a shared store. A refusal under it is final only
    // while its check shows that no other process took it over or ran without it, since such a
    // process can rotate the token at once. A lock without a check, such as the lease of
    // `Store.redis`, keeps the retry.
    const sentDigest = Hash.sha256(Bytes.fromString(sent), {
      as: 'Hex',
    })
    // The pending rotation of the sent token that another refresh recorded, such as another tab's,
    // whose attempts went unanswered while this one waited for the lock.
    const joined = latest?.find(
      (entry) => entry.from === sentDigest && !entry.to,
    )
    const pending = !latest || !!joined
    // Whether no rotation that the store records can still run at Tempo ID. An example is a refresh
    // that an earlier launch of an app sent hours ago without an answer: past `rotationSettle`, its
    // refusal is final. The age of a record counts only under a lock that this call holds. If the
    // store's lock rejected, its holder can send the token at once.
    const settled =
      !!latest &&
      (!joined ||
        ((locks || hold.store) && Date.now() - joined.at > rotationSettle))
    // A call that waited for the lock behind another context's retries shares a window from its
    // own start, so calls that start together on one store end together, while each still retries
    // its own unanswered send. A call that got the lock at once keeps its full retry schedule, also
    // after an earlier failed refresh or a pending rotation from another clock.
    const deadline =
      !!joined && waited >= retryDelays[0] ? startedAt + retryWindow : undefined
    const final =
      spansContexts ||
      (context.config.store?.local === true &&
        settled &&
        (locks || !!context.config.store.lock))
    // The check of the store's lock, where a refusal under it can be final.
    const check = !final && !pending && hold.store ? hold.check : undefined
    // Whether the pre-send check of the store's lock passed after `prepare`.
    let passed = false
    // The record of the pending rotation that `prepare` wrote, if any.
    let preparedRecord: InternalSession.PrepareResult | undefined
    /**
     * Returns whether a refusal is final, after the check of the store's lock passes, and while the
     * store holds the record of the pending rotation that this refresh wrote.
     */
    const finalRefusal = async () => {
      if (final) return true
      if (!passed || !check || !preparedRecord || preparedRecord.contested)
        return false
      // Every process, also one of an earlier release whose hold ended, records the token before it
      // sends it, and its record replaces the one of this refresh. The read lands in a conditional
      // write, so it returns the latest list, also from a client that reads from a standby. It runs
      // beside the check, so it adds no round trip.
      const [checked, latest] = await Promise.all([
        check().then(
          () => true,
          () => false,
        ),
        context.session.rotations({ latest: true }),
      ])
      const entry = latest?.find((entry) => entry.from === sentDigest)
      const own = preparedRecord.entry.id
      return (
        checked &&
        own !== undefined &&
        entry?.id === own &&
        entry.to === undefined
      )
    }
    // Where the lock spans every context, it serializes the refreshes of this store, so a refusal
    // is final. Elsewhere, such as a shared store whose own lock rejected, another process can
    // rotate the same token at once, and Tempo ID refuses it until that rotation returns. After the first
    // refusal, the refresh sends the same token again once, unless the store holds other tokens
    // already. An attempt after an unanswered one also retries a refusal.
    // When the first attempt's fetch started, after its client assertion and DPoP proof. Absent, no
    // attempt reached the network, so no rotation can have started.
    let firstSentAt: number | undefined
    // When this refresh opened its own pending rotation record, if any.
    let openedAt: number | undefined
    // Whether this refresh recorded its pending rotation in the store.
    let prepared = false
    // Whether the current attempt reached the fetch dispatch.
    let attemptDispatched = false
    // When the replay window of its sends started on this context's clock, while it runs. Its sends
    // started the window, so the retries here stay within it too. A store that only this device or
    // process holds reads one clock, and another host's clock can run behind this one.
    const shared = spansContexts || context.config.store?.local === true
    let earlier = InternalSession.machines.replayStart({
      entry: joined,
      now: Date.now(),
      shared,
    })
    // A resume only sends again a token whose send the store records within its replay window. The
    // window can pass during the wait for the lock, and a successor can replace the token there.
    if (options.resume && earlier === undefined) return context.session.get()
    /**
     * Returns when the replay window of the sent token started, or `undefined` before any send. The
     * window of another refresh's sends also bounds this refresh's first send, which resends the token.
     */
    const windowStart = () => {
      const own =
        firstSentAt === undefined
          ? openedAt
          : Math.min(firstSentAt, openedAt ?? firstSentAt)
      return own === undefined ? earlier : Math.min(own, earlier ?? own)
    }
    // The refusal of a resend whose fetch would start past the replay window, which sends nothing.
    // The client assertion and the DPoP proof of a resend can take long, so the check runs at the
    // fetch.
    const late = new Error('The replay window of the refresh passed.')
    // The attempts share a deadline, since the loop resends an unanswered one within the replay window.
    const send = () => {
      attemptDispatched = false
      return Api.refresh(context.config, {
        // The store records the pending rotation before Tempo ID can rotate the token, so no
        // context revokes a rotated token as a reuse. The record follows the client assertion and
        // the DPoP proof, so its replay window starts at the send. A refresh whose record fails
        // sends no request.
        prepare: prepared
          ? undefined
          : async () => {
              const before = windowStart()
              if (
                before !== undefined &&
                Date.now() - before > InternalSession.replayWindow
              )
                throw late
              // Where a refusal can be final, the record lands in a conditional write, so it drops
              // no record of another process that sends the same token, such as a process whose
              // lease ended.
              const record = serialized
                ? await change.prepare({
                    // A record that `beforeSend` can withdraw lands uncontested where the lock
                    // serializes every context on the store.
                    atomic: !!beforeSend,
                    sentAt: earlier === undefined ? undefined : joined?.sentAt,
                  })
                : await change.prepare({
                    atomic: !!check,
                    // Another context can record its send of the token during the client
                    // assertion, so its window, as the record reads it again, bounds this send.
                    // A window that this refresh joined keeps bounding it, also once the second
                    // read finds it past, so the record skips writing and refuses the send.
                    join(entry) {
                      const now = Date.now()
                      const start = InternalSession.machines.replayStart({
                        entry,
                        now,
                        shared,
                      })
                      const kept = Math.min(
                        earlier ?? Number.POSITIVE_INFINITY,
                        start ?? Number.POSITIVE_INFINITY,
                      )
                      if (kept === Number.POSITIVE_INFINITY)
                        return { abort: false }
                      if (now - kept > InternalSession.replayWindow)
                        return { abort: true, earlier: kept }
                      // The record keeps a live send that the second read finds, also a newer
                      // one, so a send that the earlier window allows replaces no newer window.
                      return {
                        abort: false,
                        earlier: kept,
                        sentAt:
                          start === undefined ? joined?.sentAt : entry?.sentAt,
                      }
                    },
                  })
              if (record?.earlier !== undefined) earlier = record.earlier
              if (record && 'aborted' in record) throw late
              prepared = true
              preparedRecord = record
              if (record?.openedAt !== undefined) openedAt = record.openedAt
              // A process records its pending rotation, then checks its hold before it sends. So a
              // process whose lease ended sends no token, and removes its record, which a later
              // sign-in reads as a rotation and so skips the revocation of the token. A mark of a
              // run outside the lock keeps a refusal open, and stops no send. The check adds one
              // round trip, only for a store whose lock has a check, and only where a refusal can
              // be final.
              if (check)
                passed = await check().then(
                  () => true,
                  async (error: unknown) => {
                    if (error instanceof InternalSession.LockBypassedError)
                      return false
                    await change.withdraw()
                    throw error
                  },
                )
              // The caller's record of the request lands after the pending rotation and the lock
              // check, right before the send, so a failed preparation or a lost lock leaves no
              // caller record. If it rejects, synchronously or not, the pending rotation is
              // withdrawn and no request is sent.
              if (beforeSend)
                await (async () => beforeSend())().catch(
                  async (error: unknown) => {
                    await change.withdraw()
                    beforeError = { error }
                    throw error
                  },
                )
              const after = windowStart()
              if (
                after !== undefined &&
                Date.now() - after > InternalSession.replayWindow
              )
                throw late
            },
        refreshToken: sent,
        sent() {
          const start = windowStart()
          if (
            start !== undefined &&
            Date.now() - start > InternalSession.replayWindow
          )
            throw late
          firstSentAt ??= Date.now()
          attemptDispatched = true
          // Every attempt waits until one deadline after the first fetch, so a slow answer still
          // arrives, and an attempt that the deadline aborts leaves no time for a resend. The
          // deadline starts at the fetch, so a slow write of the pending rotation takes no time from
          // the first answer.
          return firstSentAt + Api.refreshTimeout - Date.now()
        },
      })
    }
    // The rejection of the caller's `before`, which sends no request.
    let beforeError: { error: unknown } | undefined
    // The error of the last attempt that reached the network, which a late resend ends with.
    let lastError: unknown
    // The error of the last attempt without an answer. The replay window guards only a rotation that
    // such an attempt may have started, so a resend that the window blocks ends with it, and the
    // session stays, also after a refusal.
    let lastUnanswered: unknown

    // Without Tempo ID's answer, it may have rotated the token. For 30 seconds after a rotation,
    // the rotated token returns the same tokens, so retries within that time recover them. After
    // an unanswered attempt, Tempo ID can still be rotating the token, and refuses it until the
    // rotation returns, so that refusal is retried too.
    let rotating = false
    // Whether the store holds a live send of the token without an answer, such as of a page that the
    // user left. Tempo ID can still rotate the token for that send, so a refusal without a `reason`
    // is retried, as after this call's own unanswered attempt, until the window passes. Then the
    // refusal ends the refresh. Outside a browser, a refusal keeps its own resend.
    const interrupted = spansContexts && earlier !== undefined
    // Whether a refusal of the sent token was sent again already. Another process can rotate the
    // token then, so its rotation stays unknown, as after an unanswered attempt.
    let refused = false
    // The session that another context saved over the sent token, which a refusal of it keeps.
    let replaced: Session.Any | undefined
    // The stored session that the loop read after a refusal, which the refusal's handling reuses.
    let stored: Session.Any | undefined
    // When Tempo ID first refused the sent token, which bounds every later send of it.
    let refusedAt: number | undefined
    // Tempo ID's first refusal of the sent token.
    let refusalError: unknown
    // Whether Tempo ID refused each attempt that reached the network with a client error, such as
    // `invalid_client`, so no attempt rotated the token.
    let rotatedNothing = true
    const tokens = await (async () => {
      // A custom fetch can reach the server without the browser's network. A failed read of the
      // rotations leaves a prior send possible, so the retries stay in that case too.
      // Without a lock that serializes every refresh of the store, another context can also record
      // its send after the read.
      const sent = !latest || earlier !== undefined || !serialized
      if (
        offline(context.config, { online: globalThis.navigator?.onLine, sent })
      ) {
        // The refresh sent nothing, so a sign-out that overtook it still revokes the refresh token.
        await change.withdraw()
        throw new RequestError({
          code: 'server_error',
          message:
            'The browser is offline, so the refresh receives no response. Check the connection, then refresh again.',
          status: 0,
        })
      }
      for (const delay of retryDelays) {
        const result = await send().then(
          (tokens) => ({ tokens }),
          (error: unknown) => ({ error }),
        )
        // The time of the answer, before the check of a refusal, which bounds every later send.
        const answeredAt = Date.now()
        if ('tokens' in result) return result.tokens
        // A window that another context's unanswered attempt started guards the rotation that the
        // attempt may have started, so the refresh ends as unanswered, and the session stays.
        if (result.error === late)
          throw (
            lastUnanswered ??
            (earlier === undefined || interrupted
              ? (refusalError ?? lastError)
              : undefined) ??
            new RequestError({
              code: 'temporarily_unavailable',
              message:
                'No answer to an earlier send of the refresh token within its replay window. Retry later.',
              status: 0,
            })
          )
        // A failure before dispatch, such as a rejected store write in `prepare` or a failed
        // signer, reached no network and must never retry as an unanswered send or mark the token
        // as rotated.
        if (!attemptDispatched) throw refusalError ?? result.error
        lastError = result.error
        if (
          !(
            result.error instanceof RequestError &&
            result.error.status >= 400 &&
            result.error.status < 500
          )
        )
          rotatedNothing = false
        if (unanswered(result.error)) lastUnanswered = result.error
        // A server error carries no answer, also with `invalid_grant`, so it never counts as a refusal.
        const refusal =
          !unanswered(result.error) &&
          result.error instanceof RequestError &&
          result.error.code === 'invalid_grant'
        // A refusal with a `reason`, such as of the session's organization, races no rotation.
        const denied =
          result.error instanceof RequestError &&
          result.error.reason !== undefined
        const retry =
          unanswered(result.error) ||
          (refusal &&
            (rotating ||
              (interrupted && !denied) ||
              (!refused && !(await finalRefusal()))))
        // After Tempo ID refused the token, the refresh ends with that refusal, whatever answered
        // the attempts after it, so the session never keeps the token.
        if (!retry || delay === undefined) throw refusalError ?? result.error
        // Before any refusal, a wait that ends past the deadline ends the refresh, once this call
        // has retried its own unanswered attempt. After a refusal, the schedule keeps its store
        // checks, which can still recover the rotated tokens.
        if (
          !refusal &&
          !refused &&
          rotating &&
          deadline !== undefined &&
          Date.now() + delay > deadline
        )
          throw result.error
        if (!refusal) rotating = true
        // A retry of a refusal after an unanswered attempt keeps the refusal, also on a local store.
        if (refusal && !spansContexts && refusedAt === undefined) {
          refusedAt = answeredAt
          refusalError = result.error
        }
        const end = () => refusalError ?? result.error
        // A send that waited for its deadline can pass the window, so a later send could read as a
        // reuse of a token that the first attempt rotated. The window guards only that unconfirmed
        // rotation, so the refresh ends with the unanswered error, as a late resend does.
        const start = windowStart()
        if (
          !refusal &&
          start !== undefined &&
          Date.now() + delay - start > InternalSession.replayWindow
        )
          throw result.error
        // A wait that ends past the resend window ends the refresh now, with no send after it.
        if (
          refusedAt !== undefined &&
          Date.now() + delay - refusedAt > resendWindow
        )
          throw end()
        await new Promise((resolve) => setTimeout(resolve, delay))
        // Outside a browser, once Tempo ID refused the token, every later send of it checks the
        // store first, whatever answered the attempts between.
        if (refusedAt !== undefined) {
          // A sign-out that overtook the refresh ends the session, so the token is never sent again.
          if (change.overtaken()) throw end()
          stored = await context.session.reload().catch(() => undefined)
          // Only a store that still holds the sent token receives it again. Other tokens come from
          // another process's saved rotation, and an empty store or a failed read can be a sign-out.
          if (stored?.refreshToken !== refreshToken || change.overtaken())
            throw end()
          stored = undefined
          // A process that paused, or a send that hung, can pass the 30 seconds in which a rotated
          // token returns the same tokens. A later send reads as a reuse, which revokes every token.
          if (Date.now() - refusedAt > resendWindow) throw end()
        }
        // A process that paused during the wait can pass the replay window too.
        const resumed = windowStart()
        if (
          !refusal &&
          resumed !== undefined &&
          Date.now() - resumed > InternalSession.replayWindow
        )
          throw result.error
        if (refusal) refused = true
      }
      throw new Error('Unreachable.')
    })().catch(async (error: unknown) => {
      // Tempo ID refused no token when the caller's `before` rejects, so its error ends no session,
      // unless a change overtook the refresh.
      if (beforeError && beforeError.error === error) {
        if (change.overtaken()) await change.fail(error)
        throw error
      }
      // A refresh whose attempts met only client errors rotated nothing, so the window that its
      // record opened guards no rotation, and a later refresh starts its own. A refresh whose
      // attempts reached no network recorded none.
      if (rotatedNothing && earlier === undefined)
        await change.unsent().catch(() => undefined)
      // A refused refresh token never refreshes again, so the session ends. A device that stays
      // offline keeps its token, so it signs in again only when Tempo ID refuses the token. A server
      // error carries no answer, also with `invalid_grant`, so it ends no session.
      const refusal =
        !unanswered(error) &&
        error instanceof RequestError &&
        error.code === 'invalid_grant'
      // Another tab's sign-in or refresh can have saved other tokens since this one was sent. After
      // a resend, another process can also have saved its rotation, whatever the resend's error.
      // The failure then ends nothing, and the refresh returns the stored session.
      if (refusal || refused) {
        const latest =
          stored ?? (await context.session.reload().catch(() => undefined))
        if (latest && latest.refreshToken !== refreshToken) {
          // The change still completes, so a sign-out that overtook it skips the sent token, which
          // an unanswered attempt may have rotated. The newer session moved the version, so the
          // commit leaves it.
          await change
            .commit(undefined, { error, unanswered: rotating || refused })
            .catch(() => undefined)
          replaced = latest
          return undefined
        }
      }
      if (refusal) {
        await change.commit(undefined, {
          error,
          unanswered: rotating || refused,
        })
        throw error
      }
      return change.fail(error, { unanswered: rotating || refused })
    })
    if (!tokens) return replaced
    options.received?.(tokens.accessToken)
    // A sign-in in another tab takes no lock, so the refresh reads the store again. A newer session
    // there overtakes the refresh, and its commit changes nothing. A sign-in can also save its session
    // after this read, so the commit replaces only the session that the read returned.
    //
    // After a sign-out, here or in another tab, the commit revokes the new tokens. It records the
    // sent token as rotated, so a sign-out that waits for the lock revokes neither. The session
    // stays empty, and the refresh returns no session. A failed read still commits the new tokens,
    // since Tempo ID rotated the sent token already.
    let expected: InternalSession.CommitOptions['expected']
    await context.session
      .reload({
        onStored(session) {
          expected = { session }
        },
      })
      .catch(() => undefined)
    // A refresh may omit the ID token, which still names the same user, so the session keeps it.
    // One that it returns names the user's role in the organization now.
    const session = {
      ...current,
      ...tokens,
      idToken: tokens.idToken ?? current.idToken,
      ...(current.user ? { user: Api.refreshed(current.user, tokens) } : {}),
    }
    return change.commit(session, undefined, { expected }).then(
      () => {
        committed = true
        return session
      },
      (error: unknown) => {
        if (error instanceof SupersededError) return context.session.get()
        throw error
      },
    )
  })
  // Deferred `onSignIn` hooks run after the lock releases and can sign out or switch the session.
  // Re-read the live session so callers never receive credentials that a hook superseded.
  return committed ? context.session.get() : result
}

export declare namespace refresh {
  type Options = {
    /**
     * Runs under the lock right before the call's own tokens set the session, with the committed
     * session, so subscribers observe any synchronous effect it performs. Any returned promise is
     * awaited beside the commit's store writes. A call that sends no request, or that another
     * change overtakes, runs none.
     */
    after?: ((session: Session.Any) => Promise<void> | void) | undefined
    /**
     * Runs under the lock once the call sends a request, before the request, such as the caller's
     * record of the request in the store. A rejection sends no request, and the call rejects with it.
     */
    before?: (() => Promise<void>) | undefined
    /**
     * In milliseconds. If the access token expires later than `margin` from now, the refresh sends
     * no request and returns the session. Without it, the refresh always sends a request.
     */
    margin?: number | undefined
    /**
     * Runs with the new access token when Tempo ID answers the refresh's request, before the
     * refresh saves the tokens. A refresh that returns a session without them, such as one that
     * another context saved, never runs it. A sign-in that supersedes the save returns its own
     * session, so compare its access token with the one that this callback received.
     */
    received?: ((accessToken: string) => void) | undefined
    /**
     * The access token that an API refused. If the session holds another access token that has not
     * expired, and that it received after `requestedAt`, the refresh sends no request and returns
     * the session. Absent, the refresh decides by `margin` alone.
     */
    refusedToken?: string | undefined
    /**
     * When the refused request read its access token, in milliseconds since the epoch. Tokens
     * received earlier, or in the same millisecond, refresh. Needs `refusedToken`.
     */
    requestedAt?: number | undefined
    /**
     * The instance's session, and the time in milliseconds since the epoch, when the caller's
     * operation started, such as a call that waited for another refresh first. Tokens that a refresh
     * or a sign-in saved after that time return without a request. Defaults to the session and the
     * time at the start of the call.
     */
    started?:
      | {
          at: number
          session: Session.Any | undefined
        }
      | undefined
    /**
     * The refresh token that the call sends. If the session holds another one at the lock, the call
     * sends no request and returns the session. Absent, the call sends the session's refresh token.
     */
    refreshToken?: string | undefined
    /**
     * Whether the call only sends again a refresh token whose send the store records without an
     * answer. If the store holds no such send within its replay window at the lock, the call sends no
     * request and returns the session. Defaults to `false`.
     */
    resume?: boolean | undefined
  }
}

/**
 * Completes the refresh of a page that the user left. If the store holds a recent send of the
 * session's refresh token without an answer, the call sends the token again, and saves the tokens.
 *
 * Tempo ID returns the tokens of a rotation for only 30 seconds. A later send counts as a reuse, which
 * revokes every token of the session.
 *
 * Without such a send, the call sends no request. If another tab still refreshes the token, the call
 * waits for the lock, and sends none either. Rejects as {@link refresh} does.
 */
export async function resume(context: Plugin.Context): Promise<void> {
  const refreshToken = context.session.get()?.refreshToken
  if (!refreshToken) return

  const entries = await context.session.rotations()
  const from = Hash.sha256(Bytes.fromString(refreshToken), { as: 'Hex' })
  const start = InternalSession.machines.replayStart({
    entry: entries?.find((entry) => entry.from === from),
    now: Date.now(),
    shared: true,
  })
  if (start === undefined) return

  await refresh(context, { refreshToken, resume: true })
}

/**
 * The waits before each retry of an unanswered refresh, in milliseconds, all within the 30 seconds
 * in which a rotated token returns the same tokens. `undefined` ends the retries.
 */
const retryDelays = [1_000, 3_000, 6_000, undefined] as const

/**
 * The most milliseconds after a refusal in which a refresh sends the refused token again, well
 * within the 30 seconds in which a rotated token returns the same tokens.
 */
const resendWindow = 10_000

/**
 * The most milliseconds after the start of a refresh in which it waits to retry an unanswered
 * attempt, after it waited for the lock behind another context's pending rotation of the same
 * token. Calls that start together then send the token well within the 30 seconds in which a
 * rotated token returns the same tokens.
 */
const retryWindow = 15_000

/**
 * The milliseconds after the record of a pending rotation in which Tempo ID can still rotate its
 * token. The last send follows the record by at most `replayWindow`, 20 seconds, and the rest leaves
 * Tempo ID time to answer it.
 */
const rotationSettle = 60_000

/**
 * Returns whether a request failed without Tempo ID's answer: a network error, or a server error. A
 * refused redirect is final, since a retry meets the same redirect.
 */
function unanswered(error: unknown) {
  if (error instanceof RequestError)
    return (
      !Api.redirectRefused(error) && (error.status === 0 || error.status >= 500)
    )
  return error instanceof TypeError
}
